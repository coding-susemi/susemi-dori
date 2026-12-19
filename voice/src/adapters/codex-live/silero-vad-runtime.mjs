// Optional fail-open CPU Silero VAD v5 runtime adapter (plan Todo 9).
// Spawns silero-vad-worker.py with secrets stripped, enforces bounded startup/score timeouts,
// degrades strictly fail-open (ready: false, typed reason), and leaves 0 orphan processes.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_STARTUP_TIMEOUT_MS = 5_000;
export const DEFAULT_SCORE_TIMEOUT_MS = 120;
export const SILERO_V5_INPUT_SAMPLES = 576;
export const SILERO_SECRET_ENV_KEYS = Object.freeze([
  "SUSEMI_VOICE_DISCORD_TOKEN", "SUSEMI_VOICE_DISCORD_TOKEN_FILE",
  "DISCORD_TOKEN", "BOT_TOKEN", "OPENAI_API_KEY", "CODEX_API_KEY",
]);

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const VOICE_ROOT = resolve(MODULE_DIR, "../../..");
const WORKER_SCRIPT = join(MODULE_DIR, "silero-vad-worker.py");
const GRACE_CLOSE_MS = 250;
const KILL_WAIT_MS = 750;

const nonEmpty = (v) => (typeof v === "string" && v.trim().length > 0 ? v : null);
const validTimeout = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
const validProb = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
function waitOrTimeout(promise, ms) {
  return new Promise((done) => {
    const timer = setTimeout(() => done(false), ms);
    const settle = () => { clearTimeout(timer); done(true); };
    promise.then(settle, settle);
  });
}

export const resolveDefaultSileroModelPath = () => join(VOICE_ROOT, "models", "silero-vad", "silero_vad.onnx");

