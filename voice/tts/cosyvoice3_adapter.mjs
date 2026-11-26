import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { open } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { readGpuVram } from "../resources/vram.mjs";
import { WSL_DISTRO, toWslPath } from "./fish_client.mjs";
import { TtsError, assertApprovedReferencePath, requireOwnerReference } from "./reference.mjs";

export const COSYVOICE3_PYTHON = "/opt/voice-envs/cosyvoice311/bin/python";
export const COSYVOICE3_SAMPLE_RATE = 24_000;
export const COSYVOICE3_VRAM_TOLERANCE_MB = 1024;
export const COSYVOICE3_ENGINE = "cosyvoice3";
const COSYVOICE3_WORKER = fileURLToPath(new URL("./cosyvoice3_worker.py", import.meta.url));
const SHUTDOWN_TIMEOUT_MS = 5_000;
const KILL_GRACE_MS = 5_000;
const MAX_STDERR = 8192;

/**
 * Terminate the Linux worker by pid instead of SIGTERM-ing the wsl.exe relay.
 * Killing the relay directly has been observed to wedge the WSL service; the
 * relay exits on its own once its Linux child dies.
 */
function killWorkerInWsl(distro, pid) {
  const args = pid
    ? ["-d", distro, "--", "kill", "-TERM", String(pid)]
    : ["-d", distro, "--", "pkill", "-f", "cosyvoice3_worker.py"];
  try {
    const result = spawnSync("wsl.exe", args, { windowsHide: true, timeout: 5_000 });
    return result.status === 0;
  } catch {
    return false;
  }
}

/**
 * Read the fmt/data layout of a mono PCM16 WAV from disk.
 *
 * The adapter never trusts a worker's success line: it opens the bytes the worker
 * wrote and checks the header, channel count, sample width, sample rate, and the
 * frame count that determines the real duration.
 */
export async function readWavInfo(path) {
  let handle;
  try {
    handle = await open(path, "r");
  } catch (error) {
    throw new TtsError("TTS_OUTPUT_INVALID", `Cannot open WAV ${path}: ${error.message}`);
  }
  try {
    const info = await handle.stat();
    if (info.size < 44) throw new TtsError("TTS_OUTPUT_INVALID", `WAV is too short: ${path}`);
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    if (bytesRead < 12 || header.toString("ascii", 0, 4) !== "RIFF" ||
        header.toString("ascii", 8, 12) !== "WAVE") {
      throw new TtsError("TTS_OUTPUT_INVALID", `Not a RIFF/WAVE file: ${path}`);
    }
    let offset = 12;
    let fmt = null;
    let dataBytes = 0;
    while (offset + 8 <= info.size) {
      const chunk = Buffer.alloc(8);
      const read = await handle.read(chunk, 0, 8, offset);
      if (read.bytesRead < 8) break;
      const id = chunk.toString("ascii", 0, 4);
      const size = chunk.readUInt32LE(4);
      const body = offset + 8;
      if (body + size > info.size) {
        throw new TtsError("TTS_OUTPUT_INVALID", `Truncated ${id} chunk in ${path}`);
      }
      if (id === "fmt ") {
        const fmtBytes = Buffer.alloc(Math.min(size, 16));
        await handle.read(fmtBytes, 0, fmtBytes.length, body);
        fmt = {
          audioFormat: fmtBytes.readUInt16LE(0),
          channels: fmtBytes.readUInt16LE(2),
          sampleRate: fmtBytes.readUInt32LE(4),
          bitsPerSample: fmtBytes.readUInt16LE(14),
        };
      } else if (id === "data") {
        dataBytes += size;
      }
      offset = body + size + (size % 2);
    }
    if (!fmt) throw new TtsError("TTS_OUTPUT_INVALID", `No fmt chunk in ${path}`);
    if (dataBytes === 0) throw new TtsError("TTS_OUTPUT_INVALID", `No data chunk in ${path}`);
    if (fmt.audioFormat !== 1 || fmt.channels !== 1 || fmt.bitsPerSample !== 16) {
      throw new TtsError("TTS_OUTPUT_INVALID",
        `Expected mono PCM16 in ${path}, got format ${fmt.audioFormat}/${fmt.channels}ch/${fmt.bitsPerSample}bit`);
    }
    const frames = dataBytes / (fmt.channels * (fmt.bitsPerSample / 8));
    return {
      path,
      sampleRate: fmt.sampleRate,
      channels: fmt.channels,
      bitsPerSample: fmt.bitsPerSample,
      dataBytes,
      frames,
      durationMs: Math.round((frames * 1000) / fmt.sampleRate),
      bytes: info.size,
    };
  } finally {
    await handle.close();
  }
}

