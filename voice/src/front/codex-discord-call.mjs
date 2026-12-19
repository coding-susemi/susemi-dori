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
import { FRAME_BYTES, rms } from "../core/pcm.mjs";
import { createBargeInGuard, normalizeNoiseGuardConfig } from "../core/noise-guard.mjs";
import { safeCode, safeEnum, safeText, safeDetail } from "../core/log-safety.mjs";
import { resolveTtsConfig } from "../../tts/engine-config.mjs";
import { buildRealtimeStart } from "./codex-live-prompts.mjs";
import { createSpeechDrainQueue, normalizeSpeechDrainConfig } from "./speech-drain.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const VOICE_ROOT = resolve(HERE, "../..");

export const CALL_STATES = Object.freeze(["ADMIT", "LIVE_STARTING", "LIVE", "SWITCHING", "LOCAL", "CLOSED"]);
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
  "GPU_BUSY_GAME_ACTIVE",
  "WMI_QUERY_FAILED",
]);
/** Only a trusted Live quota or a lost Live lane may switch to the local pipeline. */
export const FALLBACK_TRIGGER_CODES = Object.freeze(["LIVE_SIN_QUOTA", "LIVE_UNAVAILABLE"]);
/** Privacy, DAVE, and backing-thread safety faults end the call; they never fall back. */
export const TERMINAL_FAULT_CODES = Object.freeze(["LIVE_UNSAFE", "PRIVACY_GATE_VIOLATION", "DAVE_DECRYPT_BLOCKED"]);
export const BARGE_IN_RMS = 0.04;
/** Terminal call-side delegation records kept for duplicate suppression; tombstones live in the handoff. */
const DELEGATED_TERMINAL_LIMIT = 128;
const DEFAULT_CLOSE_TIMEOUT_MS = 8_000;
export const DEFAULT_READY_TIMEOUT_MS = 45_000;
const LOCAL_USAGE_UNKNOWN = null;

