// allow: SIZE_OK - one indivisible app-server protocol broker: process isolation, JSON-RPC
// correlation, the five-condition open gate, and the backing-turn execution guard share one
// lifecycle and one notification stream; splitting them would duplicate ownership of writes,
// timers, and the process-exit fan-out across modules.
//
// Codex Realtime V3 broker (plan Todo 2). Spawns `codex app-server` as a restricted child,
// speaks LF-delimited JSON over stdio (no `jsonrpc` field), negotiates a thread-scoped WebRTC
// realtime session, and enforces that the backing Codex thread can never execute tools:
// every server request is declined, every backing turn is interrupted exactly once, and the
// caller's delegated body may only be released after an observed interrupted settlement.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { MIN_CODEX_VERSION, parseCodexVersion, resolveCodexBinary } from "./preflight.mjs";
import { LiveError, classifyRealtimeDiagnostic, toLiveError } from "./errors.mjs";

const LIVE_CLIENT_INFO = Object.freeze({ name: "susemi-voice-discord", version: "1.0.0" });

const LIVE_FEATURES_DISABLED = Object.freeze([
  "apps",
  "plugins",
  "shell_tool",
  "unified_exec",
  "browser_use",
  "computer_use",
  "image_generation",
  "multi_agent",
  "view_image",
  "hooks",
]);

const LIVE_ENV_KEYS_STRIPPED = Object.freeze([
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "SUSEMI_VOICE_DISCORD_TOKEN",
]);

const DEFAULT_TIMEOUTS = Object.freeze({
  rpcMs: 25_000,
  sdpMs: 45_000,
  settlementMs: 2_000,
  interruptMs: 8_000,
  stopMs: 2_000,
  shutdownMs: 2_000,
});

const GATE_CONDITIONS = Object.freeze(["start-ack", "started", "sdp", "peer", "data-channel"]);
const ALLOWED_TURN_DETECTION_FIELDS = new Set(["turnDetection", "turn_detection"]);
const ALLOWED_NOISE_REDUCTION_FIELDS = new Set(["noiseReduction", "noise_reduction"]);
const SPEED_MIN = 0.25;
const SPEED_MAX = 1.5;

function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function applyOptionalAudioParams(params, schemaCapabilities, audioPreferences) {
  const optionalAudio = schemaCapabilities?.optionalAudio;
  if (!isPlainRecord(optionalAudio) || !isPlainRecord(audioPreferences)) return;
  const { turnDetectionField, semanticVadSupported, noiseReductionField, farFieldSupported, speedField } = optionalAudio;
  if (ALLOWED_TURN_DETECTION_FIELDS.has(turnDetectionField) && semanticVadSupported === true) {
    const requested = audioPreferences.turnDetection ?? audioPreferences.turn_detection;
    if (isPlainRecord(requested) && requested.type === "semantic_vad") {
      params[turnDetectionField] = { ...requested };
    }
  }
  if (ALLOWED_NOISE_REDUCTION_FIELDS.has(noiseReductionField) && farFieldSupported === true) {
    const requested = audioPreferences.noiseReduction ?? audioPreferences.noise_reduction;
    if (requested === "far_field") params[noiseReductionField] = "far_field";
    else if (isPlainRecord(requested) && requested.type === "far_field") params[noiseReductionField] = { ...requested };
  }
  if (speedField === "speed") {
    const requested = audioPreferences.speed;
    if (typeof requested === "number" && Number.isFinite(requested) && requested >= SPEED_MIN && requested <= SPEED_MAX) {
      params.speed = requested;
    }
  }
}
const GATE_CONDITION_STAGE = Object.freeze({
  "start-ack": "start-ack",
  started: "started",
  sdp: "sdp-answer",
  peer: "peer",
  "data-channel": "data-channel",
});
const REALTIME_VERSION = "v3";

function defaultMonotonicNowMs() {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function defaultWallNowMs() {
  return Date.now();
}
const EXECUTION_ITEM_TYPES = Object.freeze([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "subAgentActivity",
  "webSearch",
  "imageView",
  "imageGeneration",
]);
const EXECUTION_REQUEST_METHODS = Object.freeze([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/tool/call",
  "item/tool/requestUserInput",
  "item/permissions/requestApproval",
  "mcpServer/elicitation/request",
  "applyPatchApproval",
  "execCommandApproval",
]);
const SERVER_REQUEST_DECLINES = Object.freeze({
  "item/commandExecution/requestApproval": { decision: "decline" },
  "item/fileChange/requestApproval": { decision: "decline" },
  "execCommandApproval": { decision: "denied" },
  "applyPatchApproval": { decision: "denied" },
  "mcpServer/elicitation/request": { action: "decline" },
});

/** Exact argv appended after the resolved Codex runner. */
function buildAppServerArgs() {
  return [
    "app-server",
    "--listen",
    "stdio://",
    "--enable",
    "realtime_conversation",
    ...LIVE_FEATURES_DISABLED.flatMap((feature) => ["--disable", feature]),
    "-c",
    "model_provider=openai",
    "-c",
    'web_search="disabled"',
    "-c",
    "suppress_unstable_features_warning=true",
  ];
}

function meetsMinimumVersion(found, minimum) {
  for (let index = 0; index < minimum.length; index += 1) {
    const value = found[index] ?? 0;
    if (value !== minimum[index]) return value > minimum[index];
  }
  return true;
}

function samePath(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const normalize = (path) => resolve(path).replace(/\\/g, "/").replace(/^\/\?\/?/, "").toLowerCase();
  return normalize(left) === normalize(right);
}

function createMasker(env) {
  const secrets = new Set();
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string" && value.length >= 6 && /TOKEN|SECRET|PASSWORD|API_KEY|AUTH/i.test(key)) {
      secrets.add(value);
    }
  }
  return (value) => {
    let text = String(value);
    for (const secret of secrets) text = text.split(secret).join("[redacted]");
    text = text.replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]");
    text = text.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
    return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  };
}

function buildChildEnv(env) {
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) {
    if (LIVE_ENV_KEYS_STRIPPED.some((name) => name.toUpperCase() === key.toUpperCase())) delete childEnv[key];
  }
  const codexHome = typeof env.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
  if (codexHome) childEnv.CODEX_HOME = codexHome;
  else delete childEnv.CODEX_HOME;
  return childEnv;
}

function verifyThreadStart(result, expectedCwd) {
  const problems = [];
  const thread = result?.thread;
  if (typeof thread?.id !== "string" || thread.id.length === 0) problems.push("thread.id is missing");
  if (thread?.ephemeral !== true) problems.push("thread.ephemeral is not true");
  if (!samePath(result?.cwd, expectedCwd)) problems.push(`cwd ${String(result?.cwd)} is not the private voice cwd`);
  if (result?.approvalPolicy !== "never") problems.push(`approvalPolicy is ${String(result?.approvalPolicy)}`);
  if (result?.sandbox?.type !== "readOnly") problems.push(`sandbox is ${String(result?.sandbox?.type)}`);
  if (result?.sandbox?.networkAccess) problems.push("sandbox networkAccess is enabled");
  return problems;
}

const PEER_STAGE_MARKERS = Object.freeze(["peer", "peer-connected", "peer_connected", "ice-connected", "ice_connected"]);
const DATA_CHANNEL_STAGE_MARKERS = Object.freeze([
  "data-channel",
  "data-channel-open",
  "data_channel_open",
  "oai-events",
  "oai-events-open",
  "oai_events_open",
]);

