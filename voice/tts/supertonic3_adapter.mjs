import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { readWavInfo } from "./cosyvoice3_adapter.mjs";
import { WSL_DISTRO, toWslPath } from "./fish_client.mjs";
import { TtsError } from "./reference.mjs";

export const SUPERTONIC3_PYTHON = "/opt/voice-envs/supertonic/bin/python";
export const SUPERTONIC3_ENGINE = "supertonic3";
export const SUPERTONIC3_DEVICE = "cpu";
export const SUPERTONIC3_DEFAULT_VOICE_STYLE = "F1";
export const SUPERTONIC3_VOICE_STYLES = Object.freeze(["F1", "F2", "F3", "F4", "F5"]);

const SUPERTONIC3_WORKER = fileURLToPath(new URL("./supertonic3_worker.py", import.meta.url));
const SHUTDOWN_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 5_000;
const MAX_STDERR = 8192;
const READY_HANDSHAKE_MS = 120_000;

/** The preset contract: only F1..F5 exist, and anything else is a caller bug. */
export function assertSupertonicVoiceStyle(value) {
  if (typeof value !== "string" || !SUPERTONIC3_VOICE_STYLES.includes(value)) {
    throw new TtsError("INVALID_VOICE_STYLE",
      `INVALID_VOICE_STYLE: ${String(value)} (allowed: ${SUPERTONIC3_VOICE_STYLES.join(", ")})`);
  }
  return value;
}

/**
 * Terminate the Linux worker by pid instead of SIGTERM-ing the wsl.exe relay.
 * Killing the relay directly has been observed to wedge the WSL service; with no
 * pid there is no safe target, so the caller falls back to closing the relay's
 * stdin and letting the worker's own shutdown path finish.
 */
function killWorkerInWsl(distro, pid) {
  if (!pid) return false;
  try {
    const result = spawnSync("wsl.exe", ["-d", distro, "--", "kill", "-TERM", String(pid)],
      { windowsHide: true, timeout: 5_000 });
    return result.status === 0;
  } catch {
    return false;
  }
}

/** Persistent stdio client for supertonic3_worker.py inside the approved WSL distro. */
class Supertonic3Worker {
  #child = null;
  #pending = new Map();
  #id = 0;
  #stderr = "";
  #ready = null;
  #readyWaiters = [];
  #startupError = null;

  constructor({ pythonPath, distro, modelDir, voiceStyle, launch, timeoutMs, killGraceMs }) {
    this.pythonPath = pythonPath;
    this.distro = distro;
    this.modelDir = modelDir;
    this.voiceStyle = voiceStyle;
    this.launch = launch;
    this.timeoutMs = timeoutMs;
    this.killGraceMs = killGraceMs;
  }

  get running() {
    return this.#child !== null;
  }

  get ready() {
    return this.#ready;
  }

  #start() {
    if (this.#child) return this.#child;
    const args = ["-d", this.distro, "--", this.pythonPath, "-B", toWslPath(SUPERTONIC3_WORKER),
      "--model-dir", toWslPath(this.modelDir), "--voice-style", this.voiceStyle];
    const child = this.launch("wsl.exe", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child = child;
    this.#stderr = "";
    this.#ready = null;
    this.#readyWaiters = [];
    this.#startupError = null;
    child.stderr.on("data", (data) => {
      this.#stderr = (this.#stderr + data).slice(-MAX_STDERR);
    });
    const lines = createInterface({ input: child.stdout });
    child.stdin.on("error", (error) => this.#fail(new TtsError("TTS_WORKER_IO", error.message)));
    child.once("error", (error) => {
      if (this.#child !== child) return;
      // A spawn error is followed by `close`, never `exit`, and the stdio pipes are
      // destroyed, so this worker can never serve a request: forget it instead of
      // poisoning every later call with the dead child.
      this.#child = null;
      this.#ready = null;
      lines.close();
      this.#fail(new TtsError("TTS_WORKER_LAUNCH", error.message));
    });
    child.once("exit", (code) => {
      if (this.#child !== child) return;
      this.#child = null;
      lines.close();
      this.#fail(this.#startupError ?? new TtsError("TTS_WORKER_EXITED",
        `Supertonic 3 worker exited ${code}: ${this.#stderr.trim().slice(-2000)}`));
    });
    lines.on("line", (line) => {
      if (this.#child !== child) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        this.#fail(new TtsError("TTS_PROTOCOL", `Malformed worker line: ${line.slice(0, 200)}`));
        return;
      }
      if (event.id === null) {
        if (event.type === "ready") {
          this.#ready = event;
          this.#settleReady(event);
        } else if (event.type === "error") {
          this.#startupError = new TtsError(event.code, event.reason);
          this.#fail(this.#startupError);
        }
        return;
      }
      const pending = this.#pending.get(event.id);
      if (!pending) return;
      this.#pending.delete(event.id);
      if (event.type === "error") pending.reject(new TtsError(event.code, event.reason));
      else pending.resolve(event.result);
    });
    return child;
  }

  #fail(error) {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
    this.#rejectReady(error);
  }

  #settleReady(event) {
    const waiters = this.#readyWaiters;
    this.#readyWaiters = [];
    for (const waiter of waiters) waiter.resolve(event);
  }