const ALLOWED_TRANSITIONS = Object.freeze({
  ADMIT: Object.freeze(["LIVE_STARTING", "CLOSED"]),
  LIVE_STARTING: Object.freeze(["LIVE", "SWITCHING", "CLOSED"]),
  LIVE: Object.freeze(["SWITCHING", "CLOSED"]),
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
  try {
    noiseGuardConfig = normalizeNoiseGuardConfig(call.noiseGuard);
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
  const epoch = randomUUID();
  const stats = {
    delegations: 0,
    deliveries: 0,
    duplicatesIgnored: 0,
    aliases: 0,
    queueRejections: 0,
    completions: 0,
    statuses: {},
    bargeIns: 0,
    resubmissions: 0,
    localModelLoads: 0,
    testTones: 0,
    notices: 0,
    backingSettlements: 0,
    backingSettlementReuses: 0,
    backingGuardRefusals: 0,
    backingGuardFailClosed: 0,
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

  function on(emitter, event, handler) {
    if (typeof emitter?.on !== "function") return;
    emitter.on(event, handler);
    listeners.push([emitter, event, handler]);
  }

  function detachListeners() {
    for (const [emitter, event, handler] of listeners.splice(0)) emitter.off?.(event, handler);
  }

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
      playback: { gen: playbackGen, active: playbackActive, activeGen },
      noiseGuard: bargeInGuard.snapshot(),
      speechDrain: speechDrain.snapshot(),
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

  function attachDuplex(instance) {
    on(instance, "fault", (fault) => {
      void handleDuplexFault(fault).catch((error) => {
        events.emit("fault-handler-error", { code: codeOf(error), message: messageOf(error) });
      });
    });
    on(instance, "frames", (frames) => handleOwnerFrames(frames));
    on(instance, "playbackDrained", (payload) => {
      const drainedGen = payload?.gen;
      if (drainedGen !== undefined && drainedGen !== null && activeGen !== null && drainedGen !== activeGen) {
        return;
      }
      const resolvedGen = activeGen ?? drainedGen ?? null;
      playbackActive = false;
      activeGen = null;
      bargeInGuard.notePlaybackEnded(clock.now());
      speechDrain.notePlaybackDrained(resolvedGen);
      events.emit("playback-drained", { gen: resolvedGen });
    });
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
    on(instance, "realtime-stage", (payload) => recordRealtimeStage(payload, "event"));
    on(instance, "backing-turn-started", (payload) => events.emit("backing-turn-started", payload));
    on(instance, "backing-turn-completed", (payload) => events.emit("backing-turn-completed", payload));
    on(instance, "realtime-error", (payload) => {
      void handleLiveError(payload?.error ?? payload).catch((error) => {
        void closeObserved({ code: codeOf(error), reason: messageOf(error), terminal: true });
      });
    });
    on(instance, "realtime-closed", (payload) => {
      if (state !== "LIVE" || closing) return;
      triggerFallback({ code: "LIVE_UNAVAILABLE", message: `realtime closed: ${String(payload?.reason ?? "")}` });
    });
    on(instance, "unsafe", (error) => {
      if (state !== "LIVE" && state !== "LIVE_STARTING") return;
      const code = codeOf(error);
      // A broker fault may arrive as a LiveError or a plain `{code, message}` payload.
      const reason = typeof error?.message === "string" && error.message !== "" ? error.message : messageOf(error);
      // Stop new writes first, settle the handoff (guard_wait -> guard_refused, rest -> closed),
      // and only then let closeInternal run handoff.close().
      void settleHandoffUnsafe(code, reason)
        .then(() => closeInternal({ code, reason, terminal: true }))
        .catch((failure) => {
          void closeObserved({ code: codeOf(failure), reason: messageOf(failure), terminal: true });
        });
    });
    on(instance, "exit", (payload) => {
      // During LIVE_STARTING the pending startRealtime promise carries the typed failure; an
      // exit event there must not race a generic 429 into a local fallback.
      if (state !== "LIVE" || closing) return;
      triggerFallback({ code: "LIVE_UNAVAILABLE", message: messageOf(payload?.error ?? "codex app-server exited") });
    });
  }

  function attachRtc(instance) {
    on(instance, "event", (event) => handleRtcEvent(event));
    on(instance, "frame", (frame) => handleRtcFrame(frame));
    on(instance, "state", (state) => {
      // The sidecar's actual connection transition, never setAnswer returning.
      if (state === "connected") reportPeerStage?.();
    });
    on(instance, "channel", (payload) => {
      if (payload?.state === "open") reportChannelStage?.();
    });
    on(instance, "closed", () => {
      // Startup failures are typed by the pending rtc/start promises; only a lost LIVE lane
      // is a fallback trigger here.
      if (state !== "LIVE" || closing) return;
      triggerFallback({ code: "LIVE_UNAVAILABLE", message: "rtc peer closed unexpectedly" });
    });
  }

  async function handleDuplexFault(fault) {
    if (state === "CLOSED" || closing) return snapshot();
    return closeInternal({
      code: typeof fault?.code === "string" ? fault.code : "PRIVACY_GATE_VIOLATION",
      reason: typeof fault?.reason === "string" ? fault.reason : "duplex fault",
      terminal: true,
    });
  }

  function handleOwnerFrames(frames) {
    if (state !== "LIVE" || closing) return;
    // The owner's Discord audio is the Realtime model's only input; forward every frame in the
    // batch even after the first one starts the cut. One cut and one audit call per batch.
    let cutStarted = false;
    const nowMs = clock.now();
    for (const frame of Array.isArray(frames) ? frames : [frames]) {
      if (!(frame?.pcm instanceof Uint8Array) || frame.pcm.byteLength !== FRAME_BYTES) continue;
      const playing = playbackActive && activeGen !== null;
      let outboundPcm = frame.pcm;
      let shouldCut = false;
      if (noiseGuardConfig.enabled) {
        const decision = bargeInGuard.processFrame(frame.pcm, { nowMs, playbackActive: playing && !cutStarted });
        outboundPcm = decision.pcm;
        shouldCut = decision.shouldBargeIn;
      } else {
        shouldCut = playing && rms(frame) > BARGE_IN_RMS;
      }
      try {
        rtc?.sendAudio?.(outboundPcm);
      } catch (error) { // no-excuse-ok: catch - a closed lane is reported, not fatal to the call.
        events.emit("audio-send-error", { code: codeOf(error), message: messageOf(error) });
        continue;
      }
      if (!cutStarted && playing && shouldCut) {
        cutStarted = true;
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
    if (wrote > 0 && (!playbackActive || activeGen !== playbackGen)) {
      playbackActive = true;
      activeGen = playbackGen;
      speechDrain.notePlaybackStarted(playbackGen);
      events.emit("playback-started", { gen: playbackGen });
    }
  }

  function handleRtcEvent(event) {
    if (state !== "LIVE" || closing) return;
    switch (event?.kind) {
      case "delegation.created":
        void handleDelegation(event);
        break;
      case "turn.created":
        responseGen += 1;
        playbackGen = Math.max(playbackGen + 1, responseGen);
        acceptOutbound = true;
        events.emit("turn", { gen: playbackGen });
        break;
      case "turn.done":
        acceptOutbound = false;
        break;
      case "input_transcript.added":
        handoff?.noteOwnerUtterance?.({ text: String(event.text ?? ""), callEpoch: liveEpoch, at: clock.now() });
        events.emit("owner-transcript", { text: String(event.text ?? "") });
        break;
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
  function beforeBodyWrite() {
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
        // The speech sink may still hold a queued status after a close or a state change; only a
        // live, non-closing lane may append, and the refusal is the sink's typed error.
        if (rtc === null || state !== "LIVE" || closing) {
          throw new CallError("CALL_STATE", "appendSpeakable requires an open LIVE lane", { state });
        }
        return rtc.sendEvent(event);
      },
      beforeBodyWrite: () => beforeBodyWrite(),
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
      screenAvailable: false,
      ...(adapters.expectedSteerBuild ? { expectedSteerBuild: adapters.expectedSteerBuild } : {}),
      ...(adapters.confirmation ? { confirmation: adapters.confirmation } : {}),
      onNotice: (notice) => {
        events.emit("notice", notice);
        if (speakNotice !== undefined) {
          void Promise.resolve(speakNotice(notice)).catch((error) => {
            events.emit("notice-error", { code: codeOf(error), message: messageOf(error) });
          });
        }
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

  async function start() {
    if (started) throw new CallError("CALL_STATE", "start() may run only once");
    started = true;
    try {
      duplex = await openDuplex({
        guildId: config.guildId,
        channelId: config.channelId,
        ownerId: config.ownerId,
        daveEncryption: true,
      });
      attachDuplex(duplex);
      if (duplex?.fault) {
        await handleDuplexFault(duplex.fault);
        return snapshot();
      }
      transition("LIVE_STARTING");
      liveEpoch += 1;
      liveToken += 1;
      const token = liveToken;
      handoff = await createHandoff();
      appServer = await createAppServer();
      attachAppServer(appServer);
      await appServer.start();
      threadInfo = await appServer.startThread(config.codexAgentModel ? { model: config.codexAgentModel } : {});
      rtc = await createRtcClient();
      attachRtc(rtc);
      if (rtc?.ready !== undefined) {
        await withTimeout(Promise.resolve(rtc.ready), timing.readyMs, "rtc sidecar did not become ready");
      }
      const offer = await rtc.createOffer({ timeoutMs: timing.readyMs });
      const startInfo = buildRealtimeStart({
        voice: config.voice,
        model: config.codexAgentModel,
        agentInstructions: config.agentInstructions,
      });
      const opened = await appServer.startRealtime({
        sdp: offer.sdp,
        voice: startInfo.voice,
        model: startInfo.model,
        prompt: startInfo.prompt,
        realtimeStartInstructions: startInfo.realtimeStartInstructions,
        initialItems: startInfo.initialItems,
        onStage: (payload) => recordRealtimeStage(payload, "onStage"),
        mediaReady: async (answerSdp, reportStage) => {
          if (token !== liveToken || state !== "LIVE_STARTING") return false;
          const isCurrent = () => token === liveToken && state === "LIVE_STARTING";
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
            await rtc.setAnswer({ sdp: answerSdp, type: "answer" });
            // Standalone WebRTC control run: a bare waitForConnected leaves the sidecar at
            // peer_connected with oai-events closed (0/8 runs, 12-34s timeouts), while a
            // 400ms stats() heartbeat during the wait opens it in ~1s (6/6 runs). Keep the
            // heartbeat strictly scoped to this wait and never let it fail the call.
            if (typeof rtc?.stats === "function" && typeof setInterval === "function") {
              statsPoller = setInterval(() => {
                try {
                  const pending = rtc.stats({ timeoutMs: 2000 });
                  if (typeof pending?.catch === "function") pending.catch(() => {});
                } catch {
                  // Heartbeat is best-effort; the gate deadline still governs the wait.
                }
              }, 400);
              if (typeof statsPoller?.unref === "function") statsPoller.unref();
            }
            const connected = await rtc.waitForConnected({ timeoutMs: timing.readyMs });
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
      // A quota or close may have won the race while the SDP answer was in flight; a late
      // realtime-open must never resurrect the invalidated Live generation.
      if (token !== liveToken || state !== "LIVE_STARTING") return snapshot();
      realtimeInfo = opened;
      transition("LIVE", { threadId: opened?.threadId ?? threadInfo?.threadId ?? null });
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
    if (state !== "LIVE" && state !== "LIVE_STARTING") {
      return Promise.resolve({ switched: false, reason: `state:${state}` });
    }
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
    try {
      handoff?.close?.();
    } catch {
      /* handoff close is idempotent; its settled results are observed below */ // no-excuse-ok: catch
    }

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
    if (state !== "LIVE" && state !== "LIVE_STARTING") return;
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
      await closeInternal({ code, reason: message, terminal: true, ...(detail === null ? {} : { detail }) });
      return;
    }
    if (FALLBACK_TRIGGER_CODES.includes(code)) {
      triggerFallback({ code, message });
      return;
    }
    // Generic failures (an ordinary HTTP 429, a start/protocol failure) never switch engines.
    await closeInternal({ code, reason: message, terminal: true, ...(detail === null ? {} : { detail }) });
  }

  function closeInternal({ code, reason, terminal, detail = null }) {
    if (closePromise !== null) return closePromise;
    closing = true;
    liveToken += 1;
    const closingGen = activeGen ?? (playbackGen > 0 ? playbackGen : null);
    playbackActive = false;
    acceptOutbound = false;
    activeGen = null;
    speechDrain.close();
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
      if (closingGen !== null) {
        try {
          duplex?.stopPlayback?.(closingGen);
        } catch {
          /* player already stopped */ // no-excuse-ok: catch
        }
      }
      try {
        handoff?.close?.();
      } catch {
        /* handoff close is idempotent */ // no-excuse-ok: catch
      }
      for (const [label, thunk] of [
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
