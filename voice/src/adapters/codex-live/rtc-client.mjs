// allow: SIZE_OK - one IPC protocol state machine (frame codec, request correlation, oai-events
// normalization, open-stage timing, and the turn-silence fallback) that later call units consume
// as a single contract.
// Node-side client for the aiortc WebRTC sidecar (plan Todo 3). It speaks length-framed
// messages to rtc-peer.py over stdio, exposes one typed command surface, and normalizes the
// Realtime V3 "oai-events" DataChannel stream. It never owns a Discord token or auth file.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FRAME_BYTES, PCM, canonicalFrame, rms } from "../../core/pcm.mjs";

export const KIND_CONTROL = 1;
export const KIND_AUDIO_IN = 2;
export const KIND_AUDIO_OUT = 3;
export const MAX_FRAME_BYTES = 1 << 20;
export const DEFAULT_TURN_SILENCE_MS = 3_000;
export const DEFAULT_OPEN_TIMEOUT_MS = 45_000;
export const SILENCE_RMS = 0.01;
/** Canonical open sequence, in causal order; stageTimings() reports the observed order. */
export const RTC_STAGES = Object.freeze([
  "sidecar_ready",
  "create_offer_sent",
  "offer_sdp",
  "set_answer_sent",
  "peer_connected",
  "channel_open",
  "first_inbound_frame",
]);
export const FORBIDDEN_EVENTS = Object.freeze(["output_audio.truncate", "response.cancel"]);
export const RTC_ERROR_CODES = Object.freeze([
  "RTC_PEER_CLOSED",
  "RTC_PEER_SPAWN_FAILED",
  "RTC_PROTOCOL_ERROR",
  "RTC_TIMEOUT",
  "RTC_CONNECTION_FAILED",
  "RTC_UNSUPPORTED_EVENT",
  "RTC_BAD_ARGUMENT",
]);
const SECRET_ENV_KEYS = [
  "SUSEMI_VOICE_DISCORD_TOKEN",
  "SUSEMI_VOICE_DISCORD_TOKEN_FILE",
  "DISCORD_TOKEN",
  "BOT_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
];
const VOICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

export class RtcError extends Error {
  constructor(code, message, detail = {}) {
    super(`${code}: ${message}`);
    this.name = "RtcError";
    this.code = code;
    this.detail = detail;
  }
}

/** Mirrors the codex frameless-bidi parser: only client delegations, input_text joined verbatim. */
export function normalizeOaiEvent(raw) {
  const type = raw?.type;
  switch (type) {
    case "delegation.created": {
      const item = raw.item ?? {};
      if (item.type !== "delegation" || item.target !== "client") return null;
      const content = Array.isArray(item.content) ? item.content : [];
      const text = content
        .filter((part) => part?.type === "input_text")
        .map((part) => (typeof part.text === "string" ? part.text : ""))
        .join("");
      return { kind: "delegation.created", delegationItemId: String(item.id ?? ""), text, raw };
    }
    case "input_transcript.added":
    case "output_transcript.added":
      return { kind: type, text: String(raw.item?.text ?? ""), raw };
    case "turn.created":
      return { kind: "turn.created", turnId: raw.turn?.id ?? raw.response?.id ?? null, raw };
    case "turn.done":
      return { kind: "turn.done", synthetic: false, role: raw.turn?.role ?? null, text: raw.turn?.transcript ?? null, raw };
    default:
      return { kind: "oai_event", raw };
  }
}

function defaultPythonPath() {
  return process.platform === "win32"
    ? join(VOICE_ROOT, ".venv-webrtc", "Scripts", "python.exe")
    : join(VOICE_ROOT, ".venv-webrtc", "bin", "python");
}

const COMMAND_STAGES = Object.freeze({ create_offer: "create_offer_sent", set_answer: "set_answer_sent" });

function millisecondsSince(startedAt) {
  return Math.round((performance.now() - startedAt) * 10) / 10;
}

/** Bounded wait used by the close proof; resolves null when the deadline passes. */
function duration(ms) {
  return new Promise((resolveDuration) => {
    const timer = setTimeout(() => resolveDuration(null), ms);
    timer.unref?.();
  });
}