function normalizeStageMarker(marker) {
  const value = String(marker ?? "").trim().toLowerCase();
  if (PEER_STAGE_MARKERS.includes(value)) return "peer";
  if (DATA_CHANNEL_STAGE_MARKERS.includes(value)) return "data-channel";
  return null;
}

function mediaResultType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/**
 * The five-condition call-open gate. Conditions may arrive in any order; the gate opens only
 * when all five valid signals are present and seals on the first invalid signal. Every marker is
 * timestamped so a failed start can name the last completed stage, the pending stage, and the
 * elapsed time at each stage.
 */
export class LiveOpenGate {
  /**
   * @param {{
   *   threadId: string,
   *   timeoutMs?: number,
   *   label?: string,
   *   onStage?: (payload: { stage: string, snapshot: object }) => void,
   *   onFail?: (snapshot: object) => void,
   *   monotonicNow?: () => number,
   *   wallNow?: () => number,
   * }} options
   */
  constructor(options) {
    const {
      threadId,
      timeoutMs = 0,
      label = "realtime",
      onStage = null,
      onFail = null,
      monotonicNow = defaultMonotonicNowMs,
      wallNow = defaultWallNowMs,
    } = options;
    if (typeof threadId !== "string" || threadId.length === 0) throw new TypeError("LiveOpenGate needs a threadId");
    if (typeof monotonicNow !== "function" || typeof wallNow !== "function") {
      throw new TypeError("LiveOpenGate clocks must be functions");
    }
    this.threadId = threadId;
    this.label = label;
    this.timeoutMs = timeoutMs;
    this.monotonicNow = monotonicNow;
    this.wallNow = wallNow;
    this.openedMonoMs = monotonicNow();
    this.openedAt = new Date(wallNow()).toISOString();
    this.settledMonoMs = null;
    this.settledWallMs = null;
    this.received = new Set();
    this.stageRecords = [];
    this._stageMono = new Map();
    this.mediaConfirmed = false;
    this.answerSdp = null;
    this.error = null;
    this.settled = false;
    this.state = "pending";
    this.onStage = onStage;
    this.onFail = onFail;
    this._answerWaiters = [];
    this._doneWaiters = [];
    this._timer = null;
    if (timeoutMs > 0) {
      this._timer = setTimeout(() => {
        if (this.settled) return;
        const failure = this._timeoutFailure(timeoutMs);
        this.fail(new LiveError("LIVE_TIMEOUT", `${label}: gate did not open within ${timeoutMs}ms; ${failure.summary}`, failure.detail));
      }, timeoutMs);
      this._timer.unref?.();
    }
  }

  get isOpen() {
    return this.settled && this.error === null;
  }

  get missing() {
    return GATE_CONDITIONS.filter((condition) => !this.received.has(condition));
  }

  get pendingStages() {
    if (this.received.size === GATE_CONDITIONS.length) {
      return this.mediaConfirmed ? [] : ["media-ready"];
    }
    return this.missing.map((condition) => GATE_CONDITION_STAGE[condition]);
  }

  /**
   * Record one stage timestamp. `start-rpc-sent` is the only non-condition marker.
   * Public so the broker can timestamp the request write and clients can report media markers.
   */
  mark(stage, detail = null, condition = null) {
    if (this.settled) return false;
    if (typeof stage !== "string" || stage.length === 0) throw new TypeError("LiveOpenGate.mark needs a stage");
    if (this.stageRecords.some((record) => record.stage === stage)) return false;
    const monoMs = this.monotonicNow();
    const wallMs = this.wallNow();
    const previousStage = this.stageRecords.at(-1)?.stage ?? null;
    const previousMonoMs = previousStage === null ? this.openedMonoMs : this._stageMono.get(previousStage);
    const record = {
      stage,
      at: new Date(wallMs).toISOString(),
      elapsedMs: Math.max(0, Math.round(monoMs - this.openedMonoMs)),
      sincePreviousMs: Math.max(0, Math.round(monoMs - previousMonoMs)),
      ...(detail ? { detail } : {}),
    };
    this.stageRecords.push(record);
    this._stageMono.set(stage, monoMs);
    if (condition) this.received.add(condition);
    if (this.mediaConfirmed && this.received.size === GATE_CONDITIONS.length) {
      this._open(monoMs, wallMs);
    }
    if (typeof this.onStage === "function") this.onStage({ stage, snapshot: this.snapshot() });
    return true;
  }

  /**
   * Settlement gate: called only after `mediaReady` resolved the literal boolean true. Stage
   * markers are prerequisites/diagnostics; they never open the gate on their own. Returns true
   * only when the five conditions were already present.
   */
  confirmMedia() {
    if (this.settled) return this.isOpen;
    if (this.error) return false;
    this.mediaConfirmed = true;
    if (this.received.size === GATE_CONDITIONS.length) {
      this._open(this.monotonicNow(), this.wallNow());
      if (typeof this.onStage === "function") this.onStage({ stage: "media-ready", snapshot: this.snapshot() });
    }
    return this.isOpen;
  }

  _open(monoMs, wallMs) {
    this.state = "open";
    this.settled = true;
    this.settledMonoMs = monoMs;
    this.settledWallMs = wallMs;
    this._clearTimer();
    this._resolve(this._doneWaiters, { sdp: this.answerSdp, missing: [] });
  }

  /** @param {{ type: string, threadId?: string, version?: string, sdp?: string }} event */
  observe(event) {
    if (this.settled) return false;
    if (!event || typeof event.type !== "string") return false;
    switch (event.type) {
      case "start-ack":
        return this.mark("start-ack", null, "start-ack");
      case "started":
        if (event.threadId !== this.threadId) return false;
        if (event.version !== REALTIME_VERSION) {
          this.fail(new LiveError("LIVE_UNSUPPORTED", `realtime started with version ${String(event.version)} instead of ${REALTIME_VERSION}`, {
            threadId: this.threadId,
          }));
          return false;
        }
        return this.mark("started", { version: event.version }, "started");
      case "sdp":
        if (event.threadId !== this.threadId) return false;
        if (typeof event.sdp !== "string" || event.sdp.length === 0) {
          this.fail(new LiveError("LIVE_START_FAILED", "realtime SDP answer is empty"));
          return false;
        }
        if (this.received.has("sdp")) {
          this.fail(new LiveError("LIVE_UNSAFE", "realtime sent a second SDP answer"));
          return false;
        }
        this.answerSdp = event.sdp;
        this._resolve(this._answerWaiters, event.sdp);
        return this.mark("sdp-answer", { sdpLength: event.sdp.length }, "sdp");
      case "peer":
        return this.mark("peer", null, "peer");
      case "data-channel":
        return this.mark("data-channel", null, "data-channel");
      default:
        throw new TypeError(`unknown open-gate event: ${event.type}`);
    }
  }