  #rejectReady(error) {
    const waiters = this.#readyWaiters;
    this.#readyWaiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }

  /**
   * A request must not be written before the worker announced readiness: WSL has been
   * observed to drop stdin bytes written during the relay's startup window, which left
   * the worker blocked on pipe_read while the caller waited the full request timeout.
   * A worker that never becomes ready is reaped through its own relay (stdin EOF plus a
   * delayed relay kill); the worker script has no `--instance` marker, so there is no
   * broader handle to target and none is ever used.
   */
  #awaitReady(timeoutMs) {
    if (this.#ready) return Promise.resolve(this.#ready);
    if (this.#startupError) return Promise.reject(this.#startupError);
    return new Promise((resolveReady, rejectReady) => {
      let timer = null;
      const waiter = {
        resolve: (event) => {
          if (timer) clearTimeout(timer);
          resolveReady(event);
        },
        reject: (error) => {
          if (timer) clearTimeout(timer);
          rejectReady(error);
        },
      };
      this.#readyWaiters.push(waiter);
      timer = setTimeout(() => {
        const index = this.#readyWaiters.indexOf(waiter);
        if (index >= 0) this.#readyWaiters.splice(index, 1);
        this.stop();
        rejectReady(new TtsError("TTS_READY_TIMEOUT", `worker ready exceeded ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();
    });
  }

  async call(op, payload = {}, timeoutMs = this.timeoutMs) {
    const child = this.#start();
    await this.#awaitReady(Math.min(timeoutMs, READY_HANDSHAKE_MS));
    const id = ++this.#id;
    return new Promise((resolveCall, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new TtsError("TTS_TIMEOUT", `${op} exceeded ${timeoutMs} ms`));
        this.stop(); // A worker that ignores its own deadline is not reusable.
      }, timeoutMs);
      timer.unref?.();
      this.#pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolveCall(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      child.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`, (error) => {
        if (!error) return;
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(new TtsError("TTS_WORKER_IO", error.message));
      });
    });
  }

  stop() {
    const child = this.#child;
    const pid = this.#ready?.pid ?? null;
    this.#child = null;
    this.#ready = null;
    this.#startupError = null;
    this.#fail(new TtsError("TTS_WORKER_STOPPED", "The Supertonic 3 worker was stopped"));
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // The pipe may already be gone; the Linux-side kill below still applies.
    }
    killWorkerInWsl(this.distro, pid);
    const timer = setTimeout(() => child.kill(), this.killGraceMs);
    timer.unref?.();
    child.once("exit", () => clearTimeout(timer));
  }

  async close() {
    const child = this.#child;
    if (!child) return;
    if (child.exitCode !== null) {
      this.#child = null;
      return;
    }
    const pid = this.#ready?.pid ?? null;
    const exited = new Promise((resolveExit) => child.once("close", resolveExit));
    child.stdin.write('{"op":"shutdown"}\n', () => {});
    const timer = setTimeout(() => {
      killWorkerInWsl(this.distro, pid);
      child.kill();
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref?.();
    await exited;
    clearTimeout(timer);
    this.#child = null;
    this.#ready = null;
    this.#fail(new TtsError("TTS_WORKER_STOPPED", "The Supertonic 3 worker was closed"));
  }
}

/**
 * CPU-only Supertonic 3 preset adapter (zero GPU VRAM).
 *
 * No owner reference is needed: the voice is one of the built-in F1..F5 presets
 * and the result names it as `speakerSource: "supertonic3_preset_<style>"`.
 * The adapter never trusts a worker's success line: it re-reads the WAV the
 * worker wrote and compares the header, frame count, duration, and byte size.
 */
export function createSupertonic3Adapter({
  voiceDir,
  modelDir,
  voiceStyle = SUPERTONIC3_DEFAULT_VOICE_STYLE,
  distro = WSL_DISTRO,
  pythonPath = SUPERTONIC3_PYTHON,
  launch = spawn,
  timeoutMs = 300_000,
  killGraceMs = KILL_GRACE_MS,
} = {}) {
  if (typeof voiceDir !== "string" || !voiceDir) {
    throw new TypeError("A Supertonic 3 voice dir is required");
  }
  const modelRoot = modelDir ?? resolve(voiceDir, "models", "supertonic", "3");
  const defaultStyle = assertSupertonicVoiceStyle(voiceStyle);
  const worker = new Supertonic3Worker({
    pythonPath, distro, modelDir: modelRoot, voiceStyle: defaultStyle, launch, timeoutMs, killGraceMs,
  });
  let closed = false;

  const guard = () => {
    if (closed) throw new TtsError("TTS_CLOSED", "The Supertonic 3 adapter is closed");
  };
  const requireText = (text) => {
    if (typeof text !== "string" || !text.trim()) throw new TtsError("INVALID_TEXT", "text is required");
  };
  const requireWavPath = (outWav) => {
    if (typeof outWav !== "string" || !outWav) throw new TtsError("INVALID_PATH", "outWav is required");
    return resolve(outWav);
  };
  const contract = (status, style) => {
    if (status?.loaded !== true) {
      throw new TtsError("TTS_OFFLINE_CONTRACT", "Supertonic 3 worker did not load the model");
    }
    if (status?.device !== SUPERTONIC3_DEVICE || status?.usesGpu !== false ||
        status?.vramAllocatedMb !== 0 || status?.offline !== true) {
      throw new TtsError("TTS_OFFLINE_CONTRACT",
        `Supertonic 3 contract broken: device=${status?.device} usesGpu=${status?.usesGpu} ` +
        `vramAllocatedMb=${status?.vramAllocatedMb} offline=${status?.offline}`);
    }
    const styles = Array.isArray(status?.voiceStyles) ? status.voiceStyles : [];
    const missing = SUPERTONIC3_VOICE_STYLES.filter((name) => !styles.includes(name));
    if (missing.length > 0) {
      throw new TtsError("TTS_OFFLINE_CONTRACT",
        `Supertonic 3 preset styles missing: ${missing.join(", ")}`);
    }
    return {
      ...status,
      engine: SUPERTONIC3_ENGINE,
      device: SUPERTONIC3_DEVICE,
      usesGpu: false,
      vramAllocatedMb: 0,
      offline: true,
      voiceStyle: style,
      modelDir: modelRoot,
      modelDirPresent: existsSync(modelRoot),
    };
  };

  function getInfo() {
    return {
      engine: SUPERTONIC3_ENGINE,
      device: SUPERTONIC3_DEVICE,
      usesGpu: false,
      vramAllocatedMb: 0,
      offline: true,
      voiceStyle: defaultStyle,
      modelDir: modelRoot,
      modelDirPresent: existsSync(modelRoot),
      running: worker.running,
    };
  }

  async function check() {
    guard();
    const status = await worker.call("check", {}, timeoutMs);
    return contract(status, status?.voiceStyle ?? defaultStyle);
  }

  async function synthesize(text, outWav, { voiceStyle } = {}) {
    guard();
    requireText(text);
    const style = assertSupertonicVoiceStyle(voiceStyle ?? defaultStyle);
    const target = requireWavPath(outWav);
    const result = await worker.call("synth", { text, voiceStyle: style, outWav: toWslPath(target) },
      timeoutMs);
    const expectedSource = `supertonic3_preset_${style}`;
    if (result?.speakerSource !== expectedSource) {
      throw new TtsError("TTS_SPEAKER_SOURCE",
        `Supertonic 3 reported speakerSource=${result?.speakerSource}, expected ${expectedSource}`);
    }
    if (result?.voiceStyle !== style) {
      throw new TtsError("TTS_SPEAKER_SOURCE",
        `Supertonic 3 reported voiceStyle=${result?.voiceStyle}, expected ${style}`);
    }
    if (result?.usesGpu !== false || result?.vramAllocatedMb !== 0 || result?.offline !== true) {
      throw new TtsError("TTS_OFFLINE_CONTRACT",
        `Supertonic 3 result contract broken: usesGpu=${result?.usesGpu} ` +
        `vramAllocatedMb=${result?.vramAllocatedMb} offline=${result?.offline}`);
    }
    let info;
    try {
      info = await readWavInfo(target);
    } catch (error) {
      if (error instanceof TtsError) throw error;
      throw new TtsError("TTS_OUTPUT_INVALID", `Unreadable WAV ${target}: ${error.message}`);
    }
    if (info.channels !== 1 || info.bitsPerSample !== 16) {
      throw new TtsError("TTS_OUTPUT_INVALID",
        `Expected mono s16le in ${target}, got ${info.channels}ch/${info.bitsPerSample}bit`);
    }
    if (info.sampleRate !== result.sampleRate) {
      throw new TtsError("TTS_OUTPUT_INVALID",
        `WAV sample rate ${info.sampleRate} does not match worker ${result.sampleRate}`);
    }
    if (info.frames !== result.frames) {
      throw new TtsError("TTS_OUTPUT_INVALID",
        `WAV has ${info.frames} frames but worker reported ${result.frames}`);
    }
    if (info.bytes !== result.bytes) {
      throw new TtsError("TTS_OUTPUT_INVALID",
        `WAV is ${info.bytes} bytes but worker reported ${result.bytes}`);
    }
    if (Math.abs(info.durationMs - result.durationMs) > 2) {
      throw new TtsError("TTS_OUTPUT_INVALID",
        `WAV duration ${info.durationMs} ms does not match worker ${result.durationMs} ms`);
    }
    if (info.durationMs < 1) {
      throw new TtsError("TTS_OUTPUT_TOO_SHORT", `${target} is ${info.durationMs} ms`);
    }
    return {
      ...result,
      engine: SUPERTONIC3_ENGINE,
      device: SUPERTONIC3_DEVICE,
      usesGpu: false,
      vramAllocatedMb: 0,
      offline: true,
      wavPath: target,
      voiceStyle: style,
      frames: info.frames,
      sampleRate: info.sampleRate,
      channels: info.channels,
      bitsPerSample: info.bitsPerSample,
      durationMs: info.durationMs,
      bytes: info.bytes,
    };
  }

  async function unload() {
    guard();
    if (!worker.running) {
      return { unloaded: false, engine: SUPERTONIC3_ENGINE, device: SUPERTONIC3_DEVICE,
        usesGpu: false, vramAllocatedMb: 0 };
    }
    const result = await worker.call("unload", {}, 60_000);
    if (result?.vramAllocatedMb !== 0) {
      throw new TtsError("TTS_OFFLINE_CONTRACT",
        `Supertonic 3 unload reported vramAllocatedMb=${result?.vramAllocatedMb}`);
    }
    return { ...result, engine: SUPERTONIC3_ENGINE, device: SUPERTONIC3_DEVICE,
      usesGpu: false, vramAllocatedMb: 0 };
  }

  return {
    engine: SUPERTONIC3_ENGINE,
    device: SUPERTONIC3_DEVICE,
    usesGpu: false,
    vramAllocatedMb: 0,
    offline: true,
    getInfo,
    check,
    synthesize,
    unload,
    get running() {
      return worker.running;
    },
    get voiceStyle() {
      return defaultStyle;
    },
    async close() {
      if (closed) return;
      closed = true;
      await worker.close();
    },
  };
}
