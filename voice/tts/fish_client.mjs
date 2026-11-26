import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { TtsError } from "./reference.mjs";

export const FISH_PYTHON = "/opt/voice-envs/fish-speech/bin/python";
export const WSL_DISTRO = "SusemiVoice-W1";
export const FISH_WORKER = fileURLToPath(new URL("./fish_worker.py", import.meta.url));

export function toWslPath(path) {
  const value = resolve(path).replaceAll("\\", "/");
  const match = /^([A-Za-z]):\/(.*)$/u.exec(value);
  if (!match) throw new TtsError("INVALID_PATH", `A local Windows path is required: ${path}`);
  return `/mnt/${match[1].toLowerCase()}/${match[2]}`;
}

/** Persistent stdio client for fish_worker.py inside the approved WSL distro. */
export class FishWorker {
  #child = null;
  #pending = new Map();
  #id = 0;
  #stderr = "";
  #ready = null;
  #readyWaiters = [];
  #startupError = null;

  constructor({ pythonPath = FISH_PYTHON, distro = WSL_DISTRO, modelDir, referenceWav,
    device = "cuda", spawnFn = spawn, timeoutMs = 300_000 } = {}) {
    if (typeof modelDir !== "string" || !modelDir) throw new TypeError("A Fish-Speech model dir is required");
    this.pythonPath = pythonPath;
    this.distro = distro;
    this.modelDir = modelDir;
    this.referenceWav = referenceWav;
    this.device = device;
    this.spawnFn = spawnFn;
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
    const args = ["-d", this.distro, "--", this.pythonPath, "-B", toWslPath(FISH_WORKER),
      "--model-dir", toWslPath(this.modelDir), "--device", this.device];
    if (this.referenceWav && existsSync(this.referenceWav)) {
      args.push("--reference", toWslPath(this.referenceWav));
    }
    const child = this.spawnFn("wsl.exe", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child = child;
    this.#stderr = "";
    this.#ready = null;
    this.#readyWaiters = [];
    this.#startupError = null;
    child.stderr.on("data", (data) => {
      this.#stderr = (this.#stderr + data).slice(-8192);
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
        `Fish-Speech worker exited ${code}: ${this.#stderr.trim().slice(-2000)}`));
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
   * the worker blocked on pipe_read while the caller waited forever.
   */
  #awaitReady(timeoutMs) {
    if (this.#ready) return Promise.resolve(this.#ready);
    if (this.#startupError) return Promise.reject(this.#startupError);
    return new Promise((resolve, reject) => {
      let timer = null;
      const waiter = {
        resolve: (event) => {
          if (timer) clearTimeout(timer);
          resolve(event);
        },
        reject: (error) => {
          if (timer) clearTimeout(timer);
          reject(error);
        },
      };
      this.#readyWaiters.push(waiter);
      timer = setTimeout(() => {
        const index = this.#readyWaiters.indexOf(waiter);
        if (index >= 0) this.#readyWaiters.splice(index, 1);
        // A worker that never announced readiness is not reusable; reap it so a failed
        // handshake cannot leak a half-started model process.
        this.stop();
        reject(new TtsError("TTS_READY_TIMEOUT", `worker ready exceeded ${timeoutMs} ms`));
      }, timeoutMs);
      timer.unref?.();
    });
  }

  async call(op, payload = {}, timeoutMs = this.timeoutMs) {
    const child = this.#start();
    await this.#awaitReady(Math.min(timeoutMs, 120_000));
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
    this.#child = null;
    this.#ready = null;
    this.#startupError = null;
    this.#fail(new TtsError("TTS_WORKER_STOPPED", "The Fish-Speech worker was stopped"));
    child?.kill();
  }
}