  /**
   * Ops-log shape for the current gate. The orchestrator can call this on the app server at any
   * time; it is also emitted as `realtime-stage { stage, snapshot }` on every marker and as
   * `realtime-stage { stage: "failed", snapshot }` on a seal.
   *
   * @returns {{
   *   threadId: string,
   *   label: string,
   *   state: "pending" | "open" | "failed",
   *   timeoutMs: number,
   *   openedAt: string,
   *   now: string,
   *   totalElapsedMs: number,
   *   lastCompletedStage: string | null,
   *   pendingStage: string | null,
   *   pendingStages: string[],
   *   pendingElapsedMs: number,
   *   pendingSinceStage: string | null,
   *   mediaConfirmed: boolean,
   *   stages: Array<{ stage: string, at: string, elapsedMs: number, sincePreviousMs: number, detail?: object }>,
   *   error: { code: string, message: string } | null,
   * }}
   */
  snapshot() {
    const wallMs = this.settledWallMs ?? this.wallNow();
    const monoMs = this.settledMonoMs ?? this.monotonicNow();
    const last = this.stageRecords.at(-1) ?? null;
    const pending = this.pendingStages;
    const pendingBase = pending.length > 0 ? this._pendingBaseMono() : { monoMs, stage: null };
    const snapshot = {
      threadId: this.threadId,
      label: this.label,
      state: this.state,
      timeoutMs: this.timeoutMs,
      openedAt: this.openedAt,
      now: new Date(wallMs).toISOString(),
      totalElapsedMs: Math.max(0, Math.round(monoMs - this.openedMonoMs)),
      lastCompletedStage: last?.stage ?? null,
      pendingStage: pending[0] ?? null,
      pendingStages: pending,
      pendingElapsedMs: pending.length > 0 ? Math.max(0, Math.round(monoMs - pendingBase.monoMs)) : 0,
      pendingSinceStage: pendingBase.stage,
      mediaConfirmed: this.mediaConfirmed,
      stages: this.stageRecords.map((record) => ({ ...record })),
      error: this.error ? { code: this.error.code, message: this.error.message } : null,
    };
    // Compatibility accessor for the in-process ops logger (out-of-scope consumer); serialized
    // snapshots expose only the canonical totalElapsedMs, never a second total-age field.
    Object.defineProperty(snapshot, "elapsedMs", {
      value: snapshot.totalElapsedMs,
      enumerable: false,
      configurable: true,
    });
    return snapshot;
  }

  fail(error) {
    if (this.settled) return;
    this.settled = true;
    this.state = "failed";
    this.settledMonoMs = this.monotonicNow();
    this.settledWallMs = this.wallNow();
    this.error = error;
    const snapshot = this.snapshot();
    if (error instanceof LiveError) {
      error.detail.stageSnapshot ??= snapshot;
      error.detail.lastCompletedStage ??= snapshot.lastCompletedStage;
      error.detail.lastCompletedElapsedMs ??= snapshot.stages.at(-1)?.elapsedMs ?? null;
      error.detail.pendingStage ??= snapshot.pendingStage;
      error.detail.pendingStages ??= snapshot.pendingStages;
      error.detail.totalElapsedMs ??= snapshot.totalElapsedMs;
      error.detail.pendingElapsedMs ??= snapshot.pendingElapsedMs;
      error.detail.pendingSinceStage ??= snapshot.pendingSinceStage;
      error.detail.mediaConfirmed ??= snapshot.mediaConfirmed;
      error.detail.stages ??= snapshot.stages;
    }
    this._clearTimer();
    this._reject(this._answerWaiters, error);
    this._reject(this._doneWaiters, error);
    if (typeof this.onFail === "function") this.onFail(snapshot);
  }

  answer() {
    if (this.answerSdp !== null) return Promise.resolve(this.answerSdp);
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolvePromise, rejectPromise) => {
      this._answerWaiters.push({ resolve: resolvePromise, reject: rejectPromise });
    });
  }

  wait() {
    if (this.isOpen) return Promise.resolve({ sdp: this.answerSdp, missing: [] });
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolvePromise, rejectPromise) => {
      this._doneWaiters.push({ resolve: resolvePromise, reject: rejectPromise });
    });
  }

  dispose(reason = new LiveError("LIVE_UNAVAILABLE", "realtime open gate disposed")) {
    this.fail(reason);
  }

  _timeoutFailure(timeoutMs) {
    const monoMs = this.monotonicNow();
    const last = this.stageRecords.at(-1) ?? null;
    const pending = this.pendingStages;
    const pendingStage = pending[0] ?? null;
    const totalElapsedMs = Math.max(0, Math.round(monoMs - this.openedMonoMs));
    const pendingBase = pendingStage === null ? { monoMs, stage: null } : this._pendingBaseMono();
    const pendingElapsedMs = pendingStage === null ? 0 : Math.max(0, Math.round(monoMs - pendingBase.monoMs));
    const stagesText = this.stageRecords.map((record) => `${record.stage}@${record.elapsedMs}ms`).join(", ") || "none";
    const pendingText = pendingStage === null
      ? "pending stage=none"
      : `pending stage=${pendingStage} (waiting ${pendingElapsedMs}ms from ${pendingBase.stage}${pending.length > 1 ? `; also pending: ${pending.slice(1).join(", ")}` : ""})`;
    const summary = `last completed stage=${last?.stage ?? "none"}${last ? ` (elapsed ${last.elapsedMs}ms)` : ""}; ${pendingText}; media=${this.mediaConfirmed ? "confirmed" : "pending"}; total=${totalElapsedMs}ms; stages=${stagesText}`;
    return {
      summary,
      detail: {
        threadId: this.threadId,
        timeoutMs,
        totalElapsedMs,
        lastCompletedStage: last?.stage ?? null,
        lastCompletedElapsedMs: last?.elapsedMs ?? null,
        pendingStage,
        pendingStages: pending,
        pendingElapsedMs,
        pendingSinceStage: pendingBase.stage,
        mediaConfirmed: this.mediaConfirmed,
        stages: this.stageRecords.map((record) => ({ ...record })),
      },
    };
  }

  _pendingBaseMono() {
    if (this.received.size === GATE_CONDITIONS.length) {
      const stage = GATE_CONDITION_STAGE["data-channel"];
      return { monoMs: this._stageMono.get(stage) ?? this.openedMonoMs, stage };
    }
    const pendingCondition = this.missing[0] ?? null;
    if (pendingCondition === null) return { monoMs: this.settledMonoMs ?? this.monotonicNow(), stage: null };
    const index = GATE_CONDITIONS.indexOf(pendingCondition);
    if (index <= 0) return { monoMs: this.openedMonoMs, stage: "gate-start" };
    const stage = GATE_CONDITION_STAGE[GATE_CONDITIONS[index - 1]];
    return { monoMs: this._stageMono.get(stage) ?? this.openedMonoMs, stage };
  }

  _clearTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _resolve(waiters, value) {
    for (const waiter of waiters.splice(0)) waiter.resolve(value);
  }

  _reject(waiters, error) {
    for (const waiter of waiters.splice(0)) waiter.reject(error);
  }
}

export class BackingTurnGuard {
  constructor(options) {
    const { settlementTimeoutMs, interrupt, onViolation } = options;
    this.settlementTimeoutMs = settlementTimeoutMs;
    this.interrupt = interrupt;
    this.onViolation = onViolation;
    this.onEvent = typeof options.onEvent === "function" ? options.onEvent : () => {};
    this.threadId = null;
    this.buffer = [];
    this.turns = new Map();
    this.interrupted = new Set();
    this.pendingStarted = new Set();
    this.everSettled = false;
    this.lastSettlement = null;
    this.violation = null;
    this.exitError = null;
    this._startWaiters = [];
    this._settleWaiters = [];
  }