export function resolveVadPythonPath({ python, env } = {}) {
  const merged = env ? { ...process.env, ...env } : process.env;
  const venv = join(VOICE_ROOT, ".venv-webrtc", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return nonEmpty(python) ?? nonEmpty(merged.TALK_VAD_PYTHON) ?? nonEmpty(merged.TALK_WEBRTC_PYTHON) ?? venv;
}

function sanitizeChildEnv(overrides) {
  const childEnv = { ...process.env, ...overrides, PYTHONUNBUFFERED: "1" };
  for (const key of SILERO_SECRET_ENV_KEYS) delete childEnv[key];
  return childEnv;
}

function makeUnavailableScorer(reason, exitInfo = null) {
  const closed = Object.freeze({ closed: true, observedExit: exitInfo?.observedExit ?? false, exitCode: exitInfo?.exitCode ?? null, signal: exitInfo?.signal ?? null });
  return {
    get ready() { return false; },
    get reason() { return reason; },
    get pid() { return null; },
    async score() { return undefined; },
    async reset() { return false; },
    async close() { return closed; },
  };
}

function parseJsonLine(line) {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function safeStdinWrite(stream, line, endAfter = false) {
  if (!stream?.writable) return false;
  try {
    if (line.length > 0) stream.write(line);
    if (endAfter) stream.end();
    return true;
  } catch (error) {
    if (error instanceof Error) return false;
    throw error;
  }
}

function safeKill(child) {
  try { child.kill("SIGKILL"); } catch (error) { if (!(error instanceof Error)) throw error; }
}

export async function createSileroVadScorer({
  python, modelPath, env, spawnFn,
  startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
  scoreTimeoutMs = DEFAULT_SCORE_TIMEOUT_MS,
} = {}) {
  if (!validTimeout(startupTimeoutMs) || !validTimeout(scoreTimeoutMs)) return makeUnavailableScorer("invalid_config");
  const executable = resolveVadPythonPath({ python, env });
  const resolvedModel = nonEmpty(modelPath) ?? resolveDefaultSileroModelPath();
  if (!spawnFn && !existsSync(executable)) return makeUnavailableScorer("python_missing");

  let child;
  try {
    child = (spawnFn ?? spawn)(executable, ["-u", WORKER_SCRIPT, "--model", resolvedModel], {
      env: sanitizeChildEnv(env), shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (error) {
    if (error instanceof Error) return makeUnavailableScorer("spawn_failed");
    throw error;
  }

  let ready = false, reason = null, exited = false, spawnFailed = false;
  let exitCode = null, exitSignal = null, buffer = "", nextId = 0, closePromise = null;
  const pending = new Map();
  let resolveExited, handshakeResolver = null;
  const exitedPromise = new Promise((done) => { resolveExited = done; });

  const settleHandshake = (outcome) => {
    if (!handshakeResolver) return;
    const finish = handshakeResolver; handshakeResolver = null; finish(outcome);
  };
  const settlePending = (value) => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.resolve(value); }
    pending.clear();
  };
  const markExited = (code, signal) => {
    if (exited) return;
    exited = true; exitCode = code ?? null; exitSignal = signal ?? null; ready = false;
    if (reason === null) reason = spawnFailed ? "spawn_failed" : "worker_exited";
    settleHandshake({ ok: false, reason });
    settlePending({ ok: false, reason });
    resolveExited(true);
  };

  const terminate = ({ force = false, timeoutMs = 1_000 } = {}) => {
    if (closePromise !== null) return closePromise;
    closePromise = (async () => {
      ready = false;
      if (reason === null) reason = "closed";
      settlePending({ ok: false, reason });
      const bound = validTimeout(timeoutMs) ? timeoutMs : 1_000;
      if (!exited) {
        if (!force && safeStdinWrite(child.stdin, `${JSON.stringify({ id: ++nextId, op: "close" })}\n`, true)) {
          await waitOrTimeout(exitedPromise, Math.min(bound, GRACE_CLOSE_MS));
        } else {
          safeStdinWrite(child.stdin, "", true);
        }
        if (!exited) {
          safeKill(child);
          await waitOrTimeout(exitedPromise, Math.min(bound, KILL_WAIT_MS));
        }
      }
      return Object.freeze({ closed: true, observedExit: exited, exitCode, signal: exitSignal });
    })();
    return closePromise;
  };

  const failOpen = async (failReason, force = false) => {
    ready = false;
    if (reason === null) reason = failReason;
    await terminate({ force });
  };

  const handleMessage = (msg) => {
    if (!msg) {
      if (handshakeResolver) settleHandshake({ ok: false, reason: "protocol_error" });
      else void failOpen("protocol_error", true);
      return;
    }
    if (handshakeResolver) {
      if (msg.type === "ready") settleHandshake({ ok: true, reason: null });
      else if (msg.type === "unavailable") settleHandshake({ ok: false, reason: nonEmpty(msg.reason) ?? "unavailable" });
      else settleHandshake({ ok: false, reason: "protocol_error" });
      return;
    }
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.type === "result") entry.resolve({ ok: true, message: msg });
    else if (msg.type === "error") entry.resolve({ ok: false, reason: nonEmpty(msg.reason) ?? "worker_error" });
    else entry.resolve({ ok: false, reason: "protocol_error" });
  };

  const handshakePromise = new Promise((resolveHandshake) => {
    const timer = setTimeout(() => settleHandshake({ ok: false, reason: "startup_timeout", timedOut: true }), startupTimeoutMs);
    handshakeResolver = (result) => { clearTimeout(timer); resolveHandshake(result); };
  });

  child.stdout?.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl).replace(/\r$/, "").trim();
      buffer = buffer.slice(nl + 1);
      if (line.length > 0) handleMessage(parseJsonLine(line));
    }
  });
  child.stderr?.on("data", () => {});
  child.stdin?.on("error", () => {});
  child.on("error", () => { spawnFailed = true; markExited(null, null); });
  child.on("exit", (code, signal) => markExited(code, signal));
  child.on("close", (code, signal) => markExited(code, signal));

  const handshake = await handshakePromise;
  if (!handshake.ok) {
    reason = handshake.reason;
    const exitInfo = await terminate({ force: handshake.timedOut === true || handshake.reason === "protocol_error" });
    return makeUnavailableScorer(handshake.reason, exitInfo);
  }
  ready = true;
  reason = null;

  const sendRequest = (payload) => {
    if (!ready || exited) return Promise.resolve({ ok: false, reason: reason ?? "worker_exited" });
    const id = ++nextId;
    return new Promise((resolveReq) => {
      const timer = setTimeout(() => { pending.delete(id); resolveReq({ ok: false, reason: "score_timeout", timedOut: true }); }, scoreTimeoutMs);
      pending.set(id, { resolve: resolveReq, timer });
      if (!safeStdinWrite(child.stdin, `${JSON.stringify({ id, ...payload })}\n`)) {
        clearTimeout(timer); pending.delete(id); resolveReq({ ok: false, reason: "worker_exited" });
      }
    });
  };

  return {
    get ready() { return ready; },
    get reason() { return reason; },
    get pid() { return typeof child.pid === "number" ? child.pid : null; },
    async score(samples) {
      if (!ready) return undefined;
      if (!(samples instanceof Float32Array) || samples.length !== SILERO_V5_INPUT_SAMPLES) {
        await failOpen("invalid_input"); return undefined;
      }
      const pcmB64 = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString("base64");
      const res = await sendRequest({ op: "score", pcm_b64: pcmB64 });
      if (!res.ok) { await failOpen(res.reason, res.timedOut === true); return undefined; }
      if (!validProb(res.message.probability)) { await failOpen("protocol_error", true); return undefined; }
      return res.message.probability;
    },
    async reset() {
      if (!ready) return false;
      const res = await sendRequest({ op: "reset" });
      if (!res.ok || res.message.reset !== true) { await failOpen(res.ok ? "protocol_error" : res.reason, res.timedOut === true); return false; }
      return true;
    },
    close(options) { return terminate({ force: false, timeoutMs: options?.timeoutMs }); },
  };
}
