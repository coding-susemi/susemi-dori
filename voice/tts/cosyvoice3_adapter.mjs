import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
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
const READY_HANDSHAKE_MS = 120_000;

const INSTANCE_ID_RE = /^[A-Za-z0-9_-]+$/u;

/**
 * Terminate the Linux worker by its exact pid (from ready) or, if ready has not
 * arrived yet, by its unique per-instance `--instance <uuid>` argv marker.
 * Never runs an unscoped `pkill -f cosyvoice3_worker.py` pattern; if neither
 * pid nor instance marker is present, fails closed without killing anything.
 */
export function killWorkerInWsl(distro, { pid = null, instanceId = null, runSync = spawnSync } = {}) {
  const validPid = Number.isInteger(pid) && pid > 0 ? pid : null;
  const validInstance = typeof instanceId === "string" && INSTANCE_ID_RE.test(instanceId)
    ? instanceId
    : null;

  let args;
  let method;
  if (validPid !== null) {
    method = "pid";
    args = ["-d", distro, "--", "kill", "-TERM", String(validPid)];
  } else if (validInstance !== null) {
    method = "instance_marker";
    args = ["-d", distro, "--", "pkill", "-TERM", "-f", `(^| )--instance ${validInstance}( |$)`];
  } else {
    return {
      ok: false,
      killed: false,
      method: "fail_closed",
      code: "TTS_TERMINATION_UNSCOPED",
      reason: "Refused to terminate CosyVoice3 worker without a Linux pid or unique instance marker",
      pid: null,
      instanceId: null,
    };
  }

  try {
    const result = runSync("wsl.exe", args, { windowsHide: true, timeout: 5_000 });
    return {
      ok: result.status === 0,
      killed: result.status === 0,
      method,
      pid: validPid,
      instanceId: validInstance,
      status: result.status,
    };
  } catch (error) {
    return {
      ok: false,
      killed: false,
      method,
      pid: validPid,
      instanceId: validInstance,
      reason: error instanceof Error ? error.message : String(error),
    };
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
  #readyWaiters = [];
  #startupError = null;
  #activeInstanceId = null;
  #lastTermination = null;

  constructor({
    pythonPath,
    distro,
    modelDir,
    referenceWav,
    device,
    launch,
    timeoutMs,
    instanceId,
    runSync = spawnSync,
    shutdownTimeoutMs = SHUTDOWN_TIMEOUT_MS,
    killGraceMs = KILL_GRACE_MS,
  }) {
    this.pythonPath = pythonPath;
    this.distro = distro;
    this.modelDir = modelDir;
    this.referenceWav = referenceWav;
    this.device = device;
    this.launch = launch;
    this.timeoutMs = timeoutMs;
    if (instanceId !== undefined && instanceId !== null && instanceId !== "") {
      if (typeof instanceId !== "string" || !INSTANCE_ID_RE.test(instanceId)) {
        throw new TypeError("Invalid CosyVoice3 instanceId");
      }
    }
    this.configuredInstanceId = instanceId;
    this.runSync = runSync;
    this.shutdownTimeoutMs = shutdownTimeoutMs;
    this.killGraceMs = killGraceMs;
  }

  get running() {
    return this.#child !== null;
  }

  get ready() {
    return this.#ready;
  }

  get instanceId() {
    return this.#activeInstanceId;
  }

  get lastTermination() {
    return this.#lastTermination;
  }

  #resolveInstanceId() {
    if (this.configuredInstanceId === null || this.configuredInstanceId === "") return null;
    if (typeof this.configuredInstanceId === "string") return this.configuredInstanceId;
    return randomUUID();
  }

  #start() {
    if (this.#child) return this.#child;
    const instanceId = this.#resolveInstanceId();
    const args = ["-d", this.distro, "--", this.pythonPath, "-B", toWslPath(COSYVOICE3_WORKER),
      "--model-dir", toWslPath(this.modelDir), "--device", this.device];
    if (this.referenceWav && existsSync(this.referenceWav)) {
      args.push("--reference", toWslPath(this.referenceWav));
    }
    if (instanceId !== null) {
      args.push("--instance", instanceId);
    }
    const child = this.launch("wsl.exe", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child = child;
    this.#stderr = "";
    this.#ready = null;
    this.#readyWaiters = [];
    this.#startupError = null;
    this.#activeInstanceId = instanceId;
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
      this.#activeInstanceId = null;
      lines.close();
      this.#fail(new TtsError("TTS_WORKER_LAUNCH", error.message));
    });
    child.once("exit", (code) => {
      if (this.#child !== child) return;
      this.#child = null;
      this.#activeInstanceId = null;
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
   * A worker that never becomes ready is reaped here, scoped to its own pid or its
   * unique `--instance` marker, so a failed handshake cannot leak a CUDA process.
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
    const instanceId = this.#activeInstanceId ?? null;
    this.#child = null;
    this.#ready = null;
    this.#startupError = null;
    this.#activeInstanceId = null;
    this.#fail(new TtsError("TTS_WORKER_STOPPED", "The CosyVoice3 worker was stopped"));
    if (!child) return this.#lastTermination;
    try {
      child.stdin.end();
    } catch {
      // The pipe may already be gone; the Linux-side kill below still applies.
    }
    const termination = killWorkerInWsl(this.distro, { pid, instanceId, runSync: this.runSync });
    this.#lastTermination = termination;
    if (termination.method !== "fail_closed") {
      const timer = setTimeout(() => child.kill(), this.killGraceMs);
      timer.unref?.();
      child.once("exit", () => clearTimeout(timer));
    }
    return termination;
  }

  async close() {
    const child = this.#child;
    if (!child) return this.#lastTermination;
    if (child.exitCode !== null) {
      this.#child = null;
      this.#activeInstanceId = null;
      return this.#lastTermination;
    }
    const pid = this.#ready?.pid ?? null;
    const instanceId = this.#activeInstanceId ?? null;
    let forcedTermination = null;
    let timer = null;
    const exited = new Promise((resolveExit) => {
      child.once("close", () => resolveExit("exited"));
      timer = setTimeout(() => {
        forcedTermination = killWorkerInWsl(this.distro, {
          pid,
          instanceId,
          runSync: this.runSync,
        });
        if (forcedTermination.method === "fail_closed") {
          resolveExit("fail_closed");
          return;
        }
        child.kill();
      }, this.shutdownTimeoutMs);
      timer.unref?.();
    });
    try {
      child.stdin.write('{"op":"shutdown"}\n', () => {});
    } catch {
      // Fall through to the shutdown timer.
    }
    await exited;
    clearTimeout(timer);
    this.#child = null;
    this.#ready = null;
    this.#activeInstanceId = null;
    this.#lastTermination = forcedTermination ?? {
      ok: true,
      killed: false,
      method: "shutdown",
      pid,
      instanceId,
    };
    this.#fail(new TtsError("TTS_WORKER_STOPPED", "The CosyVoice3 worker was closed"));
    return this.#lastTermination;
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
  runSync = spawnSync,
  instanceId,
  shutdownTimeoutMs = SHUTDOWN_TIMEOUT_MS,
  killGraceMs = KILL_GRACE_MS,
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
    pythonPath,
    distro,
    modelDir: modelRoot,
    referenceWav,
    device,
    launch,
    runSync,
    instanceId,
    shutdownTimeoutMs,
    killGraceMs,
    timeoutMs,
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
    let termination = null;
    let settled = recovered;
    let waitedMs = 0;
    if (wasRunning && recovered !== true) {
      // Unconfirmed release: terminate the process so CUDA and ONNX Runtime return
      // every byte, then wait until nvidia-smi can actually see it.
      terminated = true;
      termination = await worker.close();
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
      termination,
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
    get instanceId() {
      return worker.instanceId;
    },
    get lastTermination() {
      return worker.lastTermination;
    },
    get baselineVramMb() {
      return baselineVramMb;
    },
    async close() {
      if (closed) return worker.lastTermination;
      closed = true;
      return worker.close();
    },
  };
}