  arm(threadId) {
    this.threadId = threadId;
    const buffered = this.buffer.splice(0);
    for (const notification of buffered) {
      if (notification.params?.threadId === threadId) this.handle(notification.method, notification.params);
    }
  }

  bufferOrHandle(method, params) {
    if (!this.threadId) {
      this.buffer.push({ method, params });
      return;
    }
    this.handle(method, params);
  }

  handle(method, params) {
    if (this.violation || !params || typeof params !== "object") return;
    if (params.threadId !== this.threadId) return;
    if (method === "turn/started") this._onStarted(params.turn);
    else if (method === "turn/completed") this._onCompleted(params.turn);
    else if (method === "item/started") this._onItemStarted(params);
  }

  async confirm(options = {}) {
    const { timeoutMs = this.settlementTimeoutMs } = options;
    if (this.violation) throw this.violation;
    if (this.exitError) throw this.exitError;
    if (!this.threadId) throw new LiveError("LIVE_UNSAFE", "the backing-turn guard is not armed for a thread");
    const inProgress = [...this.turns.values()].filter((turn) => !turn.settled);
    if (inProgress.length > 0) return this._waitForSettled(inProgress.map((turn) => turn.id), timeoutMs);
    // No backing turn is in flight: reuse of the last interrupted settlement is safe and is
    // reported as such so the caller does not mistake it for a second write proof.
    if (this.everSettled) return { ...this.lastSettlement, reused: true };
    return this._waitForNextSettlement(timeoutMs);
  }

  reportViolation(error) {
    this._violate(error);
  }

  processExit(error) {
    this.exitError = error;
    this._wake(this._startWaiters, error);
    this._wake(this._settleWaiters, error);
    for (const turn of this.turns.values()) {
      if (turn.timer) clearTimeout(turn.timer);
      turn.timer = null;
    }
  }

  dispose() {
    this.processExit(new LiveError("LIVE_UNAVAILABLE", "codex app-server closed"));
  }

  _validTurnId(turn) {
    return typeof turn?.id === "string" && turn.id.trim().length > 0;
  }

  _missingItemsError(turnId, status, verb) {
    return new LiveError("LIVE_UNSAFE", `backing turn ${turnId} ${verb} without an items array; its execution count is unproven`, {
      threadId: this.threadId,
      turnId,
      status,
      items: null,
    });
  }

  _onStarted(turn) {
    if (!this._validTurnId(turn)) {
      this._violate(new LiveError("LIVE_UNSAFE", "backing turn started without a turn id"));
      return;
    }
    const existing = this.turns.get(turn.id);
    if (existing?.settled) return;
    if (existing) {
      this.pendingStarted.add(turn.id);
      this._wake(this._startWaiters);
      return;
    }
    const record = { id: turn.id, settled: false, status: "inProgress", items: 0, timer: null };
    this.turns.set(turn.id, record);
    record.timer = setTimeout(() => {
      if (!record.settled) {
        this._violate(new LiveError("LIVE_UNSAFE", `backing turn ${turn.id} did not settle interrupted within ${this.settlementTimeoutMs}ms`, {
          threadId: this.threadId,
          turnId: turn.id,
        }));
      }
    }, this.settlementTimeoutMs);
    record.timer.unref?.();
    this._interruptOnce(turn.id);
    this.pendingStarted.add(turn.id);
    this.onEvent("backing-turn-started", { turnId: turn.id });
    this._wake(this._startWaiters);
  }

  _onCompleted(turn) {
    if (!this._validTurnId(turn)) {
      this._violate(new LiveError("LIVE_UNSAFE", "backing turn completed without a turn id"));
      return;
    }
    const status = typeof turn.status === "string" ? turn.status : "unknown";
    const itemsAreArray = Array.isArray(turn.items);
    let record = this.turns.get(turn.id);
    if (!record) {
      record = { id: turn.id, settled: false, status: "inProgress", items: 0, timer: null };
      this.turns.set(turn.id, record);
    }
    if (record.settled) {
      // A repeated completion is still a settlement claim: audit it, then hold it to the same
      // proof instead of letting the turn's first completion vouch for the second.
      this.onEvent("backing-turn-completed", {
        turnId: turn.id,
        status,
        items: itemsAreArray ? turn.items.length : undefined,
        duplicate: true,
      });
      if (!itemsAreArray) {
        this._violate(this._missingItemsError(turn.id, status, "repeated its completion"));
        return;
      }
      if (status !== "interrupted") {
        this._violate(new LiveError("LIVE_UNSAFE", `backing turn ${turn.id} repeated its completion as ${status} instead of interrupted`, {
          threadId: this.threadId,
          turnId: turn.id,
          status,
          items: turn.items.length,
        }));
        return;
      }
      if (turn.items.length > 0) {
        this._violate(new LiveError("LIVE_UNSAFE", `backing turn ${turn.id} repeated its completion with ${turn.items.length} item(s)`, {
          threadId: this.threadId,
          turnId: turn.id,
          status,
          items: turn.items.length,
        }));
      }
      return;
    }
    record.settled = true;
    record.status = status;
    // Missing items are never zero items: only an observed empty array may claim an execution-free
    // turn, so an absent or non-array `items` stays unproven and fails closed below.
    record.items = itemsAreArray ? turn.items.length : null;
    if (record.timer) clearTimeout(record.timer);
    record.timer = null;
    this.pendingStarted.delete(turn.id);
    this.onEvent("backing-turn-completed", {
      turnId: turn.id,
      status: record.status,
      items: itemsAreArray ? record.items : undefined,
    });
    if (!itemsAreArray) {
      this._violate(this._missingItemsError(turn.id, record.status, "completed"));
      return;
    }
    if (turn.status !== "interrupted") {
      this._violate(new LiveError("LIVE_UNSAFE", `backing turn ${turn.id} ended ${String(turn.status)} instead of interrupted`, {
        threadId: this.threadId,
        turnId: turn.id,
        status: String(turn.status),
        items: record.items,
      }));
      return;
    }
    this.everSettled = true;
    // A nonzero-item interrupted turn is an execution that already happened: latch the violation
    // here so a later clean turn can never replace the proof the caller sees.
    if (record.items > 0) {
      this._violate(new LiveError("LIVE_UNSAFE", `backing turn ${turn.id} executed ${record.items} item(s) before interruption`, {
        threadId: this.threadId,
        turnId: turn.id,
        status: "interrupted",
        items: record.items,
      }));
      return;
    }
    this.lastSettlement = { threadId: this.threadId, turnId: turn.id, status: "interrupted", items: record.items };
    this._wake(this._startWaiters);
    this._wake(this._settleWaiters);
  }

  _onItemStarted(params) {
    const itemType = params.item?.type;
    if (!EXECUTION_ITEM_TYPES.includes(itemType)) return;
    const turnId = typeof params.turnId === "string" ? params.turnId : params.item?.turnId;
    if (typeof turnId !== "string" || turnId.trim().length === 0) {
      this._violate(new LiveError("LIVE_UNSAFE", `backing thread started ${String(itemType)} without a turn id`, {
        threadId: this.threadId,
        itemType: String(itemType),
      }));
      return;
    }
    this._interruptOnce(turnId);
    this._violate(new LiveError("LIVE_UNSAFE", `backing thread started ${itemType}; the voice thread must never execute tools`, {
      threadId: this.threadId,
      turnId,
      itemType: String(itemType),
    }));
  }

