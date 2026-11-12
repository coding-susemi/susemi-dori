import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const APPROVED_MODELS = Object.freeze({
  asr: { model: "Qwen/Qwen3-ASR-0.6B", revision: "5eb144179a02acc5e5ba31e748d22b0cf3e303b0",
    package: "qwen-asr", version: "0.0.6", license: "Apache-2.0",
    python: "/opt/voice-envs/asr-chat/bin/python" },
  chat: { model: "Qwen/Qwen3-0.6B", revision: "c1899de289a04d12100db370d81485cdf75e47ca",
    package: "transformers", version: "4.57.6", license: "Apache-2.0",
    python: "/opt/voice-envs/asr-chat/bin/python" },
  tts: { model: "coqui/XTTS-v2", revision: "6c2b0d75eae4b7047358e3b6bd9325f857d43f77",
    package: "coqui-tts", version: "0.28.0",
    license: "Coqui Public Model License 1.0.0", python: "/opt/voice-envs/tts/xtts-eval/bin/python",
    // Retained compatibility name: this directory supplies config, vocab and speakers only.
    weights: "/opt/voice-cache/xtts",
    checkpoint: "/opt/voice-cache/xtts-publisher-6c2b0d75eae4/model.pth",
    checkpointBytes: 1867929118,
    checkpointSha256: "c7ea20001c6a0a841c77e252d8409f6a74fb423e79b3206a0771ba5989776187",
    sampleRate: 24_000, speaker: "Ana Florence", language: "ko" },
});

function wslPath(path) {
  const value = resolve(path).replaceAll("\\", "/");
  if (!/^[A-Za-z]:\//.test(value)) throw new TypeError("A local Windows worktree path is required");
  return "/mnt/" + value[0].toLowerCase() + value.slice(2);
}

// Lazy, local stdio only. Each lane is persistent until explicit cancellation.
// Cancellation exits its own Python process, dropping resident model/turn state.
class Worker {
  #child = null; #pending = new Map(); #id = 0;
  #owned = new Set(); #exitErrors = [];
  constructor(mode, root, launch) { this.mode = mode; this.root = root; this.launch = launch; }
  #start() {
    if (this.#child) return this.#child;
    const pin = APPROVED_MODELS[this.mode];
    const worker = wslPath(fileURLToPath(new URL("./worker.py", import.meta.url)));
    const child = this.launch("wsl.exe", ["-d", "SusemiVoice-W1", "--", pin.python,
      "-B", worker, this.mode, wslPath(this.root)], { stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true });
    this.#child = child;
    const lines = createInterface({ input: child.stdout });
    // Routing may forget an exited/failed child before its stdio is released.
    const closed = new Promise((resolveClose) => {
      child.once("close", (code, signal) => {
        lines.close();
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        if (code !== 0) this.#exitErrors.push(new Error(
          `Local ${this.mode} worker exited ${code ?? signal}`));
        resolveClose();
      });
    });
    this.#owned.add(closed);
    closed.then(() => this.#owned.delete(closed));
    let diagnostic = "";
    child.stderr.on("data", (data) => { diagnostic = (diagnostic + data).slice(-4096); });
    child.stdin.on("error", (error) => {
      if (this.#child === child) { this.#child = null; this.#fail(error); }
    });
    lines.on("line", (line) => {
      if (this.#child !== child) return;
      let event;
      try { event = JSON.parse(line); }
      catch { this.#fail(new Error("Malformed local worker protocol")); return; }
      const pending = this.#pending.get(event.id);
      if (!pending) return;
      pending.chain = pending.chain.then(async () => {
        if (!this.#pending.has(event.id)) return;
        if (event.type === "error") throw new Error(event.reason);
        if (event.type === "token") await pending.onToken?.(event);
        else if (event.type === "transcript") pending.onTranscript?.(event);
        else if (event.type === "pcm") await pending.onChunk?.({ ...event,
          pcm: Buffer.from(event.pcm, "base64") });
        else if (event.type === "done") {
          this.#pending.delete(event.id);
          pending.resolve(event.result);
        }
      }).catch((error) => {
        this.#pending.delete(event.id);
        pending.reject(error);
      });
    });
    child.on("error", (error) => {
      if (this.#child === child) { this.#child = null; this.#fail(error); }
    });
    child.on("exit", (code) => {
      if (this.#child !== child) return;
      this.#child = null;
      this.#fail(new Error(`Local ${this.mode} worker exited ${code}: ${diagnostic}`));
    });
    return child;
  }
  #fail(error) {
    for (const pending of this.#pending.values()) pending.reject(error);
    this.#pending.clear();
  }
  call(op, data, callbacks = {}) {
    const child = this.#start();
    const id = ++this.#id;
    return new Promise((resolveCall, reject) => {
      this.#pending.set(id, { resolve: resolveCall, reject, chain: Promise.resolve(), ...callbacks });
      child.stdin.write(JSON.stringify({ id, op, ...data }) + "\n", (error) => {
        if (error) { this.#pending.delete(id); reject(error); }
      });
    });
  }
  cancel() {
    const child = this.#child;
    this.#child = null; // Old process lines can never resolve a new request.
    for (const pending of this.#pending.values()) pending.resolve({ cancelled: true });
    this.#pending.clear();
    if (child) {
      child.stdin.end('{"op":"cancel"}\n');
    }
  }
  async close() {
    this.cancel();
    await Promise.all([...this.#owned]);
    if (this.#exitErrors.length) throw new AggregateError(this.#exitErrors, "Local worker shutdown failed");
  }
}

/** @typedef {import("node:events").EventEmitter & {
 * stdin: import("node:stream").Writable, stdout: import("node:stream").Readable,
 * stderr: import("node:stream").Readable }} WorkerChild
 * @param {{modelRoot: string, launch?: (command: string, args: string[],
 * options: import("node:child_process").SpawnOptions) => WorkerChild}} options */
export function createApprovedRuntime({ modelRoot, launch = spawn }) {
  const asr = new Worker("asr", modelRoot, launch);
  const chat = new Worker("chat", modelRoot, launch);
  const tts = new Worker("tts", modelRoot, launch);
  return {
    models: APPROVED_MODELS,
    stt: {
      open({ generation, signal, onTranscript }) {
        let start = true;
        return {
          async write(frame) {
            if (signal.aborted) return;
            const fresh = start; start = false;
            return asr.call("frame", { start: fresh, generation, sequence: frame.sequence,
              timestamp: frame.timestamp, pcm: frame.pcm.toString("base64") }, { onTranscript });
          },
          async finish() {
            if (signal.aborted) return null;
            return asr.call("final", { generation }, { onTranscript });
          },
          cancel() { asr.cancel(); },
        };
      },
      close() { return asr.close(); },
    },
    chat: {
      generate({ signal, text, generation, policy, onToken }) {
        if (signal.aborted) return Promise.resolve();
        return chat.call("generate", { text, generation, policy }, { onToken });
      },
      cancel() { chat.cancel(); }, close() { return chat.close(); },
    },
    tts: {
      synthesize({ signal, text, generation, onChunk }) {
        if (signal.aborted) return Promise.resolve();
        return tts.call("synth", { text, generation }, { onChunk });
      },
      cancel() { tts.cancel(); }, close() { return tts.close(); },
    },
  };
}
