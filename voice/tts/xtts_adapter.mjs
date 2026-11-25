import { spawn } from "node:child_process";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { WSL_DISTRO, toWslPath } from "./fish_client.mjs";
import { TtsError, assertApprovedReferencePath, requireOwnerReference } from "./reference.mjs";

export const XTTS_SAMPLE_RATE = 24_000;
export const XTTS_PYTHON = "/opt/voice-envs/tts/xtts-eval/bin/python";
const XTTS_WORKER = fileURLToPath(new URL("./xtts_worker.py", import.meta.url));
const MAX_PCM_BYTES = XTTS_SAMPLE_RATE * 2 * 300; // 5 minutes of 24 kHz mono PCM16.
const MAX_STDERR = 8192;
const SHUTDOWN_TIMEOUT_MS = 5_000;

export class XttsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "XttsError";
    this.code = code;
  }
}

/** Wrap the pinned XTTS stream in a standard 44-byte RIFF/WAVE header (mono PCM16). */
export function wavFromPcmChunks(chunks, sampleRate = XTTS_SAMPLE_RATE) {
  const pcm = Buffer.concat(chunks);
  if (pcm.length === 0) throw new XttsError("XTTS_EMPTY_AUDIO", "XTTS produced no PCM");
  if (pcm.length % 2 !== 0) throw new XttsError("XTTS_INVALID_PCM", "XTTS PCM is not 16-bit framed");
  if (pcm.length > 0xffff_ffff - 36) throw new XttsError("XTTS_OUTPUT_LIMIT", "XTTS output exceeds WAV limits");
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Persistent stdio client for xtts_worker.py; the worker is launched with the pinned reference. */
class XttsWorker {
  #child = null;
  #pending = null;
  #startupError = null;
  #stderr = "";
  #id = 0;

  constructor({ distro, pythonPath, voiceDir, referenceWav, launch, timeoutMs }) {
    this.distro = distro;
    this.pythonPath = pythonPath;
    this.voiceDir = voiceDir;
    this.referenceWav = referenceWav;
    this.launch = launch;
    this.timeoutMs = timeoutMs;
  }

  get running() {
    return this.#child !== null;
  }

  #start() {
    if (this.#child) return this.#child;
    const args = ["-d", this.distro, "--", this.pythonPath, "-B", toWslPath(XTTS_WORKER),
      "--voice-dir", toWslPath(this.voiceDir), "--reference", toWslPath(this.referenceWav)];
    const child = this.launch("wsl.exe", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child = child;
    this.#startupError = null;
    this.#stderr = "";
    child.stderr.on("data", (data) => { this.#stderr = (this.#stderr + data).slice(-MAX_STDERR); });
    child.stdin.on("error", (error) => this.stop(new XttsError("XTTS_WORKER_IO", error.message)));
    child.once("error", (error) => this.stop(new XttsError("XTTS_WORKER_LAUNCH", error.message)));
    const lines = createInterface({ input: child.stdout });
    child.once("exit", (code) => {
      if (this.#child !== child) return;
      this.#child = null;
      lines.close();
      this.#fail(this.#startupError ?? new XttsError("XTTS_WORKER_EXITED",
        `XTTS worker exited ${code}: ${this.#stderr.trim().slice(-2000)}`));
    });
    lines.on("line", (line) => this.#receive(line));
    return child;
  }

  #receive(line) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      this.stop(new XttsError("XTTS_PROTOCOL", `Malformed XTTS worker line: ${line.slice(0, 200)}`));
      return;
    }
    if (event.id === null) {
      if (event.type === "error") this.#startupError = new XttsError(event.code, event.reason);
      return;
    }
    const pending = this.#pending;
    if (!pending || event.id !== pending.id) return;
    if (event.type === "pcm") {
      if (typeof event.pcm !== "string") {
        this.stop(new XttsError("XTTS_PROTOCOL", "XTTS PCM chunk is not base64 text"));
        return;
      }
      try {
        pending.onChunk({ pcm: Buffer.from(event.pcm, "base64"), sampleRate: event.sampleRate,
          channels: event.channels, encoding: event.encoding });
      } catch (error) {
        this.stop(error);
      }
      return;
    }
    if (event.type === "error") {
      this.#fail(new XttsError(event.code, event.reason));
      return;
    }
    if (event.type === "done") {
      this.#settle();
      pending.resolve(event.result);
    }
  }

  #settle() {
    const pending = this.#pending;
    this.#pending = null;
    return pending;
  }

  #fail(error) {
    this.#settle()?.reject(error);
  }

  stop(error = new XttsError("XTTS_WORKER_STOPPED", "The XTTS worker was stopped")) {
    const child = this.#child;
    this.#child = null;
    this.#startupError = null;
    this.#fail(error);
    child?.kill();
  }

  request({ text, signal, onChunk, timeoutMs = this.timeoutMs }) {
    if (this.#pending) throw new XttsError("XTTS_BUSY", "XTTS synthesis is already running");
    const child = this.#start();
    const id = ++this.#id;
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.stop(new XttsError("XTTS_TIMEOUT", `XTTS synthesis exceeded ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();
      const cancel = () => this.stop(new XttsError("XTTS_CANCELLED", "XTTS synthesis was cancelled"));
      signal?.addEventListener("abort", cancel, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      this.#pending = {
        id,
        onChunk,
        resolve: (value) => { cleanup(); resolveCall(value); },
        reject: (error) => { cleanup(); rejectCall(error); },
      };
      child.stdin.write(`${JSON.stringify({ id, op: "synth", text })}\n`, (error) => {
        if (error) this.stop(new XttsError("XTTS_WORKER_IO", error.message));
      });
    });
  }

  async close() {
    const child = this.#child;
    if (!child) return;
    if (child.exitCode !== null) {
      this.#child = null;
      return;
    }
    const exited = new Promise((resolveExit) => child.once("close", resolveExit));
    child.stdin.write('{"op":"shutdown"}\n', () => {});
    const timer = setTimeout(() => child.kill(), SHUTDOWN_TIMEOUT_MS);
    timer.unref?.();
    await exited;
    clearTimeout(timer);
    this.#child = null;
    this.#fail(new XttsError("XTTS_WORKER_STOPPED", "The XTTS worker was closed"));
  }
}

/**
 * Owner-conditioned XTTS2 comparison engine. It conditions on the approved owner
 * reference only; a missing or different WAV never reaches a worker launch.
 */
export function createXttsAdapter({ voiceDir, referenceWav, distro = WSL_DISTRO,
  pythonPath = XTTS_PYTHON, launch = spawn, timeoutMs = 300_000 } = {}) {
  if (typeof voiceDir !== "string" || !voiceDir) throw new TypeError("An XTTS voice dir is required");
  if (typeof referenceWav !== "string" || !referenceWav) {
    throw new TypeError("An XTTS reference wav is required");
  }
  const worker = new XttsWorker({ voiceDir, referenceWav, distro, pythonPath, launch, timeoutMs });
  let closed = false;

  async function synthesize(text, outWav, { signal } = {}) {
    if (closed) throw new XttsError("TTS_CLOSED", "The XTTS adapter is closed");
    if (typeof text !== "string" || !text.trim()) throw new XttsError("INVALID_TEXT", "text is required");
    if (typeof outWav !== "string" || !outWav) throw new XttsError("INVALID_PATH", "outWav is required");
    if (signal?.aborted) throw new XttsError("XTTS_CANCELLED", "XTTS synthesis was cancelled");
    assertApprovedReferencePath(referenceWav, voiceDir);
    await requireOwnerReference(referenceWav);
    const chunks = [];
    let total = 0;
    const started = performance.now();
    const result = await worker.request({
      text,
      signal,
      timeoutMs,
      onChunk(chunk) {
        if (chunk.sampleRate !== XTTS_SAMPLE_RATE || chunk.channels !== 1 || chunk.encoding !== "s16le") {
          throw new XttsError("XTTS_INVALID_PCM", "Expected pinned 24 kHz mono s16le PCM");
        }
        total += chunk.pcm.length;
        if (total > MAX_PCM_BYTES) throw new XttsError("XTTS_OUTPUT_LIMIT", "XTTS output limit exceeded");
        chunks.push(chunk.pcm);
      },
    });
    if (result?.speakerSource !== "owner_reference_conditioning") {
      throw new XttsError("XTTS_SPEAKER_SOURCE", "XTTS did not condition on the owner reference");
    }
    const target = resolve(outWav);
    const wav = wavFromPcmChunks(chunks);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(`${target}.part`, wav);
    await rename(`${target}.part`, target);
    return {
      engine: "xtts2",
      wavPath: target,
      durationMs: Math.round((total / 2 / XTTS_SAMPLE_RATE) * 1000),
      elapsedMs: Math.round(performance.now() - started),
      sampleRate: XTTS_SAMPLE_RATE,
      channels: 1,
      bytes: wav.length,
      pcmBytes: total,
      referenceWav: resolve(referenceWav),
      speakerSource: "owner_reference_conditioning",
    };
  }

  async function unload() {
    const unloaded = worker.running;
    await worker.close();
    return { unloaded };
  }

  return {
    synthesize,
    unload,
    async close() {
      if (closed) return;
      closed = true;
      await worker.close();
    },
  };
}