  _interruptOnce(turnId) {
    if (this.interrupted.has(turnId)) return;
    this.interrupted.add(turnId);
    this.interrupt(turnId);
  }

  _waitForSettled(ids, timeoutMs) {
    return new Promise((resolvePromise, rejectPromise) => {
      const deadline = Date.now() + timeoutMs;
      let watched = [...ids];
      const waiter = {
        resolve: () => {
          if (this.violation) return this._rejectWaiter(waiter, this.violation);
          if (this.exitError) return this._rejectWaiter(waiter, this.exitError);
          // A turn that started while this delegation was waiting must also settle before the
          // body write: release is not limited to the IDs captured when confirm() began.
          const outstanding = [...this.turns.values()].filter((turn) => !turn.settled).map((turn) => turn.id);
          if (outstanding.length > 0) {
            watched = outstanding;
            this._settleWaiters.push(waiter);
            return;
          }
          clearTimeout(waiter.timer);
          resolvePromise({ ...this.lastSettlement, reused: false });
        },
        reject: (error) => {
          clearTimeout(waiter.timer);
          rejectPromise(error);
        },
        timer: setTimeout(() => {
          this._rejectWaiter(waiter, this._settlementBudgetError(watched, timeoutMs));
        }, Math.max(1, deadline - Date.now())),
      };
      waiter.timer.unref?.();
      this._settleWaiters.push(waiter);
      waiter.resolve();
    });
  }

  _waitForNextSettlement(timeoutMs) {
    return new Promise((resolvePromise, rejectPromise) => {
      const startedAt = Date.now();
      const remaining = () => Math.max(1, timeoutMs - (Date.now() - startedAt));
      const waiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          if (this.everSettled) {
            resolvePromise({ ...this.lastSettlement, reused: false });
            return;
          }
          const ids = [...this.pendingStarted];
          if (ids.length === 0) {
            rejectPromise(new LiveError("LIVE_UNSAFE", "backing turn watcher lost the turn it was waiting for"));
            return;
          }
          resolvePromise(this._waitForSettled(ids, remaining()));
        },
        reject: (error) => {
          clearTimeout(waiter.timer);
          rejectPromise(error);
        },
        timer: setTimeout(() => {
          this._rejectWaiter(waiter, this._settlementBudgetError([], timeoutMs));
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      this._startWaiters.push(waiter);
    });
  }

  _settlementBudgetError(ids, timeoutMs) {
    const suffix = ids.length > 0
      ? `backing turn(s) ${ids.join(", ")} did not settle interrupted within ${timeoutMs}ms`
      : `no backing turn settled interrupted within ${timeoutMs}ms; the voice thread's execution-free state is unproven`;
    return new LiveError("LIVE_UNSAFE", suffix, { threadId: this.threadId, turnIds: ids });
  }

  _rejectWaiter(waiter, error) {
    clearTimeout(waiter.timer);
    const index = this._settleWaiters.indexOf(waiter);
    if (index >= 0) this._settleWaiters.splice(index, 1);
    waiter.reject(error);
  }

  _wake(waiters, error = null) {
    for (const waiter of waiters.splice(0)) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  }

  _violate(error) {
    if (this.violation) return;
    this.violation = error;
    for (const turn of this.turns.values()) {
      if (turn.timer) clearTimeout(turn.timer);
      turn.timer = null;
    }
    this._wake(this._startWaiters, error);
    this._wake(this._settleWaiters, error);
    this.onViolation?.(error);
  }
}

/**
 * One restricted `codex app-server` process and the voice-lane session negotiated on it.
 * Emits: `unsafe`, `realtime-open`, `realtime-error`, `realtime-closed`, `notification`,
 * `server-request`, `protocol-noise`, `stderr-line`, `stop-failed`, `exit`, `closed`.
 */
export class CodexAppServer extends EventEmitter {
  constructor(options = {}) {
    super();
    const { env = process.env, cwd = null, timeouts = {}, clientInfo = LIVE_CLIENT_INFO } = options;
    this.env = env;
    this.explicitCwd = cwd;
    this.clientInfo = clientInfo;
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...timeouts };
    for (const [name, value] of Object.entries(this.timeouts)) {
      if (!Number.isFinite(value) || value <= 0) throw new TypeError(`timeout ${name} must be a positive number`);
    }
    this.binary = null;
    this.child = null;
    this.cwd = null;
    this.threadId = null;
    this.threadInfo = null;
    this.startInfo = null;
    this.session = null;
    this.lastRealtimeStageSnapshot = null;
    this.unsafeError = null;
    this.guard = null;
    this.exited = false;
    this.closing = false;
    this.closed = false;
    this.closePromise = null;
    this._ownsCwd = false;
    this._nextId = 0;
    this._pending = new Map();
    this._stderrLines = [];
    this._mask = createMasker(env);
    this._exitHandled = false;
  }