/** Persistent stdio client for cosyvoice3_worker.py inside the approved WSL distro. */
class CosyVoice3Worker {
  #child = null;
  #pending = new Map();
  #id = 0;
  #stderr = "";
  #ready = null;
  #startupError = null;

  constructor({ pythonPath, distro, modelDir, referenceWav, device, launch, timeoutMs }) {
    this.pythonPath = pythonPath;
    this.distro = distro;
    this.modelDir = modelDir;
    this.referenceWav = referenceWav;
    this.device = device;
    this.launch = launch;
    this.timeoutMs = timeoutMs;
  }

  get running() {
    return this.#child !== null;
  }

  get ready() {
    return this.#ready;
  }

  #start() {
    if (this.#child) return this.#child;
    const args = ["-d", this.distro, "--", this.pythonPath, "-B", toWslPath(COSYVOICE3_WORKER),
      "--model-dir", toWslPath(this.modelDir), "--device", this.device];
    if (this.referenceWav && existsSync(this.referenceWav)) {
      args.push("--reference", toWslPath(this.referenceWav));
    }
    const child = this.launch("wsl.exe", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child = child;
    this.#stderr = "";
    this.#ready = null;
    this.#startupError = null;
    child.stderr.on("data", (data) => {
      this.#stderr = (this.#stderr + data).slice(-MAX_STDERR);
    });
    child.stdin.on("error", (error) => this.#fail(new TtsError("TTS_WORKER_IO", error.message)));
    child.once("error", (error) => this.#fail(new TtsError("TTS_WORKER_LAUNCH", error.message)));
    const lines = createInterface({ input: child.stdout });
    child.once("exit", (code) => {
      if (this.#child !== child) return;
      this.#child = null;
      lines.close();
      this.#fail(this.#startupError ?? new TtsError("TTS_WORKER_EXITED",
        `CosyVoice3 worker exited ${code}: ${this.#stderr.trim().slice(-2000)}`));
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
        if (event.type === "ready") this.#ready = event;
        else if (event.type === "error") {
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
  }

  call(op, payload = {}, timeoutMs = this.timeoutMs) {
    const child = this.#start();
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
    this.#fail(new TtsError("TTS_WORKER_STOPPED", "The CosyVoice3 worker was stopped"));
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // The pipe may already be gone; the Linux-side kill below still applies.
    }
    killWorkerInWsl(this.distro, pid);
    const timer = setTimeout(() => child.kill(), KILL_GRACE_MS);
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
    this.#fail(new TtsError("TTS_WORKER_STOPPED", "The CosyVoice3 worker was closed"));
  }
}

/**
 * Owner-conditioned Fun-CosyVoice3-0.5B adapter (GPU).
 *
 * `unload()` drops the model in the worker and then measures real VRAM with
 * nvidia-smi. If memory does not return below `baseline + 1024 MiB` (or cannot be
 * measured), the worker process is terminated so CUDA and ONNX Runtime release
 * 100% of their allocations; the next synthesis relaunches it.
 */
export function createCosyVoice3Adapter({
  voiceDir,
  referenceWav,
  modelDir,
  distro = WSL_DISTRO,
  pythonPath = COSYVOICE3_PYTHON,
  device = "cuda",
  launch = spawn,
  timeoutMs = 300_000,
  readVram = readGpuVram,
  vramToleranceMb = COSYVOICE3_VRAM_TOLERANCE_MB,
} = {}) {
  if (typeof voiceDir !== "string" || !voiceDir) {
    throw new TypeError("A CosyVoice3 voice dir is required");
  }
  if (typeof referenceWav !== "string" || !referenceWav) {
    throw new TypeError("A CosyVoice3 reference wav is required");
  }
  const modelRoot = modelDir ?? resolve(voiceDir, "models", "cosyvoice", "3-0.5b");
  const worker = new CosyVoice3Worker({
    pythonPath, distro, modelDir: modelRoot, referenceWav, device, launch, timeoutMs,
  });
  let closed = false;
  let baselineVramMb = null;
  let baselineError = null;

  async function captureBaseline() {
    if (baselineVramMb !== null || baselineError !== null) return baselineVramMb;
    try {
      const reading = await readVram();
      baselineVramMb = typeof reading === "number" ? reading : reading?.usedMb ?? null;
    } catch (error) {
      baselineError = error instanceof Error ? error.message : String(error);
    }
    return baselineVramMb;
  }

  const guard = () => {
    if (closed) throw new TtsError("TTS_CLOSED", "The CosyVoice3 adapter is closed");
  };
  const requireText = (text) => {
    if (typeof text !== "string" || !text.trim()) throw new TtsError("INVALID_TEXT", "text is required");
  };
  const requireWavPath = (outWav) => {
    if (typeof outWav !== "string" || !outWav) throw new TtsError("INVALID_PATH", "outWav is required");
    return resolve(outWav);
  };

  async function check() {
    guard();
    assertApprovedReferencePath(referenceWav, voiceDir);
    await captureBaseline();
    const status = await worker.call("check", {}, timeoutMs);
    if (status?.usesGpu !== true || status?.offline !== true) {
      throw new TtsError("TTS_OFFLINE_CONTRACT",
        `CosyVoice3 worker reported usesGpu=${status?.usesGpu} offline=${status?.offline}`);
    }
    return {
      ...status,
      engine: COSYVOICE3_ENGINE,
      modelDir: modelRoot,
      referenceWav: resolve(referenceWav),
      referencePresent: existsSync(referenceWav),
      baselineVramMb,
      baselineVramError: baselineError,
    };
  }

  async function synthesize(text, outWav) {
    guard();
    requireText(text);
    const target = requireWavPath(outWav);
    assertApprovedReferencePath(referenceWav, voiceDir);
    const reference = await requireOwnerReference(referenceWav);
    await captureBaseline();
    const result = await worker.call("synth", {
      text,
      referenceWav: toWslPath(reference),
      outWav: toWslPath(target),
    }, timeoutMs);
    if (result?.speakerSource !== "owner_reference_conditioning") {
      throw new TtsError("TTS_SPEAKER_SOURCE", "CosyVoice3 did not condition on the owner reference");
    }
    let info;
    try {
      info = await readWavInfo(target);
    } catch (error) {
      if (error instanceof TtsError) throw error;
      throw new TtsError("TTS_OUTPUT_INVALID", `Unreadable WAV ${target}: ${error.message}`);
    }
    if (info.sampleRate !== result.sampleRate) {
      throw new TtsError("TTS_OUTPUT_INVALID",
        `WAV sample rate ${info.sampleRate} does not match worker ${result.sampleRate}`);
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
      engine: COSYVOICE3_ENGINE,
      usesGpu: true,
      wavPath: target,
      referenceWav: resolve(reference),
      frames: info.frames,
      bytes: info.bytes,
    };
  }

  async function readUsedMb() {
    const reading = await readVram();
    const usedMb = typeof reading === "number" ? reading : reading?.usedMb ?? null;
    return usedMb;
  }

  /** Poll nvidia-smi until the released memory is visible, bounded by a deadline. */
  async function waitForVramBelow(limitMb, timeoutMs = 15_000, intervalMs = 500) {
    const started = Date.now();
    let last = null;
    for (;;) {
      try {
        last = await readUsedMb();
        if (last !== null && last < limitMb) {
          return { vramMb: last, settled: true, waitedMs: Date.now() - started };
        }
      } catch {
        last = null;
      }
      if (Date.now() - started >= timeoutMs) {
        return { vramMb: last, settled: false, waitedMs: Date.now() - started };
      }
      await new Promise((done) => setTimeout(done, intervalMs));
    }
  }

  async function unload() {
    guard();
    const wasRunning = worker.running;
    let workerResult = null;
    if (wasRunning) workerResult = await worker.call("unload", {}, 120_000);
    let immediateVramMb = null;
    let vramError = null;
    try {
      immediateVramMb = await readUsedMb();
    } catch (error) {
      vramError = error instanceof Error ? error.message : String(error);
    }
    const limitMb = baselineVramMb === null ? null : baselineVramMb + vramToleranceMb;
    let vramAfterMb = immediateVramMb;
    let recovered = limitMb === null || vramAfterMb === null ? null : vramAfterMb < limitMb;
    let terminated = false;
    let settled = recovered;
    let waitedMs = 0;
    if (wasRunning && recovered !== true) {
      // Unconfirmed release: terminate the process so CUDA and ONNX Runtime return
      // every byte, then wait until nvidia-smi can actually see it.
      terminated = true;
      await worker.close();
      if (limitMb !== null) {
        const waited = await waitForVramBelow(limitMb);
        vramAfterMb = waited.vramMb ?? vramAfterMb;
        settled = waited.settled;
        waitedMs = waited.waitedMs;
        recovered = settled;
      } else {
        try {
          vramAfterMb = await readUsedMb();
        } catch (error) {
          vramError = error instanceof Error ? error.message : String(error);
        }
      }
    }
    return {
      unloaded: wasRunning,
      worker: workerResult,
      baselineVramMb,
      baselineVramError: baselineError,
      immediateVramMb,
      vramAfterMb,
      vramError,
      limitMb,
      recovered,
      settled,
      terminated,
      waitedMs,
    };
  }

  return {
    engine: COSYVOICE3_ENGINE,
    usesGpu: true,
    synthesize,
    check,
    unload,
    get running() {
      return worker.running;
    },
    get baselineVramMb() {
      return baselineVramMb;
    },
    async close() {
      if (closed) return;
      closed = true;
      await worker.close();
    },
  };
}
