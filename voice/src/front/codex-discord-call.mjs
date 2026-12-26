// allow: SIZE_OK - one Discord call lifecycle: admission, the LIVE start/open gate, generation-
// matched barge-in, verified teardown, and the single sticky local switch share one generation
// counter and one state machine; splitting them would duplicate ownership of that state.
//
// Korean Realtime V3 orchestrator (plan Todo 6). The call moves
// ADMIT -> LIVE_STARTING -> LIVE -> SWITCHING -> LOCAL, and any privacy/DAVE fault or LIVE_UNSAFE
// closes it immediately with no local fallback. A barge-in cuts only the matching playback
// generation (discordDuplex.stopPlayback(gen) + rtcClient.flushOutbound()); it never cancels body
// work and never sends the V3-unsupported remote truncate. LIVE_SIN_QUOTA and LIVE_UNAVAILABLE
// may switch to the local Korean pipeline exactly once, and only after rtcClient.close() and
// appServer.close() are both verified: no local model is created before that proof, and a failed
// teardown closes the call instead of falling back. Submitted/uncertain clientMessageIds are never
// resubmitted. Every adapter is injected so the offline tests never touch Discord, OpenAI, a body,
// or a GPU.
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FRAME_BYTES, FRAME_MS, rms } from "../core/pcm.mjs";
import { createBargeInGuard, normalizeNoiseGuardConfig } from "../core/noise-guard.mjs";
import { applySoftNoiseGate, createNeuralVad, normalizeNeuralVadConfig } from "../core/neural-vad.mjs";
import { safeCode, safeEnum, safeText, safeDetail } from "../core/log-safety.mjs";
import { resolveTtsConfig } from "../../tts/engine-config.mjs";
import { buildRealtimeStart } from "./codex-live-prompts.mjs";
import { SPEAKABLE_BYTES, STATUS_TEXT, buildStatusText, splitSpeakable } from "./live-status.mjs";
import {
  backoffDelayMs,
  buildRecoveryStatusContext,
  createPendingSpeechBuffer,
  normalizeReconnectConfig,
} from "./reconnect-policy.mjs";
import { createSpeechDrainQueue, normalizeSpeechDrainConfig } from "./speech-drain.mjs";
import { createTypingAutoMute, normalizeTypingMuteConfig } from "./typing-mute.mjs";
import { DEFAULT_ANNOUNCE_POLL_MS, createReportAnnounceWatcher } from "./report-watcher.mjs";
import { classifyVoiceText, createLaneProgressCoalescer, normalizeVoiceFilterConfig } from "./voice-filter.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VOICE_ROOT = resolve(HERE, "../..");

export const CALL_STATES = Object.freeze(["ADMIT", "LIVE_STARTING", "LIVE", "RECONNECTING", "SWITCHING", "LOCAL", "CLOSED"]);
export const CALL_CODES = Object.freeze([
  "CALL_BAD_CONFIG",
  "CALL_STATE",
  "CALL_TIMEOUT",
  "CALL_LIVE_START_FAILED",
  "CALL_TEARDOWN_UNVERIFIED",
  "CALL_LOCAL_FAILED",
  "CALL_CLOSED",
  "LIVE_SIN_QUOTA",
  "LIVE_UNAVAILABLE",
  "LIVE_UNSAFE",
  "PRIVACY_GATE_VIOLATION",
  "DAVE_DECRYPT_BLOCKED",
  "RECONNECTING",
  "RECONNECT_EXHAUSTED",
  "DISCORD_DISCONNECTED",
  "DAVE_RECONNECT_NOT_READY",
  "VAD_FALLBACK_HPF",
  "GPU_BUSY_GAME_ACTIVE",
  "WMI_QUERY_FAILED",
]);
/** Only a trusted Live quota or a lost Live lane may switch to the local pipeline. */
export const FALLBACK_TRIGGER_CODES = Object.freeze(["LIVE_SIN_QUOTA", "LIVE_UNAVAILABLE"]);
/** Privacy, DAVE, and backing-thread safety faults end the call; they never fall back. */
export const TERMINAL_FAULT_CODES = Object.freeze(["LIVE_UNSAFE", "PRIVACY_GATE_VIOLATION", "DAVE_DECRYPT_BLOCKED"]);
export const BARGE_IN_RMS = 0.04;
export const BACKCHANNEL_PATTERN = /^(?:응|어|음|예|네|그래|아|오|흠|알았어|알겠어|오케이|오키|굿|고마워|ㅇㅋ)[.!?\s]*$/u;
/** Terminal call-side delegation records kept for duplicate suppression; tombstones live in the handoff. */
const DELEGATED_TERMINAL_LIMIT = 128;
const DEFAULT_CLOSE_TIMEOUT_MS = 8_000;
export const DEFAULT_READY_TIMEOUT_MS = 45_000;
const PAUSE_CONFIRM_TIMEOUT_MS = 400;
const AGENT_INSTRUCTIONS_TIMEOUT_MS = 1_500;
const DEFAULT_OWNER_SPEECH_QUIET_MS = 600;
const LOCAL_USAGE_UNKNOWN = null;

const ALLOWED_TRANSITIONS = Object.freeze({
  ADMIT: Object.freeze(["LIVE_STARTING", "CLOSED"]),
  LIVE_STARTING: Object.freeze(["LIVE", "SWITCHING", "CLOSED"]),
  LIVE: Object.freeze(["RECONNECTING", "SWITCHING", "CLOSED"]),
  RECONNECTING: Object.freeze(["LIVE", "SWITCHING", "CLOSED"]),
  SWITCHING: Object.freeze(["LOCAL", "CLOSED"]),
  LOCAL: Object.freeze(["CLOSED"]),
  CLOSED: Object.freeze([]),
});

export class CallError extends Error {
  constructor(code, message, detail = {}, cause = undefined) {
    super(`${code}: ${message}`, cause === undefined ? undefined : { cause });
    this.name = "CallError";
    this.code = code;
    this.detail = detail;
  }

  toJSON() {
    return { name: this.name, code: this.code, message: this.message, detail: this.detail };
  }
}

function codeOf(error) {
  return typeof error?.code === "string" && error.code !== "" ? error.code : "CALL_LIVE_START_FAILED";
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

function requireText(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new CallError("CALL_BAD_CONFIG", `${name} must be a non-empty string`);
  }
  return value.trim();
}

function optionalFunction(value, name) {
  if (value !== undefined && typeof value !== "function") {
    throw new CallError("CALL_BAD_CONFIG", `${name} must be a function when provided`);
  }
  return value;
}

function requireFunction(value, name) {
  if (typeof value !== "function") throw new CallError("CALL_BAD_CONFIG", `${name} must be a function`);
  return value;
}

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new CallError("CALL_TIMEOUT", message)), timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (error) => {
        clearTimeout(timer);
        rejectPromise(error);
      },
    );
  });
}

function sleepWithClock(clock, ms, signal = null) {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolvePromise) => {
    let settled = false;
    let timer = null;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clock.clearTimeout(timer);
      timer = null;
      resolvePromise(false);
    };
    const onDone = () => {
      if (settled) return;
      settled = true;
      timer = null;
      signal?.removeEventListener?.("abort", onAbort);
      resolvePromise(true);
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    timer = clock.setTimeout(onDone, ms);
    timer?.unref?.();
  });
}

function withClockTimeout(clock, promise, timeoutMs, message, signal = null) {
  if (signal?.aborted) return Promise.reject(new CallError("CALL_CLOSED", "aborted"));
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const cleanup = () => {
      if (timer !== null) clock.clearTimeout(timer);
      timer = null;
      signal?.removeEventListener?.("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new CallError("CALL_CLOSED", "aborted"));
    };
    let timer = clock.setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new CallError("CALL_TIMEOUT", message));
    }, timeoutMs);
    timer?.unref?.();
    signal?.addEventListener?.("abort", onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolvePromise(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectPromise(error);
      },
    );
  });
}

function inferSpeakableDisposition(text) {
  const value = String(text ?? "").trim();
  if (value === STATUS_TEXT.completed || value.startsWith(`${STATUS_TEXT.completed} `)) return "completed";
  if (value === STATUS_TEXT.failed) return "failed";
  if (value === STATUS_TEXT.outcome_unknown) return "outcome_unknown";
  if (value === STATUS_TEXT.progress) return "progress";
  if (value === STATUS_TEXT.body_wait) return "body_wait";
  if (value === STATUS_TEXT.running) return "running";
  if (value === STATUS_TEXT.accepted) return "accepted";
  if (value === STATUS_TEXT.queued) return "queued";
  if (value === STATUS_TEXT.held) return "held";
  if (value === STATUS_TEXT.body_busy) return "body_busy";
  if (value === STATUS_TEXT.body_paused) return "body_paused";
  if (value === STATUS_TEXT.input_refused) return "input_refused";
  if (value === STATUS_TEXT.ask_again) return "ask_again";
  if (value === STATUS_TEXT.cancelled) return "cancelled";
  if (value === STATUS_TEXT.session_busy) return "session_busy";
  if (value === STATUS_TEXT.held_draft) return "held_draft";
  if (value === STATUS_TEXT.turn_conflict) return "turn_conflict";
  if (value === STATUS_TEXT.connect_failed) return "connect_failed";
  return "completed";
}

function extractFrameText(event) {
  const content = event?.content;
  if (Array.isArray(content)) {
    const first = content.find((entry) => typeof entry?.text === "string");
    if (first) return first.text;
  }
  return typeof event?.text === "string" ? event.text : "";
}

function verifyRtcClosed(rtc, result) {
  if (rtc === null) return true;
  if (result?.closed === true || result?.code === "RTC_PEER_CLOSED") return true;
  return rtc?.closed === true;
}

function verifyAppServerClosed(appServer) {
  return appServer === null || appServer?.closed === true;
}

function summarizeLocalResult(result) {
  if (result === null || typeof result !== "object") return { status: LOCAL_USAGE_UNKNOWN, code: null };
  const playback = result.playback ?? {};
  const audioDurationMs = Number.isFinite(playback.playbackDurationMs)
    ? playback.playbackDurationMs
    : Number.isFinite(result.reply?.playbackDurationMs) ? result.reply.playbackDurationMs : 0;
  return {
    status: typeof result.status === "string" ? result.status : LOCAL_USAGE_UNKNOWN,
    code: typeof result.code === "string" ? result.code : null,
    message: typeof result.message === "string" ? result.message : null,
    audioDurationMs,
  };
}

/**
 * Build one Korean Realtime V3 Discord call. `call` is the owner configuration, `adapters` the
 * injected media/broker/body/pipeline seams, and `fallback` the local TTS selection.
 */
