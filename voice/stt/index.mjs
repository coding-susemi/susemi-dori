import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_DISTRO = "SusemiVoice-W1";
const DEFAULT_PYTHON = "/opt/voice-envs/stt-v2/bin/python";
const SHUTDOWN_TIMEOUT_MS = 10_000;
const STDERR_TAIL_BYTES = 4096;

export class SttError extends Error {
  constructor(code, reason, missing = null) {
    super(reason);
    this.name = "SttError";
    this.code = code;
    this.missing = missing;
  }
}

/** Windows path -> WSL path. POSIX absolute paths pass through untouched. */
export function wslPath(path) {
  const value = String(path).replaceAll("\\", "/");
  if (/^[A-Za-z]:\//u.test(value)) return `/mnt/${value[0].toLowerCase()}${value.slice(2)}`;
  if (value.startsWith("/")) return value;
  return wslPath(resolve(value));
}

/**
 * Persistent offline STT lane: Silero VAD segmentation + faster-whisper large-v3.
 * Requests are serialized because the worker owns a single GPU model instance.
 */
export function createSttClient({
  modelDir = join(HERE, "..", "models", "faster-whisper", "large-v3"),
  vadDir = join(HERE, "..", "models", "silero-vad"),
  pythonBin = DEFAULT_PYTHON,
  distro = DEFAULT_DISTRO,
  workerPath = join(HERE, "worker.py"),
  spawnFn = spawn,
} = {}) {
  let child = null;
  let closed = false;
  let fatal = null;
  let exitPromise = null;
  let stderrTail = "";
  let nextId = 0;
  let queue = Promise.resolve();
  const pending = new Map();

  function settle(error) {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  }

  function fail(error) {
    child = null;
    settle(error);
  }

  function start() {
    if (child) return child;
    if (fatal) throw fatal;
    if (closed) throw new SttError("STT_CLOSED", "STT client is closed");
    const proc = spawnFn("wsl.exe", ["-d", distro, "--", pythonBin, "-B", wslPath(workerPath),
      "--model-dir", wslPath(modelDir), "--vad-dir", wslPath(vadDir)],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    child = proc;
    stderrTail = "";
    proc.stderr.on("data", (data) => {
      stderrTail = (stderrTail + data).slice(-STDERR_TAIL_BYTES);
    });
    proc.stderr.on("error", () => {});
    const lines = createInterface({ input: proc.stdout });
    exitPromise = new Promise((resolveExit) => {
      proc.once("close", (code, signal) => {
        lines.close();
        resolveExit({ code, signal });
        if (child !== proc) return;
        child = null;
        if (fatal) settle(fatal);
        else settle(new SttError("STT_WORKER_EXIT",
          `STT worker exited ${code ?? signal}: ${stderrTail.trim() || "no stderr"}`));
      });
    });
    proc.once("error", (error) => {
      if (child !== proc) return;
      fail(new SttError("STT_WORKER_SPAWN", `cannot start STT worker: ${error.message}`));
    });
    proc.stdin.on("error", () => {});
    lines.on("line", (line) => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        fail(new SttError("STT_PROTOCOL", `malformed STT worker line: ${line.slice(0, 200)}`));
        return;
      }
      if (message.type === "fatal") {
        fatal = new SttError(message.code ?? "STT_FATAL", message.reason ?? "STT worker failed",
          message.missing ?? null);
        fail(fatal);
        return;
      }
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.type === "error") {
        entry.reject(new SttError(message.code ?? "STT_ERROR", message.reason ?? "STT failed"));
      } else if (message.type === "result") {
        entry.resolve(message.result);
      } else {
        entry.reject(new SttError("STT_PROTOCOL", `unexpected STT message type: ${message.type}`));
      }
    });
    return proc;
  }

  function request(op, payload) {
    const proc = start();
    const id = ++nextId;
    return new Promise((resolveRequest, rejectRequest) => {
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
      proc.stdin.write(`${JSON.stringify({ id, op, ...payload })}\n`, (error) => {
        if (!error) return;
        pending.delete(id);
        rejectRequest(new SttError("STT_WRITE_FAILED", `cannot write to STT worker: ${error.message}`));
      });
    });
  }

  function call(op, payload) {
    const run = queue.then(() => request(op, payload));
    queue = run.catch(() => {});
    return run;
  }

  return {
    /** Transcribe a wav file; resolves to { segments, text, elapsedMs }. */
    transcribeWav(wavPath, { language = "ko" } = {}) {
      return call("transcribe", { wavPath: wslPath(wavPath), language });
    },
    /** Load the models onto the GPU without transcribing. */
    load() {
      return call("load", {});
    },
    /** Drop model references and release CUDA memory. */
    unload() {
      return call("unload", {});
    },
    ping() {
      return call("ping", {});
    },
    async close() {
      if (closed) return;
      closed = true;
      const proc = child;
      child = null;
      if (!proc) return;
      try {
        proc.stdin.end('{"op":"shutdown"}\n');
      } catch {
        proc.kill();
      }
      const timeout = new Promise((resolveTimeout) => {
        const timer = setTimeout(() => resolveTimeout("timeout"), SHUTDOWN_TIMEOUT_MS);
        timer.unref?.();
      });
      const outcome = await Promise.race([exitPromise, timeout]);
      if (outcome === "timeout") proc.kill();
      settle(new SttError("STT_CLOSED", "STT client is closed"));
    },
  };
}

function parseArgs(argv) {
  const flags = {
    "--wav": "wav", "--out": "out", "--model-dir": "modelDir", "--vad-dir": "vadDir",
    "--python-bin": "pythonBin", "--distro": "distro", "--language": "language",
  };
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--help" || flag === "-h") {
      options.help = true;
      continue;
    }
    const key = flags[flag];
    if (!key) throw new SttError("INVALID_ARGUMENT", `unknown argument: ${flag}`);
    const value = argv[index + 1];
    if (value === undefined) throw new SttError("INVALID_ARGUMENT", `${flag} needs a value`);
    options[key] = value;
    index += 1;
  }
  if (!options.help && !options.wav) throw new SttError("INVALID_ARGUMENT", "--wav is required");
  return options;
}

const USAGE = `usage: node voice/stt/index.mjs --wav <path> [--out <json>]
       [--model-dir <path>] [--vad-dir <path>] [--python-bin <path>]
       [--distro <name>] [--language <code>]`;

export async function runCli(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.code}: ${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const client = createSttClient({
    modelDir: options.modelDir,
    vadDir: options.vadDir,
    pythonBin: options.pythonBin,
    distro: options.distro,
  });
  try {
    const result = await client.transcribeWav(options.wav, { language: options.language ?? "ko" });
    const json = `${JSON.stringify(result, null, 2)}\n`;
    if (options.out) await writeFile(options.out, json);
    else process.stdout.write(json);
    return 0;
  } catch (error) {
    const code = error.code ?? "STT_FAILED";
    const detail = error.missing?.length ? `\nmissing: ${error.missing.join(", ")}` : "";
    process.stderr.write(`${code}: ${error.message}${detail}\n`);
    return 1;
  } finally {
    await client.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = await runCli(process.argv.slice(2));
}