  async start() {
    if (this.startInfo) return this.startInfo;
    if (this.closing || this.closed) throw new LiveError("LIVE_UNAVAILABLE", "codex app-server is closed");
    let binary;
    try {
      binary = resolveCodexBinary(this.env);
    } catch (error) {
      throw toLiveError(error, "LIVE_UNAVAILABLE", "codex binary resolution failed");
    }
    this.binary = binary;
    this._ownsCwd = this.explicitCwd === null;
    this.cwd = this._ownsCwd ? mkdtempSync(join(tmpdir(), "susemi-codex-live-")) : resolve(this.explicitCwd);
    this.guard = new BackingTurnGuard({
      settlementTimeoutMs: this.timeouts.settlementMs,
      interrupt: (turnId) => this._interruptBacking(turnId),
      onViolation: (error) => this._noteUnsafe(error),
      onEvent: (event, payload) => this.emit(event, payload),
    });
    const args = [...binary.args, ...buildAppServerArgs()];
    const child = spawn(binary.command, args, {
      cwd: this.cwd,
      env: buildChildEnv(this.env),
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this._wireChild(child);
    try {
      const result = await this.request("initialize", {
        clientInfo: this.clientInfo,
        capabilities: { experimentalApi: true },
      }, { timeoutMs: this.timeouts.rpcMs, failureCode: "LIVE_UNAVAILABLE", label: "initialize" });
      this._sendNotification("initialized");
      const userAgent = typeof result?.userAgent === "string" ? result.userAgent : "";
      const version = parseCodexVersion(userAgent);
      if (!version || !meetsMinimumVersion(version, MIN_CODEX_VERSION)) {
        throw new LiveError("LIVE_UNSUPPORTED", `codex app-server ${version ? version.join(".") : "with an unknown userAgent"} cannot enforce the voice thread restrictions; ${MIN_CODEX_VERSION.join(".")} or newer is required`, {
          userAgent,
        });
      }
      this.startInfo = {
        userAgent,
        version: version.join("."),
        codexHome: typeof result?.codexHome === "string" ? result.codexHome : null,
      };
      return this.startInfo;
    } catch (error) {
      const liveError = toLiveError(error, "LIVE_UNAVAILABLE", "codex app-server start failed");
      await this.close();
      throw liveError;
    }
  }

  async startThread(options = {}) {
    const { model = null } = options;
    if (this.closing || this.closed) throw new LiveError("LIVE_UNAVAILABLE", "codex app-server is closed");
    if (this.unsafeError) throw this.unsafeError;
    if (this.threadId) throw new LiveError("LIVE_UNSAFE", "a voice thread already exists on this app-server");
    const params = {
      cwd: this.cwd,
      ephemeral: true,
      environments: [],
      sandbox: "read-only",
      approvalPolicy: "never",
      dynamicTools: [],
    };
    if (model) params.model = model;
    const result = await this.request("thread/start", params, {
      timeoutMs: this.timeouts.rpcMs,
      failureCode: "LIVE_START_FAILED",
      label: "thread/start",
    });
    const problems = verifyThreadStart(result, this.cwd);
    if (problems.length > 0) {
      const error = new LiveError("LIVE_UNSAFE", `app-server did not apply the voice thread restrictions: ${problems.join("; ")}`, {
        problems,
      });
      await this.close();
      throw error;
    }
    this.threadId = result.thread.id;
    this.guard.arm(this.threadId);
    this.threadInfo = {
      threadId: this.threadId,
      cwd: result.cwd,
      ephemeral: result.thread.ephemeral,
      approvalPolicy: result.approvalPolicy,
      sandbox: result.sandbox,
    };
    return this.threadInfo;
  }

  /**
   * Open the thread realtime session. `mediaReady` is required: it receives the applied SDP
   * answer and must resolve only after the RTCPeerConnection is connected with negotiated audio
   * and the "oai-events" data channel is open (conditions 4 and 5 of the open gate). Resolve
   * with `false` (or reject) to refuse the call.
   *
   * `mediaReady` receives a second argument, `reportStage(marker)`, so the WebRTC adapter can
   * timestamp `peer`/`data-channel` markers as they happen instead of only at the end. Accepted
   * aliases are `peer-connected`/`ice-connected` and `data-channel-open`/`oai-events-open`.
   *
   * `onStage({ stage, snapshot })` is optional per-call instrumentation for the ops log. The same
   * snapshots are emitted as `realtime-stage` events and are readable at any time through
   * `realtimeStageSnapshot()`.
   */
  async startRealtime(options = {}) {
    const {
      sdp,
      voice = null,
      prompt = null,
      realtimeStartInstructions = null,
      initialItems = null,
      model = null,
      schemaCapabilities = null,
      audioPreferences = null,
      mediaReady,
      onStage = null,
    } = options;
    if (this.closing || this.closed) throw new LiveError("LIVE_UNAVAILABLE", "codex app-server is closed");
    if (this.unsafeError) throw this.unsafeError;
    if (!this.threadId) throw new LiveError("LIVE_UNSAFE", "thread/start must complete before realtime start");
    if (this.session) throw new LiveError("LIVE_UNSAFE", "a realtime session is already active on this app-server");
    if (typeof sdp !== "string" || sdp.length === 0) throw new TypeError("startRealtime needs the ICE-gathered SDP offer");
    if (typeof mediaReady !== "function" && !(mediaReady && typeof mediaReady.then === "function")) {
      throw new TypeError("startRealtime needs mediaReady (function or promise) covering the peer and data-channel gate");
    }
    const threadId = this.threadId;
    const gate = new LiveOpenGate({
      threadId,
      timeoutMs: this.timeouts.sdpMs,
      label: "thread/realtime/start",
      onStage: ({ stage, snapshot }) => this._recordRealtimeStage(stage, snapshot, onStage),
      onFail: (snapshot) => this._recordRealtimeStage("failed", snapshot, onStage),
    });
    const session = {
      threadId,
      gate,
      stopped: false,
      stopAttempted: false,
      stopAcknowledged: false,
      answerSdp: null,
      realtimeSessionId: null,
      stageSnapshot: null,
    };
    this.session = session;
    gate.mark("start-rpc-sent");
    const params = {
      threadId,
      version: REALTIME_VERSION,
      outputModality: "audio",
      transport: { type: "webrtc", sdp },
      clientManagedHandoffs: true,
      delegationAckFiller: false,
      includeStartupContext: false,
      flushTranscriptTailOnSessionEnd: false,
    };
    if (voice) params.voice = voice;
    if (prompt) params.prompt = prompt;
    if (realtimeStartInstructions) params.realtimeStartInstructions = realtimeStartInstructions;
    if (Array.isArray(initialItems) && initialItems.length > 0) params.initialItems = initialItems;
    if (model) params.model = model;
    applyOptionalAudioParams(params, schemaCapabilities, audioPreferences);
    const startPromise = this.request("thread/realtime/start", params, {
      timeoutMs: this.timeouts.sdpMs,
      failureCode: "LIVE_START_FAILED",
      quotaTrusted: true,
      label: "thread/realtime/start",
    }).then(() => {
      gate.observe({ type: "start-ack" });
    }).catch((error) => {
      gate.fail(toLiveError(error, "LIVE_START_FAILED", "thread/realtime/start failed"));
    });
    const mediaPromise = (async () => {
      const answerSdp = await gate.answer();
      const reportStage = (marker) => {
        const type = normalizeStageMarker(marker);
        return type === null ? false : gate.observe({ type });
      };
      let ready;
      try {
        ready = typeof mediaReady === "function" ? await mediaReady(answerSdp, reportStage) : await mediaReady;
      } catch (error) {
        gate.fail(toLiveError(error, "LIVE_START_FAILED", "WebRTC media negotiation failed"));
        return;
      }
      if (ready === false) {
        gate.fail(new LiveError("LIVE_START_FAILED", "WebRTC peer or oai-events data channel did not open"));
        return;
      }
      if (ready !== true) {
        const receivedType = mediaResultType(ready);
        gate.fail(new LiveError("LIVE_START_FAILED", `media readiness not confirmed: mediaReady resolved ${receivedType} (expected true)`, {
          mediaResultType: receivedType,
        }));
        return;
      }
      gate.observe({ type: "peer" });
      gate.observe({ type: "data-channel" });
      gate.confirmMedia();
    })().catch((error) => {
      gate.fail(toLiveError(error, "LIVE_START_FAILED", "realtime open gate failed"));
    });
    try {
      const opened = await gate.wait();
      await Promise.all([startPromise, mediaPromise]);
      session.answerSdp = opened.sdp;
      session.stageSnapshot = gate.snapshot();
      const result = {
        answerSdp: opened.sdp,
        realtimeSessionId: session.realtimeSessionId,
        threadId,
        version: REALTIME_VERSION,
        userAgent: this.startInfo?.userAgent ?? null,
        stageSnapshot: session.stageSnapshot,
      };
      this.emit("realtime-open", result);
      return result;
    } catch (error) {
      const liveError = toLiveError(error, "LIVE_START_FAILED", "thread/realtime/start failed");
      const snapshot = session.gate.snapshot();
      liveError.detail.stageSnapshot ??= snapshot;
      await this._abortSession(session, liveError);
      throw liveError;
    }
  }

  /**
   * Stage snapshot for the ops log (another unit wires this into opsLog).
   *
   * Shape: `{ threadId, label, state: "pending"|"open"|"failed", timeoutMs, openedAt, now,
   * totalElapsedMs, lastCompletedStage, pendingStage, pendingStages, pendingElapsedMs,
   * pendingSinceStage, mediaConfirmed, stages: [{ stage, at, elapsedMs, sincePreviousMs, detail? }],
   * error: { code, message }|null }`. `totalElapsedMs` is the whole gate age; stage
   * `elapsedMs` is since gate start; `sincePreviousMs` is since the previous stage; and
   * `pendingElapsedMs` is the pending stage's wait measured from its predecessor's completion
   * (or `gate-start`), not the total gate age. Durations are monotonic; `at`/`openedAt`/`now`
   * are wall-clock ISO labels.
   * `pendingStages` contains `media-ready` when all five stage markers are present but
   * `mediaReady` has not resolved the literal boolean true yet. Stage markers are prerequisites
   * only: the gate settles open only after `mediaReady` confirms readiness, while the deadline
   * stays armed.
   * `stage` is one of `start-rpc-sent`, `start-ack`, `started`, `sdp-answer`, `peer`,
   * `data-channel`, `media-ready`, or `failed` in the event stream. Returns null before any
   * realtime start.
   */
  realtimeStageSnapshot() {
    return this.session?.gate.snapshot() ?? this.lastRealtimeStageSnapshot ?? null;
  }

  async stopRealtime() {
    const session = this.session;
    if (!session) return false;
    this.session = null;
    session.gate.dispose(new LiveError("LIVE_UNAVAILABLE", "realtime session stopped"));
    await this._stopSession(session);
    return true;
  }

  /**
   * Release point for a delegated body: resolves only after the observed backing turn for this
   * call settled `interrupted`. A non-interrupted completion, a tool/approval attempt, a lost
   * watcher, or a missing settlement inside the budget all reject with LIVE_UNSAFE.
   */
  async confirmBackingGuard(options = {}) {
    if (!this.guard) throw new LiveError("LIVE_UNSAFE", "the backing-turn guard is not armed");
    if (this.unsafeError) throw this.unsafeError;
    return this.guard.confirm(options);
  }

  /**
   * Synchronous, side-effect-free view of the backing-turn guard for write gating: it never
   * confirms, waits, arms a timer, or touches the process. `unsettled` stays true until a real
   * interrupted settlement with an observed empty items array has been seen and every known turn
   * and pending start is drained; an unarmed guard is reported as unsafe and unsettled.
   */
  backingGuardState() {
    const guard = this.guard;
    if (!guard) return { armed: false, unsafe: true, unsettled: true };
    const settledProof = Boolean(guard.everSettled) && guard.lastSettlement != null;
    return {
      armed: true,
      unsafe: Boolean(this.unsafeError) || (guard.violation ?? null) !== null,
      unsettled: !settledProof
        || [...guard.turns.values()].some((turn) => !turn.settled)
        || guard.pendingStarted.size > 0,
    };
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      const session = this.session;
      this.session = null;
      if (session && !session.stopped) {
        session.gate.dispose(new LiveError("LIVE_UNAVAILABLE", "codex app-server closed"));
        await this._stopSession(session);
      }
      this.guard?.dispose();
      const child = this.child;
      if (child && this._alive()) {
        const exited = new Promise((resolveExit) => {
          const timer = setTimeout(() => resolveExit(false), this.timeouts.shutdownMs);
          timer.unref?.();
          child.once("exit", () => {
            clearTimeout(timer);
            resolveExit(true);
          });
        });
        child.kill();
        const graceful = await exited;
        if (!graceful) child.kill("SIGKILL");
      }
      this._rejectPending(new LiveError("LIVE_UNAVAILABLE", "codex app-server closed"));
      if (this._ownsCwd && this.cwd) {
        try {
          rmSync(this.cwd, { recursive: true, force: true });
        } catch (error) {
          this.emit("cleanup-error", toLiveError(error, "LIVE_UNAVAILABLE", "private temp cwd cleanup failed"));
        }
      }
      this.closed = true;
      this.emit("closed");
    })();
    return this.closePromise;
  }