export function createCodexDiscordCall({ call, adapters = {}, fallback = {}, log = null, timeouts = {} } = {}) {
  if (call === null || typeof call !== "object") throw new CallError("CALL_BAD_CONFIG", "call config is required");
  const config = Object.freeze({
    bodySession: requireText(call.bodySession, "bodySession"),
    guildId: requireText(call.guildId, "guildId"),
    channelId: requireText(call.channelId, "channelId"),
    ownerId: requireText(call.ownerId, "ownerId"),
    confirmChannelId: typeof call.confirmChannelId === "string" ? call.confirmChannelId.trim() : "",
    voice: typeof call.voice === "string" && call.voice.trim() !== "" ? call.voice.trim() : null,
    codexAgentModel: typeof call.codexAgentModel === "string" && call.codexAgentModel.trim() !== ""
      ? call.codexAgentModel.trim()
      : null,
    agentInstructions: typeof call.agentInstructions === "string" ? call.agentInstructions : null,
    idleTimeoutMs: Number.isInteger(call.idleTimeoutMs) && call.idleTimeoutMs > 0 ? call.idleTimeoutMs : null,
  });
  let noiseGuardConfig;
  let speechDrainConfig;
  let reconnectConfig;
  let neuralVadConfig;
  let voiceFilterConfig;
  let typingMuteConfig;
  let tailPaddingMs = 0;
  let reportAnnounceFile = null;
  let reportAnnouncePollMs = DEFAULT_ANNOUNCE_POLL_MS;
  let ownerSpeechQuietMs = DEFAULT_OWNER_SPEECH_QUIET_MS;
  try {
    noiseGuardConfig = normalizeNoiseGuardConfig(call.noiseGuard);
    reconnectConfig = normalizeReconnectConfig(call.reconnect);
    neuralVadConfig = normalizeNeuralVadConfig(call.neuralVad);
    voiceFilterConfig = normalizeVoiceFilterConfig(call.voiceFilter);
    typingMuteConfig = normalizeTypingMuteConfig(call.typingMute);
    if (call.reportAnnounceFile !== undefined && call.reportAnnounceFile !== null) {
      if (typeof call.reportAnnounceFile !== "string" || call.reportAnnounceFile.trim() === "") {
        throw new TypeError("call.reportAnnounceFile must be a non-empty string when provided");
      }
      reportAnnounceFile = call.reportAnnounceFile.trim();
    }
    if (call.reportAnnouncePollMs !== undefined) {
      if (typeof call.reportAnnouncePollMs !== "number" || !Number.isFinite(call.reportAnnouncePollMs) || call.reportAnnouncePollMs <= 0) {
        throw new TypeError("call.reportAnnouncePollMs must be a positive finite number");
      }
      reportAnnouncePollMs = call.reportAnnouncePollMs;
    }
    if (call.ownerSpeechQuietMs !== undefined) {
      if (typeof call.ownerSpeechQuietMs !== "number" || !Number.isFinite(call.ownerSpeechQuietMs) || call.ownerSpeechQuietMs < 0) {
        throw new TypeError("call.ownerSpeechQuietMs must be a non-negative finite number");
      }
      ownerSpeechQuietMs = call.ownerSpeechQuietMs;
    }
    if (call.tailPaddingMs !== undefined) {
      if (typeof call.tailPaddingMs !== "number" || !Number.isFinite(call.tailPaddingMs) || call.tailPaddingMs < 0) {
        throw new TypeError("call.tailPaddingMs must be a non-negative finite number");
      }
      tailPaddingMs = call.tailPaddingMs;
    }
    const mergedDrain = call.speechDrain === undefined || call.speechDrain === null || typeof call.speechDrain === "boolean"
      ? (timeouts.playbackDrainMs !== undefined || timeouts.playbackStartGraceMs !== undefined
        ? {
          enabled: call.speechDrain === true,
          ...(timeouts.playbackDrainMs !== undefined ? { drainTimeoutMs: timeouts.playbackDrainMs } : {}),
          ...(timeouts.playbackStartGraceMs !== undefined ? { startGraceMs: timeouts.playbackStartGraceMs } : {}),
        }
        : call.speechDrain)
      : {
        ...call.speechDrain,
        ...(timeouts.playbackDrainMs !== undefined && call.speechDrain.drainTimeoutMs === undefined
          ? { drainTimeoutMs: timeouts.playbackDrainMs }
          : {}),
        ...(timeouts.playbackStartGraceMs !== undefined && call.speechDrain.startGraceMs === undefined
          ? { startGraceMs: timeouts.playbackStartGraceMs }
          : {}),
      };
    speechDrainConfig = normalizeSpeechDrainConfig(mergedDrain);
  } catch (error) {
    throw new CallError("CALL_BAD_CONFIG", messageOf(error));
  }
  const fallbackConfig = Object.freeze({
    voiceDir: typeof fallback.voiceDir === "string" && fallback.voiceDir !== "" ? fallback.voiceDir : VOICE_ROOT,
    engine: typeof fallback.engine === "string" && fallback.engine !== "" ? fallback.engine : null,
    style: typeof fallback.style === "string" && fallback.style !== "" ? fallback.style : null,
    configPath: typeof fallback.configPath === "string" ? fallback.configPath : null,
    env: fallback.env ?? process.env,
  });
  const timing = Object.freeze({
    closeMs: Number.isFinite(timeouts.closeMs) && timeouts.closeMs > 0 ? timeouts.closeMs : DEFAULT_CLOSE_TIMEOUT_MS,
    readyMs: Number.isFinite(timeouts.readyMs) && timeouts.readyMs > 0 ? timeouts.readyMs : DEFAULT_READY_TIMEOUT_MS,
    stateMs: Number.isFinite(timeouts.stateMs) && timeouts.stateMs > 0 ? timeouts.stateMs : DEFAULT_READY_TIMEOUT_MS,
  });

  const openDuplex = requireFunction(adapters.openDuplex, "adapters.openDuplex");
  const createAppServer = requireFunction(adapters.createAppServer, "adapters.createAppServer");
  const createRtcClient = requireFunction(adapters.createRtcClient, "adapters.createRtcClient");
  const connectBody = requireFunction(adapters.connectBody, "adapters.connectBody");
  const handoffFactory = optionalFunction(adapters.handoffFactory, "adapters.handoffFactory");
  const createStack = optionalFunction(adapters.createStack, "adapters.createStack");
  const runLocalPipeline = optionalFunction(adapters.runLocalPipeline, "adapters.runLocalPipeline");
  const buildLocalDeps = optionalFunction(adapters.buildLocalDeps, "adapters.buildLocalDeps");
  const playTestTone = optionalFunction(adapters.playTestTone, "adapters.playTestTone");
  const postNotice = optionalFunction(adapters.postNotice, "adapters.postNotice");
  const speakNotice = optionalFunction(adapters.speakNotice, "adapters.speakNotice");
  const appendText = optionalFunction(adapters.appendText, "adapters.appendText");
  const createVadScorer = optionalFunction(adapters.createVadScorer, "adapters.createVadScorer");
  const resolveAgentInstructions = optionalFunction(adapters.resolveAgentInstructions, "adapters.resolveAgentInstructions");
  const schemaCapabilities = call.schemaCapabilities ?? null;
  const audioPreferences = call.audioPreferences ?? null;
  const allowedTypingChannels = Array.isArray(call.typingChannelIds) && call.typingChannelIds.length > 0
    ? call.typingChannelIds
    : (typeof call.typingChannelId === "string" && call.typingChannelId.trim() !== ""
      ? [call.typingChannelId.trim()]
      : (config.confirmChannelId !== "" ? [config.confirmChannelId] : []));
  const localIo = adapters.localIo ?? null;
  if (localIo !== null && typeof localIo !== "object") throw new CallError("CALL_BAD_CONFIG", "adapters.localIo must be an object");
  // One clock for utterance timestamps and every handoff timer; tests inject a fake clock.
  const clock = adapters.clock ?? { now: Date.now, setTimeout, clearTimeout };
  if (clock === null || typeof clock !== "object"
    || typeof clock.now !== "function"
    || typeof clock.setTimeout !== "function"
    || typeof clock.clearTimeout !== "function") {
    throw new CallError("CALL_BAD_CONFIG", "adapters.clock must expose now(), setTimeout(), and clearTimeout()");
  }
  const bargeInGuard = createBargeInGuard(noiseGuardConfig);
  const speechDrain = createSpeechDrainQueue({ clock, config: speechDrainConfig });

  const line = typeof log?.line === "function" ? (message) => log.line(message) : () => {};
  const fail = typeof log?.fail === "function" ? (message) => log.fail(message) : () => {};
  const failLine = (code, message) => fail(`${safeCode(code, "CALL_INTERNAL")}: ${safeText(message)}`);
  const logAdapter = { line, fail };
  const stageSnapshotsLogged = new WeakSet();
  let lastStageSnapshot = null;
  let lastFailureDetail = null;
  let reportPeerStage = null;
  let reportChannelStage = null;

  /** One ops-log line per realtime marker; the event and onStage copies share the snapshot. */
  function recordRealtimeStage(payload, source) {
    const snapshot = payload?.snapshot;
    if (snapshot !== null && typeof snapshot === "object") {
      if (stageSnapshotsLogged.has(snapshot)) return;
      stageSnapshotsLogged.add(snapshot);
      lastStageSnapshot = snapshot;
    }
    const stage = typeof payload?.stage === "string" ? payload.stage : "unknown";
    const records = Array.isArray(snapshot?.stages) ? snapshot.stages : [];
    const record = records.at(-1) ?? null;
    const at = stage === "failed"
      ? (snapshot?.now ?? new Date().toISOString())
      : (record?.at ?? snapshot?.now ?? new Date().toISOString());
    const elapsedMs = stage === "failed" && Number.isFinite(snapshot?.elapsedMs)
      ? snapshot.elapsedMs
      : (Number.isFinite(record?.elapsedMs)
        ? record.elapsedMs
        : (Number.isFinite(snapshot?.elapsedMs) ? snapshot.elapsedMs : null));
    const sincePreviousMs = Number.isFinite(record?.sincePreviousMs) ? record.sincePreviousMs : null;
    const last = snapshot?.lastCompletedStage ?? "none";
    const pending = Array.isArray(snapshot?.pendingStages) && snapshot.pendingStages.length > 0
      ? snapshot.pendingStages.join(",")
      : "none";
    line(`realtime-stage stage=${stage} at=${at} elapsedMs=${elapsedMs ?? "unknown"} sincePreviousMs=${sincePreviousMs ?? "unknown"} last=${last} pending=${pending} source=${source}`);
  }

  function currentStageSnapshot() {
    try {
      const snapshot = appServer?.realtimeStageSnapshot?.();
      if (snapshot !== null && typeof snapshot === "object") return snapshot;
    } catch (error) { // no-excuse-ok: catch - stage evidence must never replace the start failure.
      events.emit("stage-snapshot-error", { code: codeOf(error), message: messageOf(error) });
    }
    return lastStageSnapshot;
  }

  /** Full stage + teardown context for a start failure; includes the broker's error detail. */
  function stageFailureDetail(error) {
    const stageSnapshot = currentStageSnapshot() ?? (error?.detail?.stageSnapshot ?? null);
    const detail = { ...(error?.detail ?? {}) };
    if (stageSnapshot !== null) {
      detail.stageSnapshot = stageSnapshot;
      detail.lastCompletedStage ??= stageSnapshot.lastCompletedStage ?? null;
      detail.pendingStage ??= stageSnapshot.pendingStage ?? null;
      detail.pendingStages ??= stageSnapshot.pendingStages ?? [];
    }
    if (error?.detail?.teardown !== undefined) detail.teardown = error.detail.teardown;
    return Object.keys(detail).length > 0 ? detail : null;
  }

  function logStageFailure(context, code, message, detail) {
    if (detail === null) return;
    const contexts = new Set(["onStage", "event", "start", "media", "start-failure"]);
    const safe = {
      context: safeEnum(context, contexts, "stage"),
      code: safeCode(code),
      message: safeText(message),
      detail: safeDetail(detail),
    };
    fail(`realtime-stage-failure: ${JSON.stringify(safe)}`);
  }

  const events = new EventEmitter();
  const listeners = [];
  const liveTransportListeners = [];
  const clientListeners = [];
  const epoch = randomUUID();
  const pendingSpeechBuffer = createPendingSpeechBuffer({ maxItems: 16 });
  const delegationEpochs = new Map();
  const typingAutoMute = createTypingAutoMute({
    config: typingMuteConfig,
    clock,
    ownerId: config.ownerId,
    guildId: config.guildId,
    allowedChannelIds: allowedTypingChannels,
  });
  const stats = {
    delegations: 0,
    deliveries: 0,
    handledLocally: 0,
    duplicatesIgnored: 0,
    aliases: 0,
    queueRejections: 0,
    completions: 0,
    statuses: {},
    bargeIns: 0,
    bargeInPauses: 0,
    bargeInResumes: 0,
    bargeInConfirmedCuts: 0,
    playbackFinishes: 0,
    resubmissions: 0,
    localModelLoads: 0,
    testTones: 0,
    notices: 0,
    laneNotices: 0,
    reportAnnounceDelivered: 0,
    reportAnnounceSuppressed: 0,
    typingMuteDrops: 0,
    typingMuteHolds: 0,
    typingMuteFlushes: 0,
    backingSettlements: 0,
    backingSettlementReuses: 0,
    backingGuardRefusals: 0,
    backingGuardFailClosed: 0,
    reconnects: 0,
    reconnectAttempts: 0,
    reconnectSuccesses: 0,
    reconnectFlushes: 0,
  };
  const delegated = new Map();
  const submittedClientMessageIds = new Set();
  const waits = new Set();

  let state = "ADMIT";
  let started = false;
  let closing = false;
  let closePromise = null;
  let duplex = null;
  let appServer = null;
  let rtc = null;
  let handoff = null;
  let stack = null;
  let vadScorer = null;
  let neuralVad = null;
  let vadMode = "hpf_only";
  let vadModeReason = neuralVadConfig.enabled ? "uninitialized" : "disabled";
  let lastSoftGain = 1;
  let threadInfo = null;
  let realtimeInfo = null;
  let stopReason = null;
  let lastError = null;
  let liveEpoch = 0;
  let liveToken = 0;
  let playbackGen = 0;
  let responseGen = 0;
  let activeGen = null;
  let playbackActive = false;
  let acceptOutbound = false;
  let bargeInInFlight = false;
  let pauseActive = false;
  let pausedGen = null;
  let pauseConfirmTimer = null;
  let ownerSpeechActiveUntil = 0;
  let reportWatcher = null;
  let reportAbort = new AbortController();
  let fallbackLatched = false;
  let fallbackPromise = null;
  let fallbackResult = null;
  let localDegraded = null;
  let localRunCount = 0;
  let localEngine = null;
  let backingSettlementTurnId = null;
  /** Serial lane for the per-job backing proof; two sessions never confirm concurrently. */
  let guardLane = Promise.resolve();
  let unsafeSettlePromise = null;
  let reconnectPromise = null;
  let activeReconnect = null;
  let postRecoveryFlushTimer = null;
  let postRecoveryNoticeQueue = [];
  let postRecoveryFlushPending = false;
  let postRecoverySameSessionPending = false;
  let lastRecoveryStatusContext = "";

  function on(emitter, event, handler) {
    if (typeof emitter?.on !== "function") return;
    emitter.on(event, handler);
    listeners.push([emitter, event, handler]);
  }

  function onLiveTransport(emitter, event, handler) {
    if (typeof emitter?.on !== "function") return;
    emitter.on(event, handler);
    liveTransportListeners.push([emitter, event, handler]);
  }

  function onClient(emitter, event, handler) {
    if (typeof emitter?.on !== "function") return;
    emitter.on(event, handler);
    clientListeners.push([emitter, event, handler]);
  }

  function detachClientListeners() {
    for (const [emitter, event, handler] of clientListeners.splice(0)) emitter.off?.(event, handler);
  }

  function detachLiveTransportListeners() {
    for (const [emitter, event, handler] of liveTransportListeners.splice(0)) emitter.off?.(event, handler);
  }

  function detachListeners() {
    detachClientListeners();
    detachLiveTransportListeners();
    for (const [emitter, event, handler] of listeners.splice(0)) emitter.off?.(event, handler);
  }

  const laneProgressCoalescer = createLaneProgressCoalescer({
    clock,
    config: voiceFilterConfig,
    onEmit: (payload) => {
      void deliverFilteredNotice({
        delegationItemId: payload.items?.[0]?.id ?? `lane-${clock.now()}`,
        kind: payload.kind || "progress",
        text: payload.text,
        priority: payload.priority,
        bypassTypingMute: payload.bypassTypingMute === true,
        source: "lane_progress",
      }).catch((error) => {
        events.emit("notice-error", { code: codeOf(error), message: messageOf(error) });
      });
    },
  });

  function settleWaiters(next) {
    for (const waiter of [...waits]) {
      if (next === null) {
        clears(waiter);
        waits.delete(waiter);
        waiter.reject(new CallError("CALL_STATE", `call closed before reaching ${waiter.target}`, { state }));
        continue;
      }
      if (waiter.target !== next) continue;
      clears(waiter);
      waits.delete(waiter);
      waiter.resolve(snapshot());
    }
  }

  function clears(waiter) {
    if (waiter.timer !== null) clearTimeout(waiter.timer);
    waiter.timer = null;
  }

  function snapshot() {
    const liveQueue = handoffQueue();
    return {
      state,
      code: lastError?.code ?? null,
      reason: lastError?.message ?? null,
      started,
      fallbackLatched,
      localRunCount,
      engine: localEngine,
      degraded: localDegraded,
      fallback: fallbackResult,
      live: {
        epoch: liveEpoch,
        threadId: threadInfo?.threadId ?? null,
        realtimeSessionId: realtimeInfo?.realtimeSessionId ?? null,
      },
      playback: { gen: playbackGen, active: playbackActive, activeGen, paused: pauseActive, pausedGen },
      reconnect: {
        enabled: reconnectConfig.enabled,
        active: reconnectPromise !== null,
        attempts: activeReconnect?.attempts ?? 0,
        pendingSpeech: pendingSpeechBuffer.size,
        bufferStats: pendingSpeechBuffer.stats(),
        lastStatusContext: lastRecoveryStatusContext,
      },
      noiseGuard: bargeInGuard.snapshot(),
      speechDrain: speechDrain.snapshot(),
      vad: {
        enabled: neuralVadConfig.enabled,
        mode: vadMode,
        reason: vadModeReason,
        ...(neuralVad !== null
          ? neuralVad.snapshot(clock.now())
          : { available: false, degraded: neuralVadConfig.enabled, stale: false, speaking: false, probability: null, softGain: 1 }),
      },
      voiceFilter: {
        enabled: voiceFilterConfig.enabled,
        ...laneProgressCoalescer.snapshot(),
      },
      typingMute: typingAutoMute.snapshot(),
      reportAnnounce: {
        enabled: reportAnnounceFile !== null,
        filePath: reportAnnounceFile,
        active: reportWatcher !== null && !reportWatcher.snapshot().stopped,
        ...(reportWatcher !== null ? reportWatcher.snapshot() : { hasTimer: false, hasWatcher: false }),
      },
      queueDepth: liveQueue.queueDepth,
      activeJob: liveQueue.activeJob,
      stats: {
        ...stats,
        statuses: { ...stats.statuses },
        submittedClientMessageIds: [...submittedClientMessageIds],
      },
      delegated: [...delegated.entries()].map(([key, record]) => ({
        key,
        disposition: record.disposition,
        clientMessageId: record.clientMessageId,
        ...(record.code ? { code: record.code } : {}),
      })),
      stopReason: stopReason === null ? null : {
        code: stopReason.code,
        reason: stopReason.reason,
        ...(stopReason.detail ? { detail: stopReason.detail } : {}),
      },
    };
  }

  function transition(next, detail = {}) {
    if (state === next) return;
    const allowed = ALLOWED_TRANSITIONS[state] ?? [];
    if (!allowed.includes(next)) {
      throw new CallError("CALL_STATE", `illegal transition ${state} -> ${next}`, { from: state, to: next });
    }
    const from = state;
    state = next;
    line(`call: ${from} -> ${next}${detail.code ? ` code=${safeCode(detail.code)}` : ""}`);
    events.emit("state", { from, to: next, ...detail });
    settleWaiters(next);
    if (next === "CLOSED") settleWaiters(null);
  }

  function waitForState(target, { timeoutMs = timing.stateMs } = {}) {
    if (!CALL_STATES.includes(target)) {
      return Promise.reject(new CallError("CALL_BAD_CONFIG", `unknown call state ${String(target)}`));
    }
    if (state === target) return Promise.resolve(snapshot());
    if (state === "CLOSED") {
      return Promise.reject(new CallError("CALL_STATE", `call is already closed, not ${target}`, { state }));
    }
    return new Promise((resolveWait, rejectWait) => {
      const waiter = { target, resolve: resolveWait, reject: rejectWait, timer: null };
      // `timeoutMs: null` waits until the call settles; a live call must not be closed by a
      // caller-side deadline (the CLI holds the call until Ctrl+C/signal/error/leave).
      if (timeoutMs !== null) {
        waiter.timer = setTimeout(() => {
          clears(waiter);
          waits.delete(waiter);
          rejectWait(new CallError("CALL_TIMEOUT", `call did not reach ${target} within ${timeoutMs}ms`, { state }));
        }, timeoutMs);
      }
      waits.add(waiter);
    });
  }

  function clearPauseTimer() {
    if (pauseConfirmTimer !== null) {
      clock.clearTimeout(pauseConfirmTimer);
      pauseConfirmTimer = null;
    }
  }

  function clearPauseState() {
    clearPauseTimer();
    pauseActive = false;
    pausedGen = null;
  }

  function cancelPostRecoveryFlush() {
    if (postRecoveryFlushTimer !== null) {
      clock.clearTimeout(postRecoveryFlushTimer);
      postRecoveryFlushTimer = null;
    }
    postRecoveryFlushPending = false;
    postRecoverySameSessionPending = false;
    postRecoveryNoticeQueue = [];
  }

  function cancelReconnectSync(reason = "cancelled") {
    cancelPostRecoveryFlush();
    clearPauseState();
    const ctx = activeReconnect;
    if (ctx !== null && !ctx.abortController.signal.aborted) {
      ctx.cancelReason = reason;
      ctx.abortController.abort();
    }
  }

  function emitReadOnlyNotice(notice) {
    events.emit("notice", notice);
    if (speakNotice !== undefined) {
      void Promise.resolve(speakNotice(notice)).catch((error) => {
        events.emit("notice-error", { code: codeOf(error), message: messageOf(error) });
      });
    }
  }

  function setVadMode(nextMode, reason) {
    if (vadMode === nextMode && vadModeReason === reason) return;
    vadMode = nextMode;
    vadModeReason = reason;
    const code = nextMode === "hpf_only" && neuralVadConfig.enabled ? "VAD_FALLBACK_HPF" : null;
    if (code !== null) {
      line(`call: vad-mode=${nextMode} code=${safeCode(code)} reason=${safeText(reason)}`);
    }
    events.emit("vad-mode", { mode: nextMode, reason, code });
  }

  async function initNeuralVad() {
    if (!neuralVadConfig.enabled) {
      vadMode = "hpf_only";
      vadModeReason = "disabled";
      return;
    }
    if (createVadScorer === undefined) {
      neuralVad = createNeuralVad({ config: neuralVadConfig, scorer: null, clock });
      setVadMode("hpf_only", "scorer_missing");
      return;
    }
    let resolvedScorer = null;
    try {
      resolvedScorer = await createVadScorer();
    } catch {
      /* fail-open: neural VAD falls back to HPF-only when scorer startup fails */ // no-excuse-ok: catch
      resolvedScorer = null;
    }
    if (closing || state === "CLOSED") {
      if (resolvedScorer !== null && typeof resolvedScorer.close === "function") {
        try {
          await resolvedScorer.close();
        } catch (error) { // no-excuse-ok: catch - scorer close must not block teardown.
          events.emit("teardown-error", { target: "vad", code: codeOf(error), message: messageOf(error) });
        }
      }
      return;
    }
    vadScorer = resolvedScorer;
    neuralVad = createNeuralVad({ config: neuralVadConfig, scorer: vadScorer, clock });
    neuralVad.on("degraded", ({ reason }) => setVadMode("hpf_only", reason ?? "degraded"));
    const initialSnap = neuralVad.snapshot(clock.now());
    if (initialSnap.available) {
      setVadMode("neural_vad", "ready");
    } else {
      setVadMode("hpf_only", initialSnap.degradedReason ?? vadScorer?.reason ?? "unavailable");
    }
  }

  async function closeNeuralVad() {
    const vad = neuralVad;
    const scorer = vadScorer;
    neuralVad = null;
    vadScorer = null;
    lastSoftGain = 1;
    if (vad !== null) {
      try {
        await vad.close();
      } catch (error) { // no-excuse-ok: catch - scorer close must not block teardown.
        events.emit("teardown-error", { target: "vad", code: codeOf(error), message: messageOf(error) });
      }
      return;
    }
    if (scorer !== null && typeof scorer.close === "function") {
      try {
        await scorer.close();
      } catch (error) { // no-excuse-ok: catch - scorer close must not block teardown.
        events.emit("teardown-error", { target: "vad", code: codeOf(error), message: messageOf(error) });
      }
    }
  }

  function noteOwnerSpeechActivity(nowMs = clock.now()) {
    ownerSpeechActiveUntil = Math.max(ownerSpeechActiveUntil, nowMs + ownerSpeechQuietMs);
  }

  function startReportWatcher() {
    if (reportAnnounceFile === null || reportWatcher !== null || closing) return;
    reportAbort = new AbortController();
    reportWatcher = createReportAnnounceWatcher({
      filePath: reportAnnounceFile,
      pollIntervalMs: reportAnnouncePollMs,
      onAnnouncement: (entry) => announceReport(entry),
      onError: (error) => {
        events.emit("report-watcher-error", { code: codeOf(error), message: messageOf(error) });
      },
    });
  }

  function stopReportWatcher() {
    if (!reportAbort.signal.aborted) reportAbort.abort();
    if (reportWatcher !== null) {
      const handle = reportWatcher;
      reportWatcher = null;
      try {
        handle.stop();
      } catch (error) { // no-excuse-ok: catch - watcher stop must not block teardown.
        events.emit("teardown-error", { target: "reportWatcher", code: codeOf(error), message: messageOf(error) });
      }
    }
  }

  async function waitForOwnerQuietAndDrain() {
    const deadline = clock.now() + speechDrainConfig.drainTimeoutMs;
    while (state === "LIVE" && !closing && !reportAbort.signal.aborted) {
      if (playbackActive) {
        await speechDrain.waitForDrain({ expectPlayback: true });
        if (state !== "LIVE" || closing || reportAbort.signal.aborted) return false;
      }
      const now = clock.now();
      const quietRemaining = ownerSpeechActiveUntil - now;
      const ownerBusy = pauseActive || bargeInInFlight || quietRemaining > 0;
      if (!ownerBusy) return true;
      const budget = deadline - now;
      if (budget <= 0) return true;
      const stepMs = quietRemaining > 0 ? Math.min(quietRemaining, budget) : Math.min(50, budget);
      const ok = await sleepWithClock(clock, stepMs, reportAbort.signal);
      if (!ok) return false;
    }
    return false;
  }

  async function deliverNoticeOut(notice) {
    if (state !== "LIVE" || closing) return false;
    if (notice.source === "report_announce") {
      const ready = await waitForOwnerQuietAndDrain();
      if (!ready) {
        if (state === "RECONNECTING" && !closing) {
          try {
            await pendingSpeechBuffer.enqueue({
              delegationItemId: notice.delegationItemId,
              disposition: notice.kind,
              text: notice.text,
              frame: { type: "lane_progress", notice, _originEpoch: liveEpoch },
            });
            return true;
          } catch (error) { // no-excuse-ok: catch - reconnect buffer overflow must not crash report delivery.
            events.emit("notice-error", { code: codeOf(error), message: messageOf(error) });
          }
        }
        return false;
      }
    } else {
      await speechDrain.waitForDrain({ expectPlayback: true });
    }
    if (state !== "LIVE" || closing) return false;
    emitReadOnlyNotice(notice);
    if (appendText !== undefined && typeof notice.text === "string" && notice.text !== "") {
      try {
        await appendText(notice.text, notice);
      } catch (error) { // no-excuse-ok: catch - text append failure must not crash call.
        events.emit("notice-error", { code: codeOf(error), message: messageOf(error) });
      }
    }
    stats.laneNotices += 1;
    return true;
  }

  async function deliverFilteredNotice(item) {
    if (closing || state === "CLOSED" || state === "SWITCHING" || state === "LOCAL") {
      return { delivered: false, reason: "not_live" };
    }
    const kind = typeof item.kind === "string" && item.kind !== "" ? item.kind : "progress";
    const notice = {
      kind,
      delegationItemId: item.delegationItemId ?? `lane-${clock.now()}`,
      text: item.text ?? "",
      priority: item.priority ?? "routine",
      bypassTypingMute: item.bypassTypingMute === true,
      source: item.source ?? "lane_progress",
      readOnly: true,
    };
    if (typingMuteConfig.enabled) {
      const verdict = typingAutoMute.evaluateOutbound(notice);
      if (verdict.decision === "DROP") {
        stats.typingMuteDrops += 1;
        return { delivered: false, dropped: true, reason: verdict.reason };
      }
      if (verdict.decision === "HOLD") {
        stats.typingMuteHolds += 1;
        return { delivered: false, held: true, reason: verdict.reason };
      }
    }
    if (state === "RECONNECTING") {
      try {
        await pendingSpeechBuffer.enqueue({
          delegationItemId: notice.delegationItemId,
          disposition: kind,
          text: notice.text,
          frame: { type: "lane_progress", notice, _originEpoch: liveEpoch },
        });
        return { delivered: true, buffered: true };
      } catch (error) { // no-excuse-ok: catch - reconnect abort/overflow must not crash lane delivery.
        events.emit("notice-error", { code: codeOf(error), message: messageOf(error) });
        return { delivered: false, reason: codeOf(error) };
      }
    }
    if (state !== "LIVE") return { delivered: false, reason: "not_live" };
    const delivered = await deliverNoticeOut(notice);
    return { delivered };
  }

  async function deliverHeldItem(item) {
    if (state !== "LIVE" || closing) return;
    if (item.fromHandoff === true && item.frame) {
      await speechDrain.waitForDrain({ expectPlayback: true });
      if (state !== "LIVE" || closing) return;
      const originEpoch = delegationEpochs.get(item.delegationItemId) ?? liveEpoch;
      if (originEpoch === liveEpoch && rtc !== null) {
        try {
          await rtc.sendEvent(item.frame);
        } catch (error) { // no-excuse-ok: catch - flushed handoff speech failure must not crash call.
          events.emit("notice-error", { code: codeOf(error), message: messageOf(error) });
        }
        return;
      }
      emitReadOnlyNotice({
        kind: item.kind || "completed",
        delegationItemId: item.delegationItemId,
        text: item.text ?? "",
        readOnly: true,
      });
      return;
    }
    await deliverNoticeOut({
      kind: item.kind || "completed",
      delegationItemId: item.delegationItemId ?? `held-${clock.now()}`,
      text: item.text ?? "",
      priority: item.priority ?? "critical",
      bypassTypingMute: true,
      source: item.source ?? "typing_hold_flush",
      readOnly: true,
    });
  }

  function handleOwnerSpoke(source) {
    if (!typingMuteConfig.enabled || state !== "LIVE" || closing) return;
    const wasMuted = typingAutoMute.snapshot().typingActive;
    const flushed = typingAutoMute.noteOwnerSpoke();
    if (flushed.length > 0) stats.typingMuteFlushes += flushed.length;
    if (wasMuted || flushed.length > 0) {
      events.emit("typing-mute", { active: false, source, flushedCount: flushed.length });
    }
    for (const item of flushed) {
      void deliverHeldItem(item).catch((error) => {
        events.emit("notice-error", { code: codeOf(error), message: messageOf(error) });
      });
    }
  }

  function reportLaneProgress(update) {
    if (closing || state === "CLOSED" || state === "SWITCHING" || state === "LOCAL") {
      return { queued: false, suppressed: true, reason: "not_live" };
    }
    if (update !== null && typeof update === "object" && !Array.isArray(update)) {
      const rawKind = typeof update.kind === "string" ? update.kind.trim().toLowerCase() : "";
      if (rawKind === "confirm" || rawKind.startsWith("confirm_")) {
        const rawText = typeof update.text === "string" ? update.text : (typeof update.summary === "string" ? update.summary : "");
        const classified = classifyVoiceText(rawText, { kind: "decision_required", source: update.source ?? "lane_progress", screenAvailable: false });
        if (!classified.speak) return { queued: false, suppressed: true, reason: classified.reason };
        const text = splitSpeakable(classified.text, SPEAKABLE_BYTES)[0] ?? "";
        if (text === "") return { queued: false, suppressed: true, reason: "empty" };
        void deliverFilteredNotice({
          delegationItemId: typeof update.id === "string" && update.id !== "" ? update.id : `lane-${clock.now()}`,
          kind: "confirm",
          text,
          priority: "critical",
          bypassTypingMute: true,
          source: "lane_progress",
        }).catch((error) => {
          events.emit("notice-error", { code: codeOf(error), message: messageOf(error) });
        });
        return { queued: false, emitted: true, immediate: true, payload: { text, kind: "confirm", priority: "critical", bypassTypingMute: true } };
      }
    }
    return laneProgressCoalescer.enqueue(update);
  }

  async function announceReport(entry) {
    if (closing || state === "CLOSED" || state === "SWITCHING" || state === "LOCAL" || state === "ADMIT" || state === "LIVE_STARTING") {
      return { delivered: false, reason: "not_live" };
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      stats.reportAnnounceSuppressed += 1;
      return { delivered: false, suppressed: true, reason: "invalid_entry" };
    }
    const rawText = typeof entry.text === "string" ? entry.text : "";
    const kind = typeof entry.kind === "string" && entry.kind.trim() !== ""
      ? entry.kind.trim().toLowerCase()
      : "periodic_report";
    const id = typeof entry.id === "string" && entry.id.trim() !== ""
      ? entry.id.trim()
      : `report-${clock.now()}`;
    const classified = classifyVoiceText(rawText, { kind, source: "report_announce", screenAvailable: false });
    if (!classified.speak) {
      stats.reportAnnounceSuppressed += 1;
      events.emit("report-announced", { id, kind, delivered: false, suppressed: true, reason: classified.reason });
      return { delivered: false, suppressed: true, reason: classified.reason };
    }
    const spokenText = splitSpeakable(classified.text, SPEAKABLE_BYTES)[0] ?? "";
    if (spokenText === "") {
      stats.reportAnnounceSuppressed += 1;
      events.emit("report-announced", { id, kind, delivered: false, suppressed: true, reason: "empty" });
      return { delivered: false, suppressed: true, reason: "empty" };
    }
    const result = await deliverFilteredNotice({
      delegationItemId: id,
      kind,
      text: spokenText,
      priority: classified.priority,
      bypassTypingMute: classified.bypassTypingMute === true,
      source: "report_announce",
    });
    if (result.delivered === true) stats.reportAnnounceDelivered += 1;
    events.emit("report-announced", {
      id,
      kind,
      delivered: result.delivered === true,
      buffered: result.buffered === true,
      dropped: result.dropped === true,
      held: result.held === true,
      ...(result.reason ? { reason: result.reason } : {}),
    });
    return { ...result, id, kind, text: spokenText, secretRedacted: classified.secretRedacted };
  }

  function attachDuplex(instance) {
    on(instance, "fault", (fault) => {
      cancelReconnectSync(typeof fault?.reason === "string" ? fault.reason : "duplex_fault");
      void handleDuplexFault(fault).catch((error) => {
        events.emit("fault-handler-error", { code: codeOf(error), message: messageOf(error) });
      });
    });
    on(instance, "reconnecting", (payload) => {
      if (!reconnectConfig.enabled || closing || fallbackLatched) return;
      if (state !== "LIVE" && state !== "RECONNECTING") return;
      void triggerReconnect({
        source: "duplex",
        code: "DISCORD_DISCONNECTED",
        reason: typeof payload?.reason === "string" ? payload.reason : "duplex_reconnecting",
        needsDiscord: true,
      });
    });
    on(instance, "frames", (frames) => handleOwnerFrames(frames));
    on(instance, "playbackDrained", (payload) => {
      const drainedGen = payload?.gen;
      if (drainedGen !== undefined && drainedGen !== null && activeGen !== null && drainedGen !== activeGen) {
        return;
      }
      const resolvedGen = activeGen ?? drainedGen ?? null;
      clearPauseState();
      playbackActive = false;
      activeGen = null;
      bargeInGuard.notePlaybackEnded(clock.now());
      speechDrain.notePlaybackDrained(resolvedGen);
      events.emit("playback-drained", { gen: resolvedGen });
    });
    const discordClient = instance?.session?.client;
    if (typeof discordClient?.on === "function") {
      onClient(discordClient, "typingStart", (typing) => {
        if (closing || state === "CLOSED") return;
        if (typing?.user?.bot === true || typing?.member?.user?.bot === true) return;
        const userId = typing?.user?.id ?? typing?.member?.id ?? null;
        const eventGuildId = typing?.guild?.id ?? typing?.channel?.guildId ?? null;
        const eventChannelId = typing?.channel?.id ?? typing?.channelId ?? null;
        const res = typingAutoMute.noteTypingEvent({ userId, guildId: eventGuildId, channelId: eventChannelId });
        if (res.accepted) events.emit("typing-mute", { active: true, source: "typingStart", expiresAt: res.expiresAt });
      });
      onClient(discordClient, "messageCreate", (message) => {
        if (closing || state === "CLOSED") return;
        if (message?.author?.bot === true) return;
        const userId = message?.author?.id ?? null;
        const eventGuildId = message?.guild?.id ?? message?.guildId ?? null;
        const eventChannelId = message?.channel?.id ?? message?.channelId ?? null;
        const res = typingAutoMute.noteTypingEvent({ userId, guildId: eventGuildId, channelId: eventChannelId });
        if (res.accepted) events.emit("typing-mute", { active: true, source: "messageCreate", expiresAt: res.expiresAt });
      });
    }
  }

  function closeObserved(input) {
    // Every event-driven terminal close goes through here: a rejected teardown is logged and
    // emitted as a typed close error instead of surfacing as an unhandled rejection.
    return closeInternal(input).catch((error) => {
      failLine(codeOf(error), messageOf(error));
      events.emit("close-error", { code: codeOf(error), message: messageOf(error) });
      return snapshot();
    });
  }

  function attachAppServer(instance) {
    onLiveTransport(instance, "realtime-stage", (payload) => {
      if (instance !== appServer) return;
      recordRealtimeStage(payload, "event");
    });
    onLiveTransport(instance, "backing-turn-started", (payload) => {
      if (instance !== appServer) return;
      events.emit("backing-turn-started", payload);
    });
    onLiveTransport(instance, "backing-turn-completed", (payload) => {
      if (instance !== appServer) return;
      events.emit("backing-turn-completed", payload);
    });
    onLiveTransport(instance, "realtime-error", (payload) => {
      if (instance !== appServer) return;
      void handleLiveError(payload?.error ?? payload).catch((error) => {
        void closeObserved({ code: codeOf(error), reason: messageOf(error), terminal: true });
      });
    });
    onLiveTransport(instance, "realtime-closed", (payload) => {
      if (instance !== appServer || closing || fallbackLatched) return;
      const reason = `realtime closed: ${String(payload?.reason ?? "")}`;
      if (state === "RECONNECTING") {
        void triggerReconnect({ source: "appServer", code: "LIVE_UNAVAILABLE", reason, needsDiscord: false });
        return;
      }
      if (state !== "LIVE") return;
      if (reconnectConfig.enabled) {
        void triggerReconnect({ source: "appServer", code: "LIVE_UNAVAILABLE", reason, needsDiscord: false });
        return;
      }
      triggerFallback({ code: "LIVE_UNAVAILABLE", message: reason });
    });
    onLiveTransport(instance, "unsafe", (error) => {
      if (instance !== appServer) return;
      if (state !== "LIVE" && state !== "LIVE_STARTING" && state !== "RECONNECTING") return;
      const code = codeOf(error);
      // A broker fault may arrive as a LiveError or a plain `{code, message}` payload.
      const reason = typeof error?.message === "string" && error.message !== "" ? error.message : messageOf(error);
      // 0ms sync gate cutoff: cancel recovery timers and reject pending speech before async teardown.
      cancelReconnectSync(reason);
      pendingSpeechBuffer.rejectAll(new CallError(code, reason));
      // Stop new writes first, settle the handoff (guard_wait -> guard_refused, rest -> closed),
      // and only then let closeInternal run handoff.close().
      void settleHandoffUnsafe(code, reason)
        .then(() => closeInternal({ code, reason, terminal: true }))
        .catch((failure) => {
          void closeObserved({ code: codeOf(failure), reason: messageOf(failure), terminal: true });
        });
    });
    onLiveTransport(instance, "exit", (payload) => {
      // During LIVE_STARTING the pending startRealtime promise carries the typed failure; an
      // exit event there must not race a generic 429 into a local fallback.
      if (instance !== appServer || closing || fallbackLatched) return;
      const reason = messageOf(payload?.error ?? "codex app-server exited");
      if (state === "RECONNECTING") {
        void triggerReconnect({ source: "appServer", code: "LIVE_UNAVAILABLE", reason, needsDiscord: false });
        return;
      }
      if (state !== "LIVE") return;
      if (reconnectConfig.enabled) {
        void triggerReconnect({ source: "appServer", code: "LIVE_UNAVAILABLE", reason, needsDiscord: false });
        return;
      }
      triggerFallback({ code: "LIVE_UNAVAILABLE", message: reason });
    });
  }

  function attachRtc(instance) {
    onLiveTransport(instance, "event", (event) => {
      if (instance !== rtc) return;
      handleRtcEvent(event);
    });
    onLiveTransport(instance, "frame", (frame) => {
      if (instance !== rtc) return;
      handleRtcFrame(frame);
    });
    onLiveTransport(instance, "state", (rtcState) => {
      if (instance !== rtc) return;
      // The sidecar's actual connection transition, never setAnswer returning.
      if (rtcState === "connected") reportPeerStage?.();
    });
    onLiveTransport(instance, "channel", (payload) => {
      if (instance !== rtc) return;
      if (payload?.state === "open") reportChannelStage?.();
    });
    onLiveTransport(instance, "closed", () => {
      // Startup failures are typed by the pending rtc/start promises; only a lost LIVE lane
      // is a reconnect/fallback trigger here.
      if (instance !== rtc || closing || fallbackLatched) return;
      const reason = "rtc peer closed unexpectedly";
      if (state === "RECONNECTING") {
        void triggerReconnect({ source: "rtc", code: "LIVE_UNAVAILABLE", reason, needsDiscord: false });
        return;
      }
      if (state !== "LIVE") return;
      if (reconnectConfig.enabled) {
        void triggerReconnect({ source: "rtc", code: "LIVE_UNAVAILABLE", reason, needsDiscord: false });
        return;
      }
      triggerFallback({ code: "LIVE_UNAVAILABLE", message: reason });
    });
  }

  async function handleDuplexFault(fault) {
    if (state === "CLOSED" || closing) return snapshot();
    const code = typeof fault?.code === "string" ? fault.code : "PRIVACY_GATE_VIOLATION";
    const reason = typeof fault?.reason === "string" ? fault.reason : "duplex fault";
    cancelReconnectSync(reason);
    pendingSpeechBuffer.rejectAll(new CallError(code, reason));
    return closeInternal({ code, reason, terminal: true });
  }

  function startPauseFirst(gen) {
    if (pauseActive || !playbackActive || gen === null || state !== "LIVE" || closing) return;
    if (typeof duplex?.pausePlayback === "function") {
      let pausedOk = false;
      try {
        pausedOk = duplex.pausePlayback(gen) === true;
      } catch (error) { // no-excuse-ok: catch - pause failure must not crash call.
        events.emit("barge-in-error", { code: codeOf(error), message: messageOf(error) });
        return;
      }
      if (!pausedOk) return;
    }
    pauseActive = true;
    pausedGen = gen;
    stats.bargeInPauses += 1;
    events.emit("barge-in-paused", { gen });
    clearPauseTimer();
    pauseConfirmTimer = clock.setTimeout(() => {
      pauseConfirmTimer = null;
      if (!pauseActive || pausedGen !== gen || state !== "LIVE" || closing) return;
      commitPausedBargeIn(gen, "timeout");
    }, PAUSE_CONFIRM_TIMEOUT_MS);
    pauseConfirmTimer?.unref?.();
  }

  function resumePausedPlayback(reason) {
    if (!pauseActive || pausedGen === null) return;
    const gen = pausedGen;
    clearPauseTimer();
    pauseActive = false;
    pausedGen = null;
    let resumed = false;
    if (typeof duplex?.resumePlayback === "function") {
      try {
        resumed = duplex.resumePlayback(gen) === true;
      } catch (error) { // no-excuse-ok: catch - resume failure must not crash call.
        events.emit("barge-in-error", { code: codeOf(error), message: messageOf(error) });
      }
    }
    stats.bargeInResumes += 1;
    events.emit("barge-in-resumed", { gen, reason, resumed });
  }

  function commitPausedBargeIn(gen, reason) {
    clearPauseTimer();
    pauseActive = false;
    pausedGen = null;
    stats.bargeInConfirmedCuts += 1;
    void bargeIn({ gen, reason }).catch((error) => {
      events.emit("barge-in-error", { code: codeOf(error), message: messageOf(error) });
    });
  }

  function handleOwnerFrames(frames) {
    if (state !== "LIVE" || closing) return;
    // The owner's Discord audio is the Realtime model's only input; forward every frame in the
    // batch even after the first one starts the cut. One cut and one audit call per batch.
    let cutStarted = false;
    const baseNowMs = clock.now();
    let frameIndex = 0;
    for (const frame of Array.isArray(frames) ? frames : [frames]) {
      if (!(frame?.pcm instanceof Uint8Array) || frame.pcm.byteLength !== FRAME_BYTES) continue;
      const nowMs = baseNowMs + frameIndex * FRAME_MS;
      frameIndex += 1;
      const playing = playbackActive && activeGen !== null;
      let vadState = null;
      let neuralSpeaking;
      if (neuralVad !== null && neuralVadConfig.enabled) {
        vadState = neuralVad.pushFrame(frame.pcm, nowMs);
        neuralSpeaking = (vadState.available && !vadState.stale) ? vadState.speaking : undefined;
      }
      let outboundPcm = frame.pcm;
      let shouldCut = false;
      let shouldPause = false;
      let shouldResume = false;
      let idleSpeechOnset = false;
      if (noiseGuardConfig.enabled) {
        const decision = bargeInGuard.processFrame(frame.pcm, {
          nowMs,
          playbackActive: playing && !cutStarted,
          neuralSpeaking,
        });
        outboundPcm = decision.pcm;
        shouldCut = decision.shouldBargeIn;
        shouldPause = decision.shouldPause === true;
        shouldResume = decision.shouldResume === true;
        idleSpeechOnset = decision.idleSpeechOnset === true;
      } else {
        shouldCut = playing && rms(frame) > BARGE_IN_RMS;
      }
      if (neuralVadConfig.softGateEnabled && vadState !== null && vadState.available && !vadState.stale) {
        const targetGain = vadState.softGain;
        outboundPcm = applySoftNoiseGate(outboundPcm, { fromGain: lastSoftGain, toGain: targetGain });
        lastSoftGain = targetGain;
      } else {
        lastSoftGain = 1;
      }
      try {
        rtc?.sendAudio?.(outboundPcm);
      } catch (error) { // no-excuse-ok: catch - a closed lane is reported, not fatal to the call.
        events.emit("audio-send-error", { code: codeOf(error), message: messageOf(error) });
        continue;
      }
      if (idleSpeechOnset) {
        noteOwnerSpeechActivity(nowMs);
        handleOwnerSpoke("idle_speech_onset");
      } else if (shouldPause || shouldCut || neuralSpeaking === true || (!noiseGuardConfig.enabled && rms(frame) > BARGE_IN_RMS)) {
        noteOwnerSpeechActivity(nowMs);
      }
      if (playing && shouldPause && !pauseActive) {
        startPauseFirst(activeGen);
      } else if (playing && shouldResume && pauseActive) {
        resumePausedPlayback("silence");
      } else if (!cutStarted && playing && shouldCut) {
        cutStarted = true;
        clearPauseState();
        stats.bargeInConfirmedCuts += 1;
        void bargeIn({ gen: activeGen }).catch((error) => {
          events.emit("barge-in-error", { code: codeOf(error), message: messageOf(error) });
        });
      }
    }
  }

  function handleRtcFrame(frame) {
    if (state !== "LIVE" || closing || !acceptOutbound || playbackGen < 1) return;
    if (!(frame?.pcm instanceof Uint8Array) || frame.pcm.byteLength !== FRAME_BYTES) return;
    let wrote = 0;
    try {
      wrote = duplex?.writePcm48?.({ epoch, gen: playbackGen, pcm: frame.pcm }) ?? 0;
    } catch (error) { // no-excuse-ok: catch - playback write failures are reported, not fatal.
      events.emit("playback-error", { code: codeOf(error), message: messageOf(error) });
      return;
    }
    if (wrote > 0) {
      bargeInGuard.noteOutboundFrame(frame.pcm, clock.now());
      if (!playbackActive || activeGen !== playbackGen) {
        playbackActive = true;
        activeGen = playbackGen;
        speechDrain.notePlaybackStarted(playbackGen);
        events.emit("playback-started", { gen: playbackGen });
      }
    }
  }

  function handleRtcEvent(event) {
    if (state !== "LIVE" || closing) return;
    switch (event?.kind) {
      case "delegation.created":
        void handleDelegation(event);
        break;
      case "turn.created":
        clearPauseState();
        responseGen += 1;
        playbackGen = Math.max(playbackGen + 1, responseGen);
        acceptOutbound = true;
        events.emit("turn", { gen: playbackGen });
        break;
      case "turn.done": {
        acceptOutbound = false;
        const finishingGen = activeGen ?? (playbackActive ? playbackGen : null);
        if (finishingGen !== null && typeof duplex?.finishPlayback === "function") {
          try {
            if (duplex.finishPlayback(finishingGen) === true) stats.playbackFinishes += 1;
          } catch (error) { // no-excuse-ok: catch - finishPlayback failure must not crash call.
            events.emit("playback-error", { code: codeOf(error), message: messageOf(error) });
          }
        }
        break;
      }
      case "input_transcript.added": {
        const text = String(event.text ?? "");
        handoff?.noteOwnerUtterance?.({ text, callEpoch: liveEpoch, at: clock.now() });
        events.emit("owner-transcript", { text });
        const trimmed = text.trim();
        if (trimmed !== "") handleOwnerSpoke("input_transcript.added");
        if (pauseActive && pausedGen !== null) {
          if (BACKCHANNEL_PATTERN.test(trimmed)) {
            resumePausedPlayback("backchannel");
          } else if (trimmed !== "") {
            commitPausedBargeIn(pausedGen, "transcript");
          }
        }
        break;
      }
      case "output_transcript.added":
        events.emit("output-transcript", { text: String(event.text ?? "") });
        break;
      default:
        events.emit("rtc-event", event);
        break;
    }
  }

  /**
   * Read the broker's synchronous backing state. Only an armed, non-unsafe, fully settled proof
   * may release a body write; a missing/throwing/malformed view is conservatively unsettled.
   */
  function probeBackingSettlement(server) {
    try {
      const view = server?.backingGuardState?.();
      if (view === null || typeof view !== "object") return { unsettledTurn: true };
      if (view.armed !== true || view.unsafe !== false || view.unsettled !== false) return { unsettledTurn: true };
      return { unsettledTurn: false };
    } catch {
      return { unsettledTurn: true };
    }
  }

  /**
   * One job's body-write proof: the broker's backing settlement, serialized on one lane so two
   * sessions can never confirm the same settlement at once. A throw here is the typed guard
   * refusal the handoff settles as guard_refused before it calls onGuardRefused.
   */
  async function confirmSettlementForWrite() {
    if (state !== "LIVE" || closing) {
      throw new CallError("CALL_STATE", "the call is not LIVE for a body write", { state });
    }
    if (typeof appServer?.confirmBackingGuard !== "function") {
      // Fail closed: a broker-shaped app-server without the settlement method cannot prove the
      // backing thread is execution-free. Never skip the gate; zero handoff/body writes.
      stats.backingGuardFailClosed += 1;
      throw new CallError("LIVE_UNSAFE", "the app-server does not expose confirmBackingGuard; the backing settlement is unproven");
    }
    let settlement;
    try {
      settlement = await appServer.confirmBackingGuard();
    } catch (error) { // no-excuse-ok: catch - an unproven backing settle must stop the body write.
      stats.backingGuardRefusals += 1;
      throw new CallError(codeOf(error), messageOf(error), {}, error);
    }
    const isFreshInterrupted = settlement?.status === "interrupted"
      && Number.isInteger(settlement?.items)
      && settlement.items === 0
      && typeof settlement?.turnId === "string"
      && settlement.turnId !== "";
    if (!isFreshInterrupted) {
      stats.backingGuardRefusals += 1;
      throw new CallError("LIVE_UNSAFE", "backing settlement is not an interrupted turn with zero execution items");
    }
    if (backingSettlementTurnId !== null && settlement.turnId === backingSettlementTurnId) {
      if (settlement.reused === true) {
        // No new backing turn started, so the broker returns its last interrupted settlement.
        // Reusing it is safe (no tools ran, nothing new was executed).
        stats.backingSettlementReuses += 1;
      } else {
        // The same settlement reported as fresh twice can never prove a new write.
        stats.backingGuardRefusals += 1;
        throw new CallError("LIVE_UNSAFE", `backing settlement ${settlement.turnId} was already used for a body write`);
      }
    } else {
      backingSettlementTurnId = settlement.turnId;
      stats.backingSettlements += 1;
    }
    // Re-check in the same tick the lane hands control back: a close, an unsafe settlement, or a
    // fresh unsettled turn may have moved the call while confirmBackingGuard was awaited.
    if (state !== "LIVE" || closing) {
      throw new CallError("CALL_STATE", "the call changed state before the body write", { state });
    }
    return true;
  }

  /** The handoff's per-job body-write hook; it must never call closeInternal itself. */
  async function beforeBodyWrite(input = {}) {
    // 3-way write safety (2): a submitted/uncertain job must reconcile via readOutcome only.
    const rec = input?.record;
    if (rec?.writeAdmitted === true || (typeof rec?.clientMessageId === "string" && rec.clientMessageId !== "")) {
      throw new CallError("CALL_STATE", "submitted/uncertain job must not re-enter beforeBodyWrite", { state });
    }
    // 3-way write safety (3): confirmed-unsubmitted queued jobs await active reconnect without
    // tripping CALL_STATE -> onGuardRefused -> closeInternal, then fail closed if non-LIVE.
    while (state === "RECONNECTING" && reconnectPromise !== null && !closing) {
      await reconnectPromise;
    }
    if (state !== "LIVE" || closing) {
      throw new CallError("CALL_STATE", "the call is not LIVE for a body write", { state });
    }
    const run = guardLane.then(() => confirmSettlementForWrite());
    guardLane = run.then(() => {}, () => {});
    return run;
  }

  /**
   * An unsafe backing turn: close the write gate immediately, settle the handoff exactly once
   * (guard_wait -> guard_refused, the rest -> closed), and only then run closeInternal.
   */
  function settleHandoffUnsafe(code, reason) {
    closing = true;
    if (unsafeSettlePromise !== null) return unsafeSettlePromise;
    unsafeSettlePromise = (async () => {
      let view = null;
      try {
        view = handoff?.snapshot?.() ?? null;
      } catch (error) { // no-excuse-ok: catch - a broken snapshot must not skip the close.
        events.emit("settle-unsafe-error", { code: codeOf(error), message: messageOf(error) });
      }
      if (typeof view?.settleUnsafe !== "function") return;
      try {
        await view.settleUnsafe({ code, reason });
      } catch (error) { // no-excuse-ok: catch - closeInternal still runs after a failed settle.
        events.emit("settle-unsafe-error", { code: codeOf(error), message: messageOf(error) });
      }
    })();
    return unsafeSettlePromise;
  }

  /** Terminal accounting: deliveries means the status speech actually reached the lane. */
  function accountTerminalResult(result) {
    const disposition = typeof result?.disposition === "string" ? result.disposition : "unknown";
    if (disposition === "handled_locally") stats.handledLocally += 1;
    if (disposition === "duplicate_ignored" && typeof result?.aliasedTo === "string") stats.aliases += 1;
    if (disposition === "queue_full") stats.queueRejections += 1;
    if (disposition === "delivered" || disposition === "no_speech") stats.completions += 1;
    if (result?.speech_delivered === true) stats.deliveries += 1;
  }

  /** Bound the call-side terminal map independently of the handoff's 4,096 tombstones. */
  function pruneDelegated() {
    let terminal = 0;
    for (const record of delegated.values()) if (record.terminal === true) terminal += 1;
    if (terminal <= DELEGATED_TERMINAL_LIMIT) return;
    for (const [entryKey, record] of delegated) {
      if (terminal <= DELEGATED_TERMINAL_LIMIT) return;
      if (record.terminal === true) {
        delegated.delete(entryKey);
        terminal -= 1;
      }
    }
  }

  function handoffQueue() {
    try {
      const view = handoff?.snapshot?.();
      if (view !== null && typeof view === "object") {
        return {
          queueDepth: Number.isInteger(view.queueDepth) ? view.queueDepth : 0,
          activeJob: view.activeJob ?? null,
        };
      }
    } catch (error) { // no-excuse-ok: catch - a diagnostic snapshot must not break the call.
      events.emit("snapshot-error", { code: codeOf(error), message: messageOf(error) });
    }
    return { queueDepth: 0, activeJob: null };
  }

  function handleDelegation(created) {
    if (state !== "LIVE" || closing || handoff === null) {
      return Promise.resolve({ disposition: "ignored", reason: "not_live" });
    }
    if (typeof created?.delegationItemId !== "string" || created.delegationItemId === "") {
      return Promise.resolve({ disposition: "ignored", reason: "missing_delegation_id" });
    }
    const key = `${liveEpoch}:${created.delegationItemId}`;
    if (delegated.has(key)) {
      stats.duplicatesIgnored += 1;
      return Promise.resolve({ disposition: "duplicate_ignored", key });
    }
    // Reserve the id synchronously so two copies of one delegation cannot both reach the
    // handoff. The backing guard no longer runs here: it is the handoff's per-job
    // beforeBodyWrite hook, immediately before the only body write.
    const record = { key, disposition: "settling", clientMessageId: null, promise: null, terminal: false };
    delegated.set(key, record);
    delegationEpochs.set(created.delegationItemId, liveEpoch);
    stats.delegations += 1;
    record.promise = (async () => handoff.delegationCreated(created, { callEpoch: liveEpoch, bodySession: config.bodySession }))()
      .then((result) => {
        record.terminal = true;
        record.disposition = typeof result?.disposition === "string" ? result.disposition : "unknown";
        if (typeof result?.clientMessageId === "string" && result.clientMessageId !== "") {
          record.clientMessageId = result.clientMessageId;
          submittedClientMessageIds.add(result.clientMessageId);
        }
        if (typeof result?.code === "string" && result.code !== "") record.code = result.code;
        // An alias whose id never entered the handoff tombstone set must stay re-sendable so the
        // re-receipt reaches the handoff for its tombstone_saturated announcement.
        if (record.disposition === "duplicate_ignored" && result?.tombstoneRecorded === false) {
          delegated.delete(key);
        }
        // Terminal results resolve only after speech finalization; count the real delivery, not
        // the body outcome (a body-delivered answer whose RTC append timed out is not delivered).
        accountTerminalResult(result);
        pruneDelegated();
        // A tombstone-deduped terminal re-receipt is not a new outcome: no result log or speech.
        if (!(record.disposition === "duplicate_ignored" && result?.reusedTerminal === true)) {
          events.emit("delegation-result", {
            ...result,
            ...(typeof result?.speechError === "string" ? { speech_error: result.speechError } : {}),
            callEpoch: liveEpoch,
          });
        }
        return result;
      })
      .catch((error) => {
        record.terminal = true;
        record.disposition = "error";
        record.code = codeOf(error);
        pruneDelegated();
        const result = { disposition: "error", code: record.code, message: messageOf(error), callEpoch: liveEpoch };
        events.emit("delegation-result", result);
        return result;
      });
    return record.promise;
  }

  async function bargeIn({ gen } = {}) {
    if (state !== "LIVE" || closing) return { cut: false, reason: "not_live" };
    if (bargeInInFlight) return { cut: false, reason: "in_flight" };
    const target = activeGen ?? (playbackActive ? playbackGen : null);
    if (target === null) return { cut: false, reason: "not_playing" };
    if (gen !== undefined && gen !== target) {
      return { cut: false, reason: "stale_generation", expected: target, received: gen };
    }
    bargeInInFlight = true;
    noteOwnerSpeechActivity(clock.now());
    clearPauseState();
    playbackActive = false;
    acceptOutbound = false;
    activeGen = null;
    bargeInGuard.noteBargeInTriggered(clock.now());
    speechDrain.noteBargeIn(target);
    const flushGen = target + 1;
    playbackGen = Math.max(playbackGen, flushGen);
    let stopped = false;
    try {
      stopped = duplex?.stopPlayback?.(target) === true;
    } catch (error) { // no-excuse-ok: catch - a failed cut must still flush the outbound lane.
      lastError = { code: codeOf(error), message: messageOf(error) };
    }
    let flushed = false;
    try {
      flushed = (await rtc?.flushOutbound?.({ gen: flushGen })) !== undefined;
    } catch (error) { // no-excuse-ok: catch - report the flush failure without cancelling body work.
      lastError = { code: codeOf(error), message: messageOf(error) };
      events.emit("barge-in-error", { code: codeOf(error), message: messageOf(error) });
    }
    // Audit only. Barge-in must never cancel the backing turn; V3 has no remote truncate.
    handoff?.noteBargeIn?.({ callEpoch: liveEpoch });
    stats.bargeIns += 1;
    const result = { cut: true, gen: target, stopped, flushGen, flushed };
    events.emit("barge-in", result);
    bargeInInFlight = false;
    return result;
  }

  async function createHandoff() {
    const factory = handoffFactory
      ?? (async (options) => {
        const module = await import("../../bridge/live-handoff.mjs");
        return module.createLiveHandoff(options);
      });
    return factory({
      connectBody,
      appendSpeakable: (event) => {
        if (closing || state === "CLOSED" || state === "SWITCHING" || state === "LOCAL") {
          throw new CallError("CALL_STATE", "appendSpeakable requires an open LIVE lane", { state });
        }
        const delegationItemId = typeof event?.delegation_item_id === "string" && event.delegation_item_id !== ""
          ? event.delegation_item_id
          : "unknown";
        const text = extractFrameText(event);
        const disposition = inferSpeakableDisposition(text);
        const originEpoch = delegationEpochs.get(delegationItemId) ?? liveEpoch;
        if (state === "RECONNECTING" || (postRecoverySameSessionPending && originEpoch === liveEpoch)) {
          return pendingSpeechBuffer.enqueue({
            delegationItemId,
            disposition,
            text,
            frame: { ...event, _originEpoch: originEpoch },
          });
        }
        if (rtc === null || state !== "LIVE") {
          throw new CallError("CALL_STATE", "appendSpeakable requires an open LIVE lane", { state });
        }
        // Post-respawn items from a previous Realtime session (epoch - 1) cannot target the new
        // session's delegation_item_id; emit them as read-only notices instead of re-delegating.
        if (originEpoch < liveEpoch) {
          const notice = {
            kind: "recovery_status",
            delegationItemId,
            disposition,
            text,
            callEpoch: originEpoch,
            readOnly: true,
          };
          if (postRecoveryFlushPending) {
            postRecoveryNoticeQueue.push(notice);
          } else {
            emitReadOnlyNotice(notice);
          }
          return Promise.resolve({ delivered: true, readOnlyNotice: true });
        }
        return rtc.sendEvent(event);
      },
      beforeBodyWrite: (input) => beforeBodyWrite(input),
      onGuardRefused: ({ error }) => {
        // The handoff already settled the current record guard_refused; this only closes the
        // call and leaves the queued jobs to handoff.close().
        const code = typeof error?.code === "string" && error.code !== "" ? error.code : "LIVE_UNSAFE";
        void closeInternal({ code, reason: messageOf(error), terminal: true });
      },
      onStatus: (status) => {
        const disposition = typeof status?.disposition === "string" ? status.disposition : "unknown";
        stats.statuses[disposition] = (stats.statuses[disposition] ?? 0) + 1;
        events.emit("delegation-status", { ...status, callEpoch: liveEpoch });
      },
      settlementProbe: () => probeBackingSettlement(appServer),
      waitForPlaybackDrain: (context) => speechDrain.waitForDrain(context),
      beforeSpeak: (voiceFilterConfig.enabled || typingMuteConfig.enabled)
        ? ({ delegationItemId, disposition, summary, reason }) => {
          let nextSummary = summary;
          let bypassTypingMute = false;
          if (voiceFilterConfig.enabled && typeof summary === "string" && summary !== "") {
            const classified = classifyVoiceText(summary, { kind: disposition, source: "handoff", screenAvailable: false });
            if (!classified.speak) return { action: "suppress" };
            nextSummary = classified.text;
            bypassTypingMute = classified.bypassTypingMute === true;
          }
          if (typingMuteConfig.enabled) {
            const completedPrefix = STATUS_TEXT.completed;
            let cleanSummary = typeof nextSummary === "string" ? nextSummary.trim() : "";
            if (disposition === "completed") {
              if (cleanSummary === completedPrefix) cleanSummary = "";
              else if (
                cleanSummary.startsWith(completedPrefix)
                && /^\s/u.test(cleanSummary.slice(completedPrefix.length))
              ) {
                cleanSummary = cleanSummary.slice(completedPrefix.length).trim();
              }
            }
            const rawSpokenText = Object.hasOwn(STATUS_TEXT, disposition)
              ? buildStatusText(disposition, { summary: cleanSummary, reason })
              : cleanSummary;
            const spokenText = splitSpeakable(rawSpokenText, SPEAKABLE_BYTES)[0] ?? "";
            const evalItem = {
              kind: disposition,
              delegationItemId,
              disposition,
              summary: cleanSummary,
              reason,
              bypassTypingMute,
              fromHandoff: true,
              text: spokenText,
              frame: {
                type: "delegation.context.append",
                delegation_item_id: delegationItemId,
                channel: "speakable",
                content: [{ type: "input_text", text: spokenText }],
              },
            };
            const verdict = typingAutoMute.evaluateOutbound(evalItem);
            if (verdict.decision === "DROP") {
              stats.typingMuteDrops += 1;
              return { action: "suppress" };
            }
            if (verdict.decision === "HOLD") {
              stats.typingMuteHolds += 1;
              return { action: "hold" };
            }
          }
          return {
            action: "speak",
            ...(nextSummary !== undefined ? { summary: nextSummary } : {}),
            bypassTypingMute,
          };
        }
        : null,
      screenAvailable: false,
      ...(adapters.expectedSteerBuild ? { expectedSteerBuild: adapters.expectedSteerBuild } : {}),
      ...(adapters.confirmation ? { confirmation: adapters.confirmation } : {}),
      onNotice: (notice) => {
        let outNotice = notice;
        if ((voiceFilterConfig.enabled || typingMuteConfig.enabled) && notice !== null && typeof notice === "object") {
          const rawKind = typeof notice.kind === "string" ? notice.kind : "";
          const normKind = rawKind === "soft_pending" ? "progress" : (rawKind.startsWith("confirm") ? "confirm" : rawKind);
          let bypassTypingMute = notice.bypassTypingMute === true || normKind === "confirm";
          const rawText = typeof notice.text === "string" ? notice.text : (typeof notice.say === "string" ? notice.say : "");
          if (voiceFilterConfig.enabled && rawText !== "") {
            const classified = classifyVoiceText(rawText, { kind: normKind, source: "notice", screenAvailable: false });
            if (!classified.speak && normKind !== "confirm") return;
            if (classified.speak) {
              outNotice = { ...notice, ...(typeof notice.text === "string" ? { text: classified.text } : { say: classified.text }) };
              if (classified.bypassTypingMute) bypassTypingMute = true;
            }
          }
          if (typingMuteConfig.enabled) {
            const verdict = typingAutoMute.evaluateOutbound({
              kind: normKind,
              text: outNotice.text ?? outNotice.say ?? "",
              bypassTypingMute,
              source: "notice",
            });
            if (verdict.decision === "DROP") {
              stats.typingMuteDrops += 1;
              return;
            }
            if (verdict.decision === "HOLD") {
              stats.typingMuteHolds += 1;
              return;
            }
          }
        }
        emitReadOnlyNotice(outNotice);
      },
      onAudit: (row) => events.emit("audit", row),
      clock,
    });
  }

  async function handleStartFailure(error) {
    const code = codeOf(error);
    const message = messageOf(error);
    const detail = stageFailureDetail(error);
    lastError = { code, message, ...(detail === null ? {} : { detail }) };
    if (detail !== null) {
      lastFailureDetail = detail;
      logStageFailure("start-failure", code, message, detail);
    }
    if (TERMINAL_FAULT_CODES.includes(code)) {
      return closeInternal({ code, reason: message, terminal: true, ...(detail === null ? {} : { detail }) });
    }
    if (FALLBACK_TRIGGER_CODES.includes(code) && (state === "LIVE_STARTING" || state === "LIVE")) {
      return triggerFallback({ code, message });
    }
    return closeInternal({ code, reason: message, terminal: true, ...(detail === null ? {} : { detail }) });
  }

  async function openRealtimeTransport({ token, agentInstructions, recoveryStatusContext = "" }) {
    const nextAppServer = await createAppServer();
    appServer = nextAppServer;
    attachAppServer(nextAppServer);
    await nextAppServer.start();
    threadInfo = await nextAppServer.startThread(config.codexAgentModel ? { model: config.codexAgentModel } : {});
    const nextRtc = await createRtcClient();
    rtc = nextRtc;
    attachRtc(nextRtc);
    if (nextRtc?.ready !== undefined) {
      await withTimeout(Promise.resolve(nextRtc.ready), timing.readyMs, "rtc sidecar did not become ready");
    }
    const offer = await nextRtc.createOffer({ timeoutMs: timing.readyMs });
    const startInfo = buildRealtimeStart({
      voice: config.voice,
      model: config.codexAgentModel,
      agentInstructions,
    });
    const realtimeStartInstructions = recoveryStatusContext !== ""
      ? `${startInfo.realtimeStartInstructions}\n\n${recoveryStatusContext}`
      : startInfo.realtimeStartInstructions;
    return nextAppServer.startRealtime({
      sdp: offer.sdp,
      voice: startInfo.voice,
      model: startInfo.model,
      prompt: startInfo.prompt,
      realtimeStartInstructions,
      initialItems: startInfo.initialItems,
      ...(schemaCapabilities !== null ? { schemaCapabilities } : {}),
      ...(audioPreferences !== null ? { audioPreferences } : {}),
      onStage: (payload) => recordRealtimeStage(payload, "onStage"),
      mediaReady: async (answerSdp, reportStage) => {
        const isCurrent = () => token === liveToken && (state === "LIVE_STARTING" || state === "RECONNECTING");
        if (!isCurrent()) return false;
        // Peer is reported only from the sidecar's actual `connected` transition (or the
        // waitForConnected confirmation below), never from setAnswer returning.
        reportPeerStage = () => {
          if (isCurrent()) reportStage?.("peer-connected");
        };
        reportChannelStage = () => {
          if (isCurrent()) reportStage?.("data-channel-open");
        };
        let statsPoller = null;
        try {
          await nextRtc.setAnswer({ sdp: answerSdp, type: "answer" });
          // Standalone WebRTC control run: a bare waitForConnected leaves the sidecar at
          // peer_connected with oai-events closed (0/8 runs, 12-34s timeouts), while a
          // 400ms stats() heartbeat during the wait opens it in ~1s (6/6 runs). Keep the
          // heartbeat strictly scoped to this wait and never let it fail the call.
          if (typeof nextRtc?.stats === "function" && typeof setInterval === "function") {
            statsPoller = setInterval(() => {
              try {
                const pending = nextRtc.stats({ timeoutMs: 2000 });
                if (typeof pending?.catch === "function") pending.catch(() => {});
              } catch {
                // Heartbeat is best-effort; the gate deadline still governs the wait.
              }
            }, 400);
            if (typeof statsPoller?.unref === "function") statsPoller.unref();
          }
          const connected = await nextRtc.waitForConnected({ timeoutMs: timing.readyMs });
          if (connected?.state === "connected" && connected?.channel === "open") {
            // Fallback for a client that did not emit its state/channel events.
            reportPeerStage();
            reportChannelStage();
            return true;
          }
          return false;
        } finally {
          if (statsPoller) {
            clearInterval(statsPoller);
            statsPoller = null;
          }
          reportPeerStage = null;
          reportChannelStage = null;
        }
      },
    });
  }

  async function closeOldLiveTransport() {
    detachLiveTransportListeners();
    const oldRtc = rtc;
    const oldApp = appServer;
    rtc = null;
    appServer = null;
    threadInfo = null;
    realtimeInfo = null;
    if (oldRtc !== null) {
      try {
        await withTimeout(Promise.resolve().then(() => oldRtc.close?.()), timing.closeMs, "rtcClient.close() did not settle");
      } catch (error) { // no-excuse-ok: catch - teardown continues; old close never proves new safety.
        events.emit("teardown-error", { target: "rtc", code: codeOf(error), message: messageOf(error) });
      }
    }
    if (oldApp !== null) {
      try {
        await withTimeout(Promise.resolve().then(() => oldApp.close?.()), timing.closeMs, "appServer.close() did not settle");
      } catch (error) { // no-excuse-ok: catch - teardown continues; old close never proves new safety.
        events.emit("teardown-error", { target: "appServer", code: codeOf(error), message: messageOf(error) });
      }
    }
    // 3-way write safety (1): teardown only; never proves new-transport safety.
    backingSettlementTurnId = null;
  }

  function schedulePostRecoveryFlush({ sameSession, seededCount = 0 }) {
    cancelPostRecoveryFlush();
    const delayMs = reconnectConfig.postRecoveryFlushDelayMs;
    postRecoveryFlushPending = true;
    postRecoverySameSessionPending = Boolean(sameSession);
    const runFlush = async () => {
      postRecoveryFlushTimer = null;
      postRecoveryFlushPending = false;
      postRecoverySameSessionPending = false;
      if (state !== "LIVE" || closing) {
        postRecoveryNoticeQueue = [];
        return;
      }
      if (sameSession) {
        let flushedCount = 0;
        try {
          const flushed = await pendingSpeechBuffer.flush(async (item) => {
            if (state !== "LIVE" || closing || rtc === null) {
              throw new CallError("CALL_STATE", "lane closed during post-recovery flush", { state });
            }
            await speechDrain.waitForDrain({ expectPlayback: flushedCount > 0 });
            if (state !== "LIVE" || closing || rtc === null) {
              throw new CallError("CALL_STATE", "lane closed during post-recovery flush", { state });
            }
            const rawFrame = item.frame ?? {};
            if (rawFrame.type === "lane_progress" && rawFrame.notice) {
              await deliverNoticeOut(rawFrame.notice);
              flushedCount += 1;
              return;
            }
            const { _originEpoch: _ignored, ...wireFrame } = rawFrame;
            await rtc.sendEvent(wireFrame);
            flushedCount += 1;
          });
          stats.reconnectFlushes += 1;
          events.emit("recovery-flushed", { mode: "same_session", count: flushed.length });
        } catch (error) { // no-excuse-ok: catch - flush abort on close/drop is non-fatal.
          events.emit("recovery-flush-error", { code: codeOf(error), message: messageOf(error) });
        }
        return;
      }
      const notices = postRecoveryNoticeQueue.splice(0);
      for (const notice of notices) {
        if (state !== "LIVE" || closing) break;
        if (notice.source === "lane_progress") {
          await deliverNoticeOut(notice);
        } else {
          emitReadOnlyNotice(notice);
        }
      }
      stats.reconnectFlushes += 1;
      events.emit("recovery-flushed", { mode: "respawn", seededCount, noticeCount: notices.length });
    };
    if (delayMs <= 0) {
      void runFlush();
      return;
    }
    postRecoveryFlushTimer = clock.setTimeout(() => { void runFlush(); }, delayMs);
    postRecoveryFlushTimer?.unref?.();
  }

  async function resolveFreshInstructions(signal) {
    if (resolveAgentInstructions === undefined) return config.agentInstructions;
    try {
      const fresh = await withClockTimeout(
        clock,
        Promise.resolve().then(() => resolveAgentInstructions()),
        AGENT_INSTRUCTIONS_TIMEOUT_MS,
        "resolveAgentInstructions timed out",
        signal,
      );
      if (typeof fresh === "string" && fresh.trim() !== "") return fresh;
    } catch {
      /* fail-open: keep configured agentInstructions if resolver fails or exceeds 1500ms */ // no-excuse-ok: catch
    }
    return config.agentInstructions;
  }

  function isReconnectCancelled(ctx) {
    return closing || state !== "RECONNECTING" || fallbackLatched || ctx.abortController.signal.aborted;
  }

  async function runReconnect(ctx) {
    const signal = ctx.abortController.signal;
    if (ctx.needsDiscord) {
      if (typeof duplex?.waitForRecovery === "function") {
        const remainingMs = Math.max(0, reconnectConfig.maxTotalMs - (clock.now() - ctx.startedAt));
        const outcome = await duplex.waitForRecovery({ signal, timeoutMs: remainingMs });
        if (isReconnectCancelled(ctx)) return snapshot();
        if (duplex?.fault) {
          return handleDuplexFault(duplex.fault);
        }
        if (outcome?.ok !== true) {
          pendingSpeechBuffer.rejectAll(new CallError("RECONNECT_EXHAUSTED", "Discord voice recovery exhausted"));
          return closeInternal({ code: "RECONNECT_EXHAUSTED", reason: "Discord voice recovery exhausted", terminal: true });
        }
      }
      if (isReconnectCancelled(ctx)) return snapshot();
      if (typeof duplex?.checkGates === "function" && duplex.checkGates(false) !== null) {
        return handleDuplexFault(duplex.fault ?? { code: "DAVE_RECONNECT_NOT_READY", reason: "duplex gate failed after recovery" });
      }
    }

    const liveTransportAlive = !ctx.needsLiveRespawn
      && appServer !== null && appServer.closed !== true
      && rtc !== null && rtc.closed !== true;
    if (liveTransportAlive) {
      if (isReconnectCancelled(ctx)) return snapshot();
      if (typeof duplex?.checkGates === "function" && duplex.checkGates(false) !== null) {
        return handleDuplexFault(duplex.fault ?? { code: "DAVE_RECONNECT_NOT_READY", reason: "duplex gate failed before LIVE" });
      }
      stats.reconnectSuccesses += 1;
      transition("LIVE", { mode: "same_session", epoch: liveEpoch });
      events.emit("reconnected", { mode: "same_session", attempts: ctx.attempts, epoch: liveEpoch });
      schedulePostRecoveryFlush({ sameSession: true });
      return snapshot();
    }

    await closeOldLiveTransport();
    if (isReconnectCancelled(ctx)) return snapshot();

    for (let attempt = 0; attempt < reconnectConfig.maxAttempts; attempt += 1) {
      if (isReconnectCancelled(ctx)) return snapshot();
      const elapsed = clock.now() - ctx.startedAt;
      if (elapsed >= reconnectConfig.maxTotalMs) break;
      const delayMs = backoffDelayMs(attempt, reconnectConfig);
      if (delayMs > 0) {
        const remaining = reconnectConfig.maxTotalMs - elapsed;
        if (remaining <= 0) break;
        const ok = await sleepWithClock(clock, Math.min(delayMs, remaining), signal);
        if (!ok || isReconnectCancelled(ctx)) return snapshot();
      }
      if (typeof duplex?.checkGates === "function" && duplex.checkGates(false) !== null) {
        return handleDuplexFault(duplex.fault ?? { code: "DAVE_RECONNECT_NOT_READY", reason: "duplex gate failed during reconnect" });
      }
      ctx.attempts += 1;
      stats.reconnectAttempts += 1;
      const freshInstructions = await resolveFreshInstructions(signal);
      if (isReconnectCancelled(ctx)) return snapshot();
      const preStartItems = pendingSpeechBuffer.snapshot();
      const recoveryStatusContext = buildRecoveryStatusContext(preStartItems, 500);
      liveEpoch += 1;
      liveToken += 1;
      const token = liveToken;
      try {
        const opened = await openRealtimeTransport({
          token,
          agentInstructions: freshInstructions,
          recoveryStatusContext,
        });
        if (isReconnectCancelled(ctx) || token !== liveToken) {
          await closeOldLiveTransport();
          return snapshot();
        }
        if (typeof duplex?.checkGates === "function" && duplex.checkGates(false) !== null) {
          await closeOldLiveTransport();
          return handleDuplexFault(duplex.fault ?? { code: "DAVE_RECONNECT_NOT_READY", reason: "duplex gate failed before LIVE" });
        }
        realtimeInfo = opened;
        lastRecoveryStatusContext = recoveryStatusContext;
        const preStartKeys = new Set(preStartItems.map((item) => `${item.delegationItemId}\u0000${item.text}`));
        const drained = pendingSpeechBuffer.markSeeded();
        const postStartItems = drained.filter((item) => !preStartKeys.has(`${item.delegationItemId}\u0000${item.text}`));
        for (const item of postStartItems) {
          if (item.frame?.type === "lane_progress" && item.frame?.notice) {
            postRecoveryNoticeQueue.push(item.frame.notice);
            continue;
          }
          postRecoveryNoticeQueue.push({
            kind: "recovery_status",
            delegationItemId: item.delegationItemId,
            disposition: item.disposition,
            text: item.text,
            callEpoch: item.frame?._originEpoch ?? (liveEpoch - 1),
            readOnly: true,
          });
        }
        stats.reconnectSuccesses += 1;
        transition("LIVE", { mode: "respawn", epoch: liveEpoch, threadId: opened?.threadId ?? threadInfo?.threadId ?? null });
        events.emit("reconnected", { mode: "respawn", attempts: ctx.attempts, epoch: liveEpoch });
        schedulePostRecoveryFlush({ sameSession: false, seededCount: preStartItems.length });
        return snapshot();
      } catch (error) {
        await closeOldLiveTransport();
        if (isReconnectCancelled(ctx)) return snapshot();
        const errCode = codeOf(error);
        const errMsg = messageOf(error);
        lastError = { code: errCode, message: errMsg };
        if (TERMINAL_FAULT_CODES.includes(errCode)) {
          pendingSpeechBuffer.rejectAll(new CallError(errCode, errMsg));
          return closeInternal({ code: errCode, reason: errMsg, terminal: true });
        }
        if (errCode === "LIVE_SIN_QUOTA") {
          pendingSpeechBuffer.rejectAll(new CallError(errCode, errMsg));
          if (!ctx.needsDiscord && (typeof duplex?.checkGates !== "function" || duplex.checkGates(false) === null)) {
            return triggerFallback({ code: errCode, message: errMsg });
          }
          return closeInternal({ code: errCode, reason: errMsg, terminal: true });
        }
      }
    }

    if (isReconnectCancelled(ctx)) return snapshot();
    pendingSpeechBuffer.rejectAll(new CallError("RECONNECT_EXHAUSTED", "reconnect attempts exhausted"));
    if (!ctx.needsDiscord && reconnectConfig.fallbackOnExhausted
      && (typeof duplex?.checkGates !== "function" || duplex.checkGates(false) === null)) {
      return triggerFallback({ code: "LIVE_UNAVAILABLE", message: "reconnect exhausted; falling back to local pipeline" });
    }
    return closeInternal({ code: "RECONNECT_EXHAUSTED", reason: "reconnect attempts exhausted", terminal: true });
  }

  function triggerReconnect({ source, code, reason, needsDiscord }) {
    if (!reconnectConfig.enabled || closing || state === "CLOSED" || fallbackLatched) {
      return Promise.resolve(snapshot());
    }
    if (state !== "LIVE" && state !== "RECONNECTING") return Promise.resolve(snapshot());
    if (reconnectPromise !== null) {
      if (activeReconnect !== null) {
        if (needsDiscord) activeReconnect.needsDiscord = true;
        if (source !== "duplex") activeReconnect.needsLiveRespawn = true;
      }
      return reconnectPromise;
    }
    liveToken += 1;
    clearPauseState();
    cancelPostRecoveryFlush();
    const cutGen = activeGen ?? (playbackGen > 0 ? playbackGen : null);
    playbackActive = false;
    acceptOutbound = false;
    activeGen = null;
    playbackGen = Math.max(playbackGen + 1, responseGen + 1);
    if (cutGen !== null) {
      try {
        duplex?.stopPlayback?.(cutGen);
      } catch {
        /* the player may already be gone */ // no-excuse-ok: catch
      }
    }
    speechDrain.resetPlayback();
    stats.reconnects += 1;
    transition("RECONNECTING", { code, reason, source });
    events.emit("reconnecting", { code, reason, source, needsDiscord: Boolean(needsDiscord) });
    const ctx = {
      abortController: new AbortController(),
      needsDiscord: Boolean(needsDiscord),
      needsLiveRespawn: source !== "duplex",
      source,
      code,
      reason,
      startedAt: clock.now(),
      attempts: 0,
      cancelReason: null,
    };
    activeReconnect = ctx;
    const promise = runReconnect(ctx)
      .catch(async (error) => {
        if (state === "CLOSED" || closing) return snapshot();
        return closeInternal({ code: codeOf(error), reason: messageOf(error), terminal: true });
      })
      .finally(() => {
        if (activeReconnect === ctx) activeReconnect = null;
        if (reconnectPromise === promise) reconnectPromise = null;
      });
    reconnectPromise = promise;
    return promise;
  }

  async function start() {
    if (started) throw new CallError("CALL_STATE", "start() may run only once");
    started = true;
    try {
      duplex = await openDuplex({
        guildId: config.guildId,
        channelId: config.channelId,
        ownerId: config.ownerId,
        daveEncryption: true,
        ...(call.reconnect !== undefined ? { reconnect: reconnectConfig } : {}),
        ...(call.tailPaddingMs !== undefined ? { tailPaddingMs } : {}),
      });
      attachDuplex(duplex);
      if (duplex?.fault) {
        await handleDuplexFault(duplex.fault);
        return snapshot();
      }
      await initNeuralVad();
      if (closing || state === "CLOSED") return snapshot();
      transition("LIVE_STARTING");
      liveEpoch += 1;
      liveToken += 1;
      const token = liveToken;
      handoff = await createHandoff();
      const opened = await openRealtimeTransport({
        token,
        agentInstructions: config.agentInstructions,
      });
      // A quota or close may have won the race while the SDP answer was in flight; a late
      // realtime-open must never resurrect the invalidated Live generation.
      if (token !== liveToken || state !== "LIVE_STARTING") return snapshot();
      realtimeInfo = opened;
      transition("LIVE", { threadId: opened?.threadId ?? threadInfo?.threadId ?? null });
      startReportWatcher();
    } catch (error) {
      // A fallback may already have invalidated this Live attempt; a late start rejection
      // must never close or reconfigure the local call that replaced it.
      if (!closing && state === "LIVE_STARTING") await handleStartFailure(error);
    }
    if (fallbackPromise !== null) await fallbackPromise.catch(() => {});
    return snapshot();
  }

  function triggerFallback(trigger) {
    if (fallbackLatched) return fallbackPromise ?? Promise.resolve({ switched: false, reason: "sticky" });
    if (state !== "LIVE" && state !== "LIVE_STARTING" && state !== "RECONNECTING") {
      return Promise.resolve({ switched: false, reason: `state:${state}` });
    }
    cancelReconnectSync("fallback");
    pendingSpeechBuffer.rejectAll(new CallError(trigger?.code ?? "LIVE_UNAVAILABLE", trigger?.message ?? "switching to local"));
    fallbackLatched = true;
    fallbackPromise = switchToLocal(trigger).catch(async (error) => {
      lastError = { code: codeOf(error), message: messageOf(error) };
      return closeInternal({ code: codeOf(error), reason: messageOf(error), terminal: true });
    });
    return fallbackPromise;
  }

  async function switchToLocal(trigger) {
    transition("SWITCHING", { code: trigger?.code ?? "LIVE_UNAVAILABLE" });
    // Invalidate the Live generation first, then fence playback. Any late SDP/audio/delegation
    // is now stale because both the token and the state changed.
    liveToken += 1;
    clearPauseState();
    cancelPostRecoveryFlush();
    const closingGen = activeGen ?? (playbackGen > 0 ? playbackGen : null);
    playbackActive = false;
    acceptOutbound = false;
    activeGen = null;
    speechDrain.close();
    if (closingGen !== null) {
      try {
        duplex?.stopPlayback?.(closingGen);
      } catch {
        /* the player may already be gone */ // no-excuse-ok: catch
      }
    }
    playbackGen = Math.max(playbackGen + 1, responseGen + 1);
    stopReportWatcher();
    laneProgressCoalescer.close();
    detachClientListeners();
    await closeNeuralVad();
    try {
      handoff?.close?.();
    } catch {
      /* handoff close is idempotent; its settled results are observed below */ // no-excuse-ok: catch
    }
    detachLiveTransportListeners();

    const teardownErrors = [];
    let rtcVerified = false;
    let appVerified = false;
    try {
      const info = await withTimeout(
        Promise.resolve().then(() => rtc?.close?.()),
        timing.closeMs,
        "rtcClient.close() did not settle",
      );
      rtcVerified = verifyRtcClosed(rtc, info);
    } catch (error) {
      teardownErrors.push({ target: "rtc", code: codeOf(error), message: messageOf(error) });
    }
    try {
      await withTimeout(
        Promise.resolve().then(() => appServer?.close?.()),
        timing.closeMs,
        "appServer.close() did not settle",
      );
      appVerified = verifyAppServerClosed(appServer);
    } catch (error) {
      teardownErrors.push({ target: "appServer", code: codeOf(error), message: messageOf(error) });
    }
    if (state === "CLOSED") return snapshot();
    if (!rtcVerified || !appVerified) {
      lastError = {
        code: "CALL_TEARDOWN_UNVERIFIED",
        message: `local fallback refused: rtc=${rtcVerified} appServer=${appVerified}`,
        detail: { teardownErrors },
      };
      failLine(lastError.code, lastError.message);
      return closeInternal({ code: lastError.code, reason: lastError.message, terminal: true });
    }
    if (typeof duplex?.detachMedia !== "function") {
      lastError = { code: "CALL_TEARDOWN_UNVERIFIED", message: "local fallback refused: Discord media was not detached" };
      failLine(lastError.code, lastError.message);
      return closeInternal({ code: lastError.code, reason: lastError.message, terminal: true });
    }
    let detached = false;
    try {
      detached = duplex.detachMedia() === true;
    } catch (error) { // no-excuse-ok: catch - an unverified detach must not open the local models.
      lastError = { code: "CALL_TEARDOWN_UNVERIFIED", message: `local fallback refused: detach failed (${messageOf(error)})` };
      failLine(lastError.code, lastError.message);
      return closeInternal({ code: lastError.code, reason: lastError.message, terminal: true });
    }
    if (!detached) {
      lastError = { code: "CALL_TEARDOWN_UNVERIFIED", message: "local fallback refused: Discord media was not detached" };
      failLine(lastError.code, lastError.message);
      return closeInternal({ code: lastError.code, reason: lastError.message, terminal: true });
    }
    if (state === "CLOSED") return snapshot();

    let ttsConfig;
    try {
      ttsConfig = resolveTtsConfig({
        voiceDir: fallbackConfig.voiceDir,
        engine: fallbackConfig.engine,
        voiceStyle: fallbackConfig.style,
        env: fallbackConfig.env,
        configPath: fallbackConfig.configPath,
      });
    } catch (error) {
      lastError = { code: "CALL_LOCAL_FAILED", message: messageOf(error) };
      failLine(lastError.code, lastError.message);
      return closeInternal({ code: lastError.code, reason: lastError.message, terminal: true });
    }
    localEngine = { engine: ttsConfig.engine, voiceStyle: ttsConfig.voiceStyle, usesGpu: ttsConfig.usesGpu, source: ttsConfig.source };
    line(`fallback: engine=${ttsConfig.engine} style=${ttsConfig.voiceStyle} source=${ttsConfig.source}`);

    try {
      const factory = createStack
        ?? (async ({ options: stackOptions, log: stackLog }) => {
          const module = await import("../../e2e/runtime.mjs");
          return module.createModelStack({ options: stackOptions, log: stackLog });
        });
      stack = await factory({
        options: {
          ttsEngine: ttsConfig.engine,
          ttsVoiceStyle: ttsConfig.voiceStyle,
          ...(config.idleTimeoutMs === null ? {} : { idleTimeoutMs: config.idleTimeoutMs }),
        },
        log: logAdapter,
      });
    } catch (error) {
      lastError = { code: "CALL_LOCAL_FAILED", message: messageOf(error) };
      failLine(lastError.code, lastError.message);
      return closeInternal({ code: lastError.code, reason: lastError.message, terminal: true });
    }
    if (typeof stack?.guard?.ensureCanLoad !== "function") {
      lastError = { code: "CALL_LOCAL_FAILED", message: "the local model stack has no GPU guard" };
      failLine(lastError.code, lastError.message);
      return closeInternal({ code: lastError.code, reason: lastError.message, terminal: true });
    }

    let verdict;
    try {
      verdict = await stack.guard.ensureCanLoad();
    } catch (error) {
      verdict = { allowed: false, code: codeOf(error), notice: messageOf(error) };
    }
    if (state === "CLOSED") return snapshot();
    if (verdict?.allowed !== true) {
      // No STT/TTS model may load while the guard blocks. Announce with a CPU test tone and an
      // isolated text notice only; supertonic3 being CPU-only does not exempt the STT stack.
      const code = typeof verdict?.code === "string" && verdict.code !== "" ? verdict.code : "GPU_BUSY_GAME_ACTIVE";
      const notice = typeof verdict?.notice === "string" && verdict.notice !== "" ? verdict.notice : "게임 실행 중이라 로컬 음성 모델을 불러오지 않습니다.";
      localDegraded = { code, notice };
      if (playTestTone !== undefined) {
        try {
          await playTestTone({ code, notice, engine: ttsConfig.engine });
          stats.testTones += 1;
        } catch (error) { // no-excuse-ok: catch - an announcement failure must not load a model.
          events.emit("test-tone-error", { code: codeOf(error), message: messageOf(error) });
        }
      }
      if (postNotice !== undefined) {
        try {
          await postNotice({ code, notice, channelId: config.confirmChannelId });
          stats.notices += 1;
        } catch (error) { // no-excuse-ok: catch - the GPU block still stands without the text notice.
          events.emit("notice-error", { code: codeOf(error), message: messageOf(error) });
        }
      }
      transition("LOCAL", { degraded: true, code, engine: ttsConfig.engine });
      events.emit("fallback", snapshot());
      return snapshot();
    }

    let deps;
    try {
      deps = buildLocalDeps
        ? await buildLocalDeps({ stack, duplex, ttsConfig, call: config })
        : buildDefaultLocalDeps({ stack, ttsConfig });
    } catch (error) {
      lastError = { code: "CALL_LOCAL_FAILED", message: messageOf(error) };
      failLine(lastError.code, lastError.message);
      return closeInternal({ code: lastError.code, reason: lastError.message, terminal: true });
    }
    const replyWavPath = typeof adapters.replyWavPath === "string" && adapters.replyWavPath !== ""
      ? adapters.replyWavPath
      : resolve(VOICE_ROOT, "e2e", "out", `codex-local-reply-${Date.now()}.wav`);
    const localOptions = {
      confirmMode: "interactive",
      confirmChannelId: config.confirmChannelId,
      bodySession: config.bodySession,
      ttsEngine: ttsConfig.engine,
      ttsVoiceStyle: ttsConfig.voiceStyle,
      ...(config.idleTimeoutMs === null ? {} : { idleTimeoutMs: config.idleTimeoutMs }),
      replyWavPath,
    };
    try {
      const runner = runLocalPipeline
        ?? (async ({ options: pipelineOptions, deps: pipelineDeps, timeline }) => {
          const module = await import("../../e2e/pipeline.mjs");
          return module.runRoundtrip({
            options: pipelineOptions,
            deps: pipelineDeps,
            timeline: timeline ?? { measure: async (_name, fn) => fn() },
          });
        });
      const result = await runner({
        options: localOptions,
        deps,
        timeline: adapters.timeline,
        stack,
      });
      localRunCount += 1;
      fallbackResult = summarizeLocalResult(result);
    } catch (error) {
      lastError = { code: codeOf(error), message: messageOf(error) };
      fallbackResult = { status: "FAILED", code: codeOf(error), message: messageOf(error), audioDurationMs: 0 };
      failLine(lastError.code, lastError.message);
    }
    if (state === "CLOSED") return snapshot();
    transition("LOCAL", {
      degraded: false,
      status: fallbackResult?.status ?? null,
      code: fallbackResult?.code ?? null,
      engine: ttsConfig.engine,
    });
    events.emit("fallback", snapshot());
    return snapshot();
  }

  function buildDefaultLocalDeps({ stack: modelStack, ttsConfig }) {
    if (localIo === null) throw new CallError("CALL_LOCAL_FAILED", "adapters.localIo is required for the local pipeline");
    for (const name of ["captureInput", "postPrompt", "awaitConfirmation", "sendToBody", "playReply"]) {
      if (typeof localIo[name] !== "function") {
        throw new CallError("CALL_LOCAL_FAILED", `adapters.localIo.${name} must be a function`);
      }
    }
    return {
      botId: typeof localIo.botId === "string" ? localIo.botId : "",
      captureInput: localIo.captureInput,
      ensureGpu: () => modelStack.guard.ensureCanLoad(),
      activity: () => modelStack.guard.markActivity?.(),
      transcribe: async ({ wavPath }) => {
        stats.localModelLoads += 1;
        modelStack.touchStt?.();
        return modelStack.stt.transcribeWav(wavPath);
      },
      postPrompt: localIo.postPrompt,
      awaitConfirmation: localIo.awaitConfirmation,
      sendToBody: localIo.sendToBody,
      synthesizeReply: async ({ text, wavPath }) => {
        stats.localModelLoads += 1;
        modelStack.touchTts?.();
        return modelStack.tts.synthesize(text, wavPath);
      },
      playReply: localIo.playReply,
      ...(typeof localIo.verifyComprehension === "function" ? { verifyComprehension: localIo.verifyComprehension } : {}),
      notify: typeof localIo.notify === "function" ? localIo.notify : async () => ({ played: false }),
      ttsConfig,
    };
  }

  async function handleLiveError(error) {
    if (state !== "LIVE" && state !== "LIVE_STARTING" && state !== "RECONNECTING") return;
    if (closing) return;
    const code = codeOf(error);
    const message = messageOf(error);
    const detail = stageFailureDetail(error);
    lastError = { code, message, ...(detail === null ? {} : { detail }) };
    if ((state === "LIVE_STARTING" || code === "LIVE_TIMEOUT") && detail !== null) {
      lastFailureDetail = detail;
      logStageFailure("live-error", code, message, detail);
    }
    if (TERMINAL_FAULT_CODES.includes(code)) {
      cancelReconnectSync(message);
      pendingSpeechBuffer.rejectAll(new CallError(code, message));
      await closeInternal({ code, reason: message, terminal: true, ...(detail === null ? {} : { detail }) });
      return;
    }
    if (code === "LIVE_SIN_QUOTA") {
      triggerFallback({ code, message });
      return;
    }
    if (FALLBACK_TRIGGER_CODES.includes(code)) {
      if (reconnectConfig.enabled && (state === "LIVE" || state === "RECONNECTING")) {
        void triggerReconnect({ source: "appServer", code, reason: message, needsDiscord: false });
        return;
      }
      triggerFallback({ code, message });
      return;
    }
    // Generic failures (an ordinary HTTP 429, a start/protocol failure) never switch engines.
    cancelReconnectSync(message);
    pendingSpeechBuffer.rejectAll(new CallError(code, message));
    await closeInternal({ code, reason: message, terminal: true, ...(detail === null ? {} : { detail }) });
  }

  function closeInternal({ code, reason, terminal, detail = null }) {
    if (closePromise !== null) return closePromise;
    closing = true;
    liveToken += 1;
    cancelReconnectSync(reason);
    pendingSpeechBuffer.rejectAll(new CallError(code, reason));
    const closingGen = activeGen ?? (playbackGen > 0 ? playbackGen : null);
    playbackActive = false;
    acceptOutbound = false;
    activeGen = null;
    speechDrain.close();
    stopReportWatcher();
    if (closingGen !== null) {
      try {
        duplex?.stopPlayback?.(closingGen);
      } catch {
        /* player already stopped */ // no-excuse-ok: catch
      }
    }
    const resolvedDetail = detail ?? lastFailureDetail;
    stopReason = resolvedDetail === null ? { code, reason } : { code, reason, detail: resolvedDetail };
    lastError = resolvedDetail === null ? { code, message: reason } : { code, message: reason, detail: resolvedDetail };
    closePromise = (async () => {
      // The unsafe path settles the handoff before any teardown; a concurrent close must respect
      // that order instead of running handoff.close() first.
      if (unsafeSettlePromise !== null) {
        try {
          await unsafeSettlePromise;
        } catch { /* settleHandoffUnsafe never rejects */ } // no-excuse-ok: catch
      }
      try {
        handoff?.close?.();
      } catch {
        /* handoff close is idempotent */ // no-excuse-ok: catch
      }
      laneProgressCoalescer.close();
      detachClientListeners();
      for (const [label, thunk] of [
        ["vad", () => closeNeuralVad()],
        ["rtc", () => rtc?.close?.()],
        ["appServer", () => appServer?.close?.()],
        ["duplex", () => duplex?.close?.()],
        ["stack", () => stack?.close?.()],
      ]) {
        try {
          await withTimeout(Promise.resolve().then(thunk), timing.closeMs, `${label} close did not settle`);
        } catch (error) { // no-excuse-ok: catch - teardown continues; the first cause is preserved.
          events.emit("teardown-error", { target: label, code: codeOf(error), message: messageOf(error) });
        }
      }
      detachListeners();
      closing = false;
      if (state !== "CLOSED") {
        try {
          transition("CLOSED", { code, reason, terminal: Boolean(terminal) });
        } catch {
          state = "CLOSED";
        }
      }
      events.emit("closed", snapshot());
      return snapshot();
    })();
    return closePromise;
  }

  async function stop({ reason = "owner_stop" } = {}) {
    if (state === "CLOSED") return snapshot();
    return closeInternal({ code: "CALL_CLOSED", reason, terminal: true });
  }

  return {
    on(event, handler) {
      events.on(event, handler);
      return () => events.off(event, handler);
    },
    off(event, handler) {
      events.off(event, handler);
    },
    start,
    bargeIn,
    reportLaneProgress,
    announceReport,
    stop,
    waitForState,
    snapshot,
    get state() {
      return state;
    },
    get fallbackLatched() {
      return fallbackLatched;
    },
  };
}