/** Deliver the original failure only after the teardown proof settled; teardown errors never mask it. */
function rejectAfterTeardown(teardown, error, reject) {
  void teardown.then(() => reject(error), () => reject(error));
}

function sanitizedEnvironment(overrides) {
  const env = { ...process.env, ...overrides, PYTHONUNBUFFERED: "1" };
  for (const key of SECRET_ENV_KEYS) delete env[key];
  return env;
}

export function spawnRtcPeer({ python, script, env, cwd, turnSilenceMs } = {}) {
  const executable = python ?? process.env.TALK_WEBRTC_PYTHON ?? defaultPythonPath();
  if (!existsSync(executable)) {
    throw new RtcError("RTC_PEER_SPAWN_FAILED", `webrtc python not found at ${executable}`);
  }
  const peerScript = script ?? join(dirname(fileURLToPath(import.meta.url)), "rtc-peer.py");
  const child = spawn(executable, ["-u", peerScript], {
    cwd,
    env: sanitizedEnvironment(env),
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return new RtcPeerClient(child, { turnSilenceMs });
}

export class RtcPeerClient extends EventEmitter {
  #child;
  #buffer = Buffer.alloc(0);
  #pending = new Map();
  #nextId = 0;
  #waiters = new Set();
  #state = "new";
  #channel = "closed";
  #closed = false;
  #observedExit = null;
  #spawnFailure = null;
  #closeAck = false;
  #childError = null;
  #readyInfo = null;
  #generation = 1;
  #stderr = "";
  #turnSilenceMs;
  #silenceTimer = null;
  #turnId = null;
  #startedAt = performance.now();
  #stages = [];
  #stageNames = new Set();
  #lastStage = null;
  #closePromise = null;
  #resolveReady;
  #rejectReady;
  #resolveExited;

  constructor(child, { turnSilenceMs = DEFAULT_TURN_SILENCE_MS } = {}) {
    super();
    this.#child = child;
    this.#turnSilenceMs = turnSilenceMs;
    this.ready = new Promise((resolveReady, rejectReady) => {
      this.#resolveReady = resolveReady;
      this.#rejectReady = rejectReady;
    });
    this.ready.catch(() => {});
    this.exited = new Promise((resolveExited) => { this.#resolveExited = resolveExited; });
    child.stdout.on("data", (chunk) => this.#onData(chunk));
    child.stderr.on("data", (chunk) => { this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-8_192); });
    child.stdin.on("error", () => {}); // EPIPE is reported through the exit path below
    child.on("error", (error) => this.#onChildError(error));
    child.on("exit", (code, signal) => this.#onProcessEnd(code, signal));
    child.on("close", (code, signal) => this.#onProcessEnd(code, signal));
  }

  get pid() { return this.#child.pid; }
  get state() { return this.#state; }
  get channelState() { return this.#channel; }
  get generation() { return this.#generation; }
  get info() { return this.#readyInfo; }
  get stderr() { return this.#stderr; }
  get closed() { return this.#closed; }
  get lastStage() { return this.#lastStage; }

  /** Monotonic open-stage snapshot: what the caller logs when a live start stalls. */
  stageTimings() {
    return Object.freeze({
      clock: "monotonic",
      elapsedMs: millisecondsSince(this.#startedAt),
      lastStage: this.#lastStage,
      stages: Object.freeze(this.#stages.map((entry) => Object.freeze({ ...entry }))),
    });
  }

  async createOffer({ timeoutMs = 15_000 } = {}) {
    let result;
    try {
      result = await this.#request("create_offer", {}, timeoutMs);
    } catch (error) {
      throw await this.#failWithTeardown(error, "create_offer_timeout");
    }
    this.#record("offer_sdp");
    return { type: result.type, sdp: result.sdp };
  }

  async setAnswer(answer, { timeoutMs = 15_000 } = {}) {
    if (!answer || typeof answer.sdp !== "string") throw new RtcError("RTC_BAD_ARGUMENT", "setAnswer needs { sdp }");
    try {
      return await this.#request("set_answer", { sdp: answer.sdp, type: answer.type ?? "answer" }, timeoutMs);
    } catch (error) {
      throw await this.#failWithTeardown(error, "set_answer_timeout");
    }
  }

  sendAudio(pcm, { gen } = {}) {
    if (this.#closed) throw new RtcError("RTC_PEER_CLOSED", "sidecar is closed");
    const buffer = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm ?? []);
    if (buffer.length === 0 || buffer.length % 4 !== 0) {
      throw new RtcError("RTC_BAD_ARGUMENT", "audio must be non-empty 48k stereo s16le bytes");
    }
    const generation = gen ?? this.#generation;
    if (!Number.isInteger(generation) || generation < 1) throw new RtcError("RTC_BAD_ARGUMENT", "gen must be >= 1");
    const body = Buffer.allocUnsafe(4 + buffer.length);
    body.writeUInt32BE(generation, 0);
    buffer.copy(body, 4);
    this.#write(KIND_AUDIO_IN, body);
  }

  async flushOutbound({ gen, timeoutMs = 5_000 } = {}) {
    const next = gen ?? this.#generation + 1;
    if (!Number.isInteger(next) || next < 1) throw new RtcError("RTC_BAD_ARGUMENT", "gen must be >= 1");
    this.#generation = Math.max(this.#generation, next);
    const result = await this.#request("flush_outbound", { gen: next }, timeoutMs);
    this.#generation = Math.max(this.#generation, result.gen);
    return { gen: this.#generation };
  }

  async sendEvent(event, { timeoutMs = 5_000 } = {}) {
    if (!event || typeof event.type !== "string") throw new RtcError("RTC_BAD_ARGUMENT", "event needs a string type");
    if (FORBIDDEN_EVENTS.includes(event.type)) {
      throw new RtcError("RTC_UNSUPPORTED_EVENT", `${event.type} is not part of Realtime V3`);
    }
    return this.#request("send_event", { event }, timeoutMs);
  }

  stats({ timeoutMs = 5_000 } = {}) {
    return this.#request("stats", {}, timeoutMs);
  }

  waitForConnected({ timeoutMs = DEFAULT_OPEN_TIMEOUT_MS } = {}) {
    if (this.#closed) return Promise.reject(this.#closedError());
    if (this.#state === "connected" && this.#channel === "open") {
      return Promise.resolve({ state: this.#state, channel: this.#channel });
    }
    return new Promise((resolveConnected, rejectConnected) => {
      const waiter = { resolve: resolveConnected, reject: rejectConnected, timer: null };
      waiter.timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        const error = this.#stageTimeout("WebRTC connected and oai-events open", timeoutMs);
        rejectAfterTeardown(this.#failWithTeardown(error, "wait_for_connected_timeout"), error, rejectConnected);
      }, timeoutMs);
      this.#waiters.add(waiter);
    });
  }

  /** Await the sidecar ready handshake with a typed, stage-naming timeout. */
  waitForReady({ timeoutMs = DEFAULT_OPEN_TIMEOUT_MS } = {}) {
    if (this.#readyInfo !== null) return Promise.resolve(this.#readyInfo);
    if (this.#closed) return Promise.reject(this.#closedError());
    return new Promise((resolveReady, rejectReady) => {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        const error = this.#stageTimeout("the sidecar ready handshake", timeoutMs);
        rejectAfterTeardown(this.#failWithTeardown(error, "ready_timeout"), error, rejectReady);
      }, timeoutMs);
      timer.unref?.();
      this.ready.then(
        (info) => { if (timedOut) return; clearTimeout(timer); resolveReady(info); },
        (error) => { if (timedOut) return; clearTimeout(timer); rejectReady(error); },
      );
    });
  }

  async close({ timeoutMs = 5_000 } = {}) {
    if (this.#closePromise === null) this.#closePromise = this.#performClose(timeoutMs);
    return this.#closePromise;
  }

  async #performClose(timeoutMs) {
    const alreadyClosed = this.#closed;
    if (!alreadyClosed) {
      try {
        await this.#request("close", {}, 2_000);
        this.#closeAck = true; // the close RPC response arrived; the exit proof is separate
      } catch {
        // the ack may be lost while the peer is tearing down; the exit proof below decides
      }
    }
    if (!this.#closed) {
      const info = await Promise.race([this.exited, duration(timeoutMs)]);
      if (!info) {
        this.#child.kill("SIGKILL");
        await Promise.race([this.exited, duration(1_000)]);
      }
    }
    return this.#closeResult(alreadyClosed);
  }

  /** Teardown facts: an ack, an observed exit, and a spawn failure are never inferred from each other. */
  #closeResult(alreadyClosed) {
    const spawnFailure = this.#spawnFailure;
    let code = "RTC_PEER_CLOSE_UNCONFIRMED";
    if (spawnFailure !== null) code = "RTC_PEER_SPAWN_FAILED";
    else if (this.#observedExit !== null) code = "RTC_PEER_CLOSED";
    return Object.freeze({
      code,
      closed: this.#closed === true,
      alreadyClosed: alreadyClosed === true,
      acknowledged: this.#closeAck,
      closeAck: this.#closeAck,
      observedExit: this.#observedExit !== null,
      exitCode: this.#observedExit?.exitCode ?? null,
      signal: this.#observedExit?.signal ?? null,
      spawnFailure,
      childError: this.#childError,
    });
  }

  forceKill() {
    if (!this.#closed) this.#child.kill("SIGKILL");
    return this.exited;
  }

  #request(command, params, timeoutMs) {
    if (this.#closed) return Promise.reject(this.#closedError());
    const id = ++this.#nextId;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        rejectRequest(new RtcError("RTC_TIMEOUT", `${command} timed out after ${timeoutMs} ms; last completed stage: ${this.#lastStage ?? "none"}`, {
          command,
          timeoutMs,
          lastStage: this.#lastStage,
          stages: this.stageTimings(),
          state: this.#state,
          channel: this.#channel,
          pid: this.#child.pid,
          stderrTail: this.#stderr.slice(-1_500),
        }));
      }, timeoutMs);
      this.#pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer, command });
      this.#write(KIND_CONTROL, Buffer.from(JSON.stringify({ id, command, params }), "utf8"));
      const stage = COMMAND_STAGES[command];
      if (stage) this.#record(stage);
    });
  }

  #write(kind, body) {
    const header = Buffer.allocUnsafe(5);
    header.writeUInt32BE(body.length + 1, 0);
    header.writeUInt8(kind, 4);
    this.#child.stdin.write(Buffer.concat([header, body]));
  }

  #onData(chunk) {
    this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readUInt32BE(0);
      if (length < 2 || length > MAX_FRAME_BYTES) {
        this.#protocolError(`invalid frame length ${length}`);
        return;
      }
      if (this.#buffer.length < 4 + length) return;
      const kind = this.#buffer[4];
      const body = this.#buffer.subarray(5, 4 + length);
      this.#buffer = this.#buffer.subarray(4 + length);
      this.#onFrame(kind, body);
    }
  }

  #onFrame(kind, body) {
    if (kind === KIND_CONTROL) {
      let message;
      try {
        message = JSON.parse(body.toString("utf8"));
      } catch {
        this.#protocolError("control frame is not JSON");
        return;
      }
      this.#onControl(message);
      return;
    }
    if (kind === KIND_AUDIO_OUT) {
      if (body.length !== 8 + FRAME_BYTES) {
        this.#protocolError(`audio frame is ${body.length} bytes, expected ${8 + FRAME_BYTES}`);
        return;
      }
      let frame;
      try {
        frame = canonicalFrame({
          pcm: body.subarray(8),
          sampleRate: PCM.sampleRate,
          channels: PCM.channels,
          encoding: "s16le",
          sequence: body.readUInt32BE(0),
          timestamp: body.readUInt32BE(4),
        });
      } catch (error) {
        this.#protocolError(error.message);
        return;
      }
      this.#record("first_inbound_frame");
      if (rms(frame) > SILENCE_RMS) this.#resetSilence();
      this.emit("frame", frame);
      return;
    }
    this.#protocolError(`unknown frame kind ${kind}`);
  }

  #onControl(message) {
    switch (message?.type) {
      case "ready":
        this.#readyInfo = message;
        this.#record("sidecar_ready");
        this.#resolveReady(message);
        this.emit("ready", message);
        break;
      case "result": {
        const entry = this.#pending.get(message.id);
        if (!entry) break;
        this.#pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.ok) entry.resolve(message.result ?? {});
        else entry.reject(new RtcError(message.error?.code ?? "RTC_PROTOCOL_ERROR", message.error?.message ?? "command failed"));
        break;
      }
      case "state":
        this.#state = message.state;
        if (message.state === "connected") this.#record("peer_connected");
        this.emit("state", message.state);
        this.#settleWaiters();
        break;
      case "channel":
        this.#channel = message.state;
        if (message.state === "open") this.#record("channel_open");
        this.emit("channel", { label: message.label ?? "oai-events", state: message.state });
        this.#settleWaiters();
        break;
      case "oai_event":
        this.#onOaiEvent(message.event);
        break;
      case "oai_event_raw":
        this.#resetSilence();
        this.emit("raw-event", message.data);
        break;
      default:
        this.emit("control", message);
    }
  }

  #onOaiEvent(raw) {
    const normalized = normalizeOaiEvent(raw);
    if (!normalized) return;
    this.emit("event", normalized);
    if (normalized.kind === "turn.created") this.#armSilence(normalized);
    else if (normalized.kind === "turn.done") this.#clearSilence();
    else this.#resetSilence();
  }

  #armSilence(normalized) {
    if (!this.#turnSilenceMs) return;
    this.#turnId = normalized.turnId ?? null;
    this.#scheduleSilence(this.#turnSilenceMs);
  }

  #resetSilence() {
    if (!this.#silenceTimer) return;
    this.#scheduleSilence(this.#turnSilenceMs);
  }

  #scheduleSilence(delayMs) {
    this.#clearSilence();
    this.#silenceTimer = setTimeout(() => {
      this.#silenceTimer = null;
      this.emit("event", {
        kind: "turn.done",
        synthetic: true,
        reason: "silence_timeout",
        turnId: this.#turnId,
        role: null,
        text: null,
        raw: null,
      });
    }, delayMs);
    this.#silenceTimer.unref?.();
  }

  #clearSilence() {
    if (this.#silenceTimer) clearTimeout(this.#silenceTimer);
    this.#silenceTimer = null;
  }

  #settleWaiters() {
    if (this.#state === "failed" || this.#state === "closed") {
      const error = new RtcError("RTC_CONNECTION_FAILED", `connection state ${this.#state}; last completed stage: ${this.#lastStage ?? "none"}`, {
        state: this.#state,
        lastStage: this.#lastStage,
        stages: this.stageTimings(),
      });
      for (const waiter of this.#waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
      this.#waiters.clear();
      if (this.#state === "failed") void this.#confirmTeardown(`connection_${this.#state}`).catch(() => {});
      return;
    }
    if (this.#state !== "connected" || this.#channel !== "open") return;
    for (const waiter of this.#waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ state: this.#state, channel: this.#channel });
    }
    this.#waiters.clear();
  }

  #record(stage) {
    if (this.#stageNames.has(stage)) return;
    this.#stageNames.add(stage);
    const atMs = millisecondsSince(this.#startedAt);
    const sincePreviousMs = Math.round((atMs - (this.#stages.at(-1)?.atMs ?? 0)) * 10) / 10;
    this.#stages.push(Object.freeze({ stage, atMs, sincePreviousMs }));
    this.#lastStage = stage;
  }

  #stageTimeout(what, timeoutMs) {
    return new RtcError("RTC_TIMEOUT", `timed out after ${timeoutMs} ms waiting for ${what}; last completed stage: ${this.#lastStage ?? "none"}`, {
      timeoutMs,
      lastStage: this.#lastStage,
      stages: this.stageTimings(),
      state: this.#state,
      channel: this.#channel,
      pid: this.#child.pid,
    });
  }

  async #failWithTeardown(error, reason) {
    if (!(error instanceof RtcError) || error.code !== "RTC_TIMEOUT") return error;
    const confirmation = await this.#confirmTeardown(reason);
    error.detail = Object.freeze({ ...error.detail, teardown: confirmation });
    return error;
  }

  /** Close the sidecar and prove the exit; never leave a python child behind. */
  async #confirmTeardown(reason) {
    const pid = this.#child.pid ?? null;
    let teardownError = null;
    try {
      await this.close();
    } catch (error) {
      teardownError = error instanceof Error ? error.message : String(error);
    }
    const confirmation = Object.freeze({
      reason,
      pid,
      observedExit: this.#observedExit !== null,
      exitCode: this.#observedExit?.exitCode ?? null,
      signal: this.#observedExit?.signal ?? null,
      spawnFailure: this.#spawnFailure,
      closeAck: this.#closeAck,
      acknowledged: this.#closeAck,
      childError: this.#childError,
      closed: this.#closed === true,
      lastStage: this.#lastStage,
      elapsedMs: millisecondsSince(this.#startedAt),
      ...(teardownError === null ? {} : { teardownError }),
    });
    this.emit("teardown", confirmation);
    process.stderr.write(`[rtc-client] teardown ${JSON.stringify(confirmation)}\n`);
    return confirmation;
  }

  #protocolError(message) {
    const error = new RtcError("RTC_PROTOCOL_ERROR", message);
    if (this.listenerCount("error") > 0) this.emit("error", error);
  }

  #closedError() {
    return this.#spawnFailure !== null
      ? new RtcError("RTC_PEER_SPAWN_FAILED", this.#spawnFailure.message)
      : new RtcError("RTC_PEER_CLOSED", "sidecar is closed");
  }

  /** A child error is a spawn failure only when no process ever existed; otherwise it is not an exit. */
  #onChildError(cause) {
    if (this.#observedExit !== null) return;
    if (typeof this.#child.pid !== "number") {
      this.#failSpawn(cause);
      return;
    }
    this.#childError = Object.freeze({ code: cause?.code ?? null, message: cause?.message ?? String(cause) });
  }

  #failSpawn(cause) {
    if (this.#spawnFailure !== null || this.#observedExit !== null) return;
    this.#spawnFailure = Object.freeze({ code: cause?.code ?? null, message: cause?.message ?? String(cause) });
    this.#closed = true;
    const error = new RtcError("RTC_PEER_SPAWN_FAILED", this.#spawnFailure.message);
    this.#rejectReady(error);
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new RtcError("RTC_PEER_SPAWN_FAILED", `${entry.command} rejected: sidecar failed to spawn`));
    }
    this.#pending.clear();
    for (const waiter of this.#waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new RtcError("RTC_PEER_SPAWN_FAILED", "sidecar failed to spawn"));
    }
    this.#waiters.clear();
    this.#clearSilence();
    const info = this.#terminalInfo();
    this.#resolveExited(info);
    this.emit("closed", info);
  }

  #onProcessEnd(code, signal) {
    if (this.#spawnFailure !== null || this.#observedExit !== null) return;
    this.#observedExit = Object.freeze({ exitCode: code ?? null, signal: signal ?? null });
    this.#closed = true;
    const error = new RtcError("RTC_PEER_CLOSED", `sidecar exited (code ${code}, signal ${signal})`);
    this.#rejectReady(error);
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new RtcError("RTC_PEER_CLOSED", `${entry.command} rejected: sidecar exited`));
    }
    this.#pending.clear();
    for (const waiter of this.#waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new RtcError("RTC_PEER_CLOSED", "sidecar exited"));
    }
    this.#waiters.clear();
    this.#clearSilence();
    const info = this.#terminalInfo();
    this.#resolveExited(info);
    this.emit("closed", info);
  }

  #terminalInfo() {
    const spawnFailure = this.#spawnFailure;
    return Object.freeze({
      code: spawnFailure !== null ? "RTC_PEER_SPAWN_FAILED" : "RTC_PEER_CLOSED",
      observedExit: this.#observedExit !== null,
      exitCode: this.#observedExit?.exitCode ?? null,
      signal: this.#observedExit?.signal ?? null,
      spawnFailure,
      closeAck: this.#closeAck,
    });
  }
}