  stderrText() {
    return this._stderrLines.join("\n");
  }

  request(method, params, options = {}) {
    const {
      timeoutMs = this.timeouts.rpcMs,
      failureCode = "LIVE_START_FAILED",
      quotaTrusted = false,
      label = method,
    } = options;
    if (!this._alive()) {
      return Promise.reject(new LiveError("LIVE_UNAVAILABLE", `cannot send ${label}: app-server is not running`));
    }
    const id = (this._nextId += 1);
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        rejectPromise(new LiveError("LIVE_TIMEOUT", `${label} did not answer within ${timeoutMs}ms`, { method: label }));
      }, timeoutMs);
      timer.unref?.();
      this._pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, label, failureCode, quotaTrusted });
      try {
        this._write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this._pending.delete(id);
        rejectPromise(toLiveError(error, "LIVE_UNAVAILABLE", `writing ${label} failed`));
      }
    });
  }

  _wireChild(child) {
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    this._lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this._lines.on("line", (line) => this._onLine(line));
    child.stderr.on("data", (chunk) => this._onStderr(chunk));
    child.on("error", (error) => this._onExit(null, null, error));
    child.on("exit", (code, signal) => this._onExit(code, signal, null));
    child.stdin.on("error", (error) => this.emit("protocol-noise", `stdin ${error.code ?? "error"}`));
  }

  _alive() {
    return Boolean(this.child && this.child.exitCode === null && !this.exited);
  }

  _write(message) {
    if (!this._alive() || !this.child.stdin.writable) {
      throw new LiveError("LIVE_UNAVAILABLE", "codex app-server stdin is not writable");
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  _sendNotification(method, params = undefined) {
    this._write(params === undefined ? { method } : { method, params });
  }

  _onLine(line) {
    const text = line.trim();
    if (text.length === 0) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      this.emit("protocol-noise", text.slice(0, 200));
      return;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      this.emit("protocol-noise", text.slice(0, 200));
      return;
    }
    const hasMethod = typeof message.method === "string";
    const hasId = Object.hasOwn(message, "id") && message.id !== null && message.id !== undefined;
    if (hasMethod && hasId) {
      this._onServerRequest(message);
      return;
    }
    if (hasId) {
      this._onResponse(message);
      return;
    }
    if (hasMethod) {
      this._onNotification(message);
      return;
    }
    this.emit("protocol-noise", text.slice(0, 200));
  }

  _onResponse(message) {
    const pending = this._pending.get(message.id);
    if (!pending) return;
    this._pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(this._rpcError(pending, message.error));
      return;
    }
    pending.resolve(message.result ?? null);
  }

  _rpcError(pending, rpcError) {
    const raw = rpcError && typeof rpcError === "object"
      ? String(rpcError.message ?? JSON.stringify(rpcError))
      : String(rpcError);
    const message = this._mask(raw).slice(0, 400);
    const classified = pending.quotaTrusted ? classifyRealtimeDiagnostic(message) : null;
    if (classified === "LIVE_SIN_QUOTA") {
      return new LiveError("LIVE_SIN_QUOTA", message, { method: pending.label, rpcCode: rpcError?.code ?? null });
    }
    if (classified === "LIVE_UNSUPPORTED") {
      return new LiveError("LIVE_UNSUPPORTED", message, { method: pending.label, rpcCode: rpcError?.code ?? null });
    }
    return new LiveError(pending.failureCode, `${pending.label} failed: ${message}`, {
      method: pending.label,
      rpcCode: rpcError?.code ?? null,
    });
  }

  _onServerRequest(message) {
    const method = String(message.method).slice(0, 120);
    this.emit("server-request", { id: message.id, method });
    const decline = SERVER_REQUEST_DECLINES[method];
    try {
      if (decline) this._write({ id: message.id, result: decline });
      else this._write({ id: message.id, error: { code: -32601, message: "not available to the voice lane" } });
    } catch (error) {
      this.emit("protocol-noise", toLiveError(error, "LIVE_UNAVAILABLE", "declining a server request failed").message);
    }
    if (EXECUTION_REQUEST_METHODS.includes(method)) {
      this._raiseUnsafe(new LiveError("LIVE_UNSAFE", `backing thread requested ${method}; the voice thread must never execute tools`, {
        method,
        requestId: message.id,
      }));
    }
  }

  _onNotification(message) {
    const method = message.method;
    const params = message.params && typeof message.params === "object" ? message.params : {};
    this.emit("notification", message);
    if (method === "turn/started" || method === "turn/completed" || method === "item/started") {
      this.guard?.bufferOrHandle(method, params);
      return;
    }
    if (method === "thread/realtime/started" || method === "thread/realtime/sdp") {
      if (!this.session) return;
      if (method === "thread/realtime/started") {
        if (params.threadId !== this.session.threadId) return;
        if (typeof params.realtimeSessionId === "string") this.session.realtimeSessionId = params.realtimeSessionId;
        this.session.gate.observe({ type: "started", threadId: params.threadId, version: params.version });
      } else if (params.threadId === this.session.threadId && this.session.answerSdp !== null) {
        const error = new LiveError("LIVE_UNSAFE", "realtime sent a second SDP answer");
        this.session.gate.fail(error);
        this._raiseUnsafe(error);
      } else {
        const accepted = this.session.gate.observe({ type: "sdp", threadId: params.threadId, sdp: params.sdp });
        if (accepted) this.session.answerSdp = this.session.gate.answerSdp;
      }
      return;
    }
    if (method === "thread/realtime/error") {
      const text = this._mask(String(params.message ?? "realtime error")).slice(0, 400);
      const classified = classifyRealtimeDiagnostic(text);
      const error = new LiveError(classified ?? "LIVE_START_FAILED", `realtime error: ${text}`, {
        threadId: params.threadId ?? null,
      });
      if (params.threadId === this.session?.threadId) this.session.gate.fail(error);
      this.emit("realtime-error", { error, threadId: params.threadId ?? null });
      return;
    }
    if (method === "thread/realtime/closed") {
      const reason = this._mask(String(params.reason ?? "closed")).slice(0, 300);
      const error = new LiveError("LIVE_START_FAILED", `realtime closed: ${reason}`, {
        threadId: params.threadId ?? null,
      });
      if (params.threadId === this.session?.threadId) this.session.gate.fail(error);
      this.emit("realtime-closed", { reason, threadId: params.threadId ?? null });
      return;
    }
    if (method === "error") {
      const text = this._mask(String(params.error?.message ?? "app-server error")).slice(0, 400);
      if (!params.threadId || params.threadId === this.session?.threadId) {
        this.session?.gate.fail(new LiveError("LIVE_START_FAILED", `app-server error: ${text}`, {
          threadId: params.threadId ?? null,
        }));
      }
    }
  }

  _interruptBacking(turnId) {
    this.request("turn/interrupt", { threadId: this.threadId, turnId }, {
      timeoutMs: this.timeouts.interruptMs,
      failureCode: "LIVE_UNSAFE",
      label: "turn/interrupt",
    }).catch((error) => {
      this._raiseUnsafe(toLiveError(error, "LIVE_UNSAFE", `turn/interrupt ${turnId} failed`));
    });
  }

  _noteUnsafe(error) {
    if (this.unsafeError) return;
    this.unsafeError = error;
    this.emit("unsafe", error);
  }

  _recordRealtimeStage(stage, snapshot, onStage) {
    this.lastRealtimeStageSnapshot = snapshot;
    this.emit("realtime-stage", { stage, snapshot });
    if (typeof onStage !== "function") return;
    try {
      onStage({ stage, snapshot });
    } catch (error) {
      this.emit("stage-listener-error", toLiveError(error, "LIVE_START_FAILED", "onStage listener failed"));
    }
  }

  _raiseUnsafe(error) {
    this._noteUnsafe(error);
    this.guard?.reportViolation(error);
  }

  async _stopSession(session) {
    if (session.stopped) {
      return { attempted: session.stopAttempted === true, acknowledged: session.stopAcknowledged === true };
    }
    session.stopped = true;
    if (!this._alive()) return { attempted: false, acknowledged: false };
    session.stopAttempted = true;
    try {
      await this.request("thread/realtime/stop", { threadId: session.threadId }, {
        timeoutMs: this.timeouts.stopMs,
        failureCode: "LIVE_START_FAILED",
        label: "thread/realtime/stop",
      });
      session.stopAcknowledged = true;
    } catch (error) {
      this.emit("stop-failed", toLiveError(error, "LIVE_START_FAILED", "thread/realtime/stop failed"));
    }
    return { attempted: session.stopAttempted === true, acknowledged: session.stopAcknowledged === true };
  }

  async _abortSession(session, error) {
    if (this.session === session) this.session = null;
    session.gate.dispose(error);
    this.lastRealtimeStageSnapshot = session.gate.snapshot();
    await this._stopSession(session);
    await this.close();
    const child = this.child;
    const teardown = {
      stopAttempted: session.stopAttempted === true,
      stopAcknowledged: session.stopAcknowledged === true,
      appServerClosed: this.closed === true,
      childExited: this.exited === true || (child ? child.exitCode !== null || child.signalCode !== null : true),
      cwdRemoved: this.cwd ? !existsSync(this.cwd) : true,
    };
    error.detail.teardown = teardown;
    const suffix = `; teardown=stop:${teardown.stopAcknowledged ? "acked" : teardown.stopAttempted ? "sent" : "not-sent"},child:${teardown.childExited ? "exited" : "alive"},cwd:${teardown.cwdRemoved ? "removed" : "kept"}`;
    if (!error.message.includes("teardown=")) error.message += suffix;
    this.emit("realtime-teardown", {
      threadId: session.threadId,
      error: { code: error.code, message: this._mask(error.message) },
      stageSnapshot: this.lastRealtimeStageSnapshot,
      ...teardown,
    });
    return teardown;
  }

  _onStderr(chunk) {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (line.length === 0) continue;
      const masked = this._mask(line);
      this._stderrLines.push(masked);
      if (this._stderrLines.length > 200) this._stderrLines.shift();
      this.emit("stderr-line", masked);
    }
  }

  _onExit(code, signal, spawnError) {
    if (this._exitHandled) return;
    this._exitHandled = true;
    this.exited = true;
    const reason = spawnError ? `spawn failed (${spawnError.code ?? spawnError.message})` : `exited (${code ?? signal})`;
    const error = new LiveError("LIVE_UNAVAILABLE", `codex app-server ${reason}`, { code, signal });
    this._rejectPending(error);
    this.guard?.processExit(error);
    this.session?.gate.fail(error);
    this.emit("exit", { code, signal, error });
  }

  _rejectPending(error) {
    for (const [id, pending] of this._pending) {
      this._pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}
