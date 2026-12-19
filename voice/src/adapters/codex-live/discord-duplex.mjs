// Discord DAVE duplex media adapter for Codex Live: 48 kHz stereo PCM out, 20 ms Opus in.
// allow: SIZE_OK — Todo 4/10's deliverable contract fixes one adapter file; the receive
// normalizer, privacy/DAVE gate timers, generation fence, and player ownership share one mutable
// gate/fence state; splitting them would export internals or duplicate the security gates.
// Receive packets are normalized from AudioPacket/Buffer and reblocked to exact 20 ms frames.
// Both directions require the owner-only room and fresh DAVE decryption counters; a violation
// hard-stops the player, drops pending media, and never falls back to a local audio path.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import * as discordVoice from "@discordjs/voice";
import { openReceiveSession } from "../../../discord/receive-session.mjs";
import { inspectDaveState } from "../../../discord/dave-observer.mjs";
import { FRAME_BYTES, PCM } from "../../core/pcm.mjs";

const require = createRequire(import.meta.url);
const OPUS_SAMPLES_20MS = 960;
const OPUS_FRAME_MS = 20;
const OPUS_QUANTUM_BYTES = 480;
const MAX_OPUS_PACKET_BYTES = 4096;
const RTP_SEQUENCE_MOD = 0x1_0000;
const RTP_TIMESTAMP_MOD = 0x1_0000_0000;
export const PRIVACY_GATE_VIOLATION = "PRIVACY_GATE_VIOLATION";
export const DAVE_DECRYPT_BLOCKED = "DAVE_DECRYPT_BLOCKED";
export const DEFAULT_FAILURE_TOLERANCE = 36;
export const DEFAULT_DECRYPT_GRACE_MS = 2_000;
export const DEFAULT_FAILURE_RUN_GRACE_MS = 2_000;
export const DEFAULT_TAIL_PADDING_MS = 0;
export const DEFAULT_MAX_HOLD_FRAMES = 30;
export const SILENCE_PCM_20MS = Buffer.alloc(FRAME_BYTES);
export const DUPLEX_RECONNECT_DEFAULTS = Object.freeze({
  enabled: false,
  disconnectGraceMs: 5_000,
  maxRejoinAttempts: 5,
  backoffMs: Object.freeze([1000, 2000, 4000, 8000, 15000]),
  daveReadyTimeoutMs: 15_000,
  davePollIntervalMs: 250,
});
const SYSTEM_CLOCK = Object.freeze({
  now: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => clearTimeout(id),
});

function parseNonNegativeNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  if (value < 0) throw new RangeError(`${name} must be >= 0`);
  return value;
}

function parsePositiveNumber(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  if (value <= 0) throw new RangeError(`${name} must be > 0`);
  return value;
}

function parsePositiveInt(value, name) {
  if (typeof value !== "number" || !Number.isInteger(value)) throw new TypeError(`${name} must be an integer`);
  if (value < 1) throw new RangeError(`${name} must be >= 1`);
  return value;
}

function normalizeReconnectOptions(input, defaultDaveReadyTimeoutMs = DUPLEX_RECONNECT_DEFAULTS.daveReadyTimeoutMs) {
  const readyTimeout = parsePositiveNumber(defaultDaveReadyTimeoutMs, "daveReadyTimeoutMs");
  if (input === undefined || input === null || input === false) {
    return Object.freeze({ ...DUPLEX_RECONNECT_DEFAULTS, enabled: false, daveReadyTimeoutMs: readyTimeout });
  }
  if (input === true) {
    return Object.freeze({ ...DUPLEX_RECONNECT_DEFAULTS, enabled: true, daveReadyTimeoutMs: readyTimeout });
  }
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("reconnect must be a boolean or config object");
  }
  const enabled = input.enabled === undefined ? false : input.enabled;
  if (typeof enabled !== "boolean") throw new TypeError("reconnect.enabled must be a boolean");
  const disconnectGraceMs = input.disconnectGraceMs === undefined
    ? DUPLEX_RECONNECT_DEFAULTS.disconnectGraceMs
    : parseNonNegativeNumber(input.disconnectGraceMs, "reconnect.disconnectGraceMs");
  const rawMaxAttempts = input.maxRejoinAttempts !== undefined ? input.maxRejoinAttempts : input.maxAttempts;
  const maxRejoinAttempts = rawMaxAttempts === undefined
    ? DUPLEX_RECONNECT_DEFAULTS.maxRejoinAttempts
    : parsePositiveInt(rawMaxAttempts, "reconnect.maxRejoinAttempts");
  let backoffMs = DUPLEX_RECONNECT_DEFAULTS.backoffMs;
  if (input.backoffMs !== undefined) {
    if (!Array.isArray(input.backoffMs) || input.backoffMs.length === 0) {
      throw new TypeError("reconnect.backoffMs must be a non-empty array of non-negative finite numbers");
    }
    backoffMs = Object.freeze(input.backoffMs.map((ms, idx) => parseNonNegativeNumber(ms, `reconnect.backoffMs[${idx}]`)));
  }
  const daveReadyTimeoutMs = input.daveReadyTimeoutMs === undefined
    ? readyTimeout
    : parsePositiveNumber(input.daveReadyTimeoutMs, "reconnect.daveReadyTimeoutMs");
  const davePollIntervalMs = input.davePollIntervalMs === undefined
    ? DUPLEX_RECONNECT_DEFAULTS.davePollIntervalMs
    : parsePositiveNumber(input.davePollIntervalMs, "reconnect.davePollIntervalMs");
  return Object.freeze({
    enabled,
    disconnectGraceMs,
    maxRejoinAttempts,
    backoffMs,
    daveReadyTimeoutMs,
    davePollIntervalMs,
  });
}

function sleepClock(clock, ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clock.clearTimeout?.(timer);
      timer = null;
      resolve(false);
    };
    const onDone = () => {
      if (settled) return;
      settled = true;
      timer = null;
      signal?.removeEventListener?.("abort", onAbort);
      resolve(true);
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    timer = clock.setTimeout(onDone, ms);
    timer?.unref?.();
  });
}

async function pollDaveReady(connection, {
  timeoutMs = DUPLEX_RECONNECT_DEFAULTS.daveReadyTimeoutMs,
  intervalMs = DUPLEX_RECONNECT_DEFAULTS.davePollIntervalMs,
  clock = SYSTEM_CLOCK,
  signal = null,
} = {}) {
  if (signal?.aborted) return false;
  const deadline = clock.now() + timeoutMs;
  for (;;) {
    const dave = connection?.state?.networking?.state?.dave;
    if (dave && Number(dave.protocolVersion ?? 0) > 0 && dave.session?.ready === true) return true;
    if (signal?.aborted) return false;
    const remaining = deadline - clock.now();
    if (remaining <= 0) return false;
    const ok = await sleepClock(clock, Math.min(intervalMs, remaining), signal);
    if (!ok) return false;
  }
}

export class DuplexFault extends Error {
  constructor(code, reason, detail = {}) {
    super(`${code}: ${reason}`);
    this.name = "DuplexFault";
    this.code = code;
    this.reason = reason;
    this.detail = detail;
  }
}

export function unwrapSequence16(previous, raw) {
  if (!Number.isInteger(raw) || raw < 0 || raw > 0xffff) throw new TypeError("Invalid RTP sequence");
  if (previous === null) return raw;
  let delta = (raw - (previous % RTP_SEQUENCE_MOD) + RTP_SEQUENCE_MOD) % RTP_SEQUENCE_MOD;
  if (delta > RTP_SEQUENCE_MOD / 2) delta -= RTP_SEQUENCE_MOD;
  return previous + delta;
}

export function unwrapTimestamp32(previous, raw) {
  if (!Number.isInteger(raw) || raw < 0 || raw > 0xffffffff) throw new TypeError("Invalid RTP timestamp");
  if (previous === null) return raw;
  let delta = (raw - (previous % RTP_TIMESTAMP_MOD) + RTP_TIMESTAMP_MOD) % RTP_TIMESTAMP_MOD;
  if (delta > RTP_TIMESTAMP_MOD / 2) delta -= RTP_TIMESTAMP_MOD;
  return previous + delta;
}

function assertPayload(payload) {
  if (payload.byteLength === 0 || payload.byteLength > MAX_OPUS_PACKET_BYTES) {
    throw new TypeError("Invalid Opus payload size");
  }
  return payload;
}

/** Normalizes @discordjs/voice AudioPacket objects and legacy raw Opus Buffer payloads. */
export function normalizeAudioPacket(input) {
  if (input instanceof Uint8Array) {
    return { payload: assertPayload(Buffer.from(input)), sequence: null, timestamp: null, ssrc: null };
  }
  if (!input || typeof input !== "object" || !(input.payload instanceof Uint8Array)) {
    throw new TypeError("Expected an AudioPacket payload or an Opus Buffer");
  }
  const fields = [["sequence", 0xffff], ["timestamp", 0xffffffff], ["ssrc", 0xffffffff]];
  const normalized = { sequence: null, timestamp: null, ssrc: null };
  for (const [name, max] of fields) {
    const value = input[name];
    if (value === undefined || value === null) continue;
    if (!Number.isInteger(value) || value < 0 || value > max) throw new TypeError(`Invalid RTP ${name}`);
    normalized[name] = value;
  }
  return { payload: assertPayload(Buffer.from(input.payload)), ...normalized };
}

/** Returns the first occupancy violation, or null when the room is exactly owner + this bot. */
export function roomOccupancyError(occupants, { ownerId, botId }) {
  if (!(occupants instanceof Map) || occupants.size === 0) {
    return { code: PRIVACY_GATE_VIOLATION, reason: "ROOM_NOT_EXCLUSIVE", detail: "members_unknown" };
  }
  const owner = occupants.get(ownerId);
  if (!owner) return { code: PRIVACY_GATE_VIOLATION, reason: "OWNER_ABSENT" };
  if (owner.bot === true) return { code: PRIVACY_GATE_VIOLATION, reason: "OWNER_IS_BOT" };
  if (!occupants.has(botId)) {
    return { code: PRIVACY_GATE_VIOLATION, reason: "ROOM_NOT_EXCLUSIVE", detail: "bot_absent" };
  }
  for (const [id, member] of occupants) {
    if (id === ownerId || id === botId) continue;
    return { code: PRIVACY_GATE_VIOLATION, reason: "ROOM_NOT_EXCLUSIVE", memberId: id, memberIsBot: member?.bot === true };
  }
  return null;
}

/** Full DAVE snapshot: the subscribe baseline, gate decision, and ops-log line all use this shape. */
export function daveSnapshot(state) {
  const successes = state?.daveDecryptedPackets ?? 0;
  const failures = state?.decryptFailures ?? 0;
  return {
    successes,
    failures,
    attempts: state?.nativeStats?.attempts ?? successes + failures,
    passthroughs: state?.unencryptedPassthroughPackets ?? 0,
    consecutiveFailures: state?.wrapper?.consecutiveFailures ?? 0,
    failureTolerance: state?.wrapper?.failureTolerance ?? DEFAULT_FAILURE_TOLERANCE,
    pendingTransitions: state?.wrapper?.pendingTransitionIds ?? [],
    reinitialized: state?.wrapper?.reinitializing ?? false,
    lastTransitionId: state?.wrapper?.lastTransitionId ?? null,
    sessionReady: state?.daveSessionReady === true,
    protocolVersion: state?.daveProtocolVersion ?? 0,
    passthroughDisabled: state?.passthroughDisabled === true,
  };
}

/**
 * Hard security invariants. Total decryptFailures is deliberately NOT here: one MLS transition
 * failure is transient, while passthrough, disabled DAVE, or a consecutive-failure storm still block.
 */
export function hardDaveBlockers(current) {
  if (current?.daveSessionPresent !== true) return ["DAVE_SESSION_ABSENT"];
  if (current.daveSessionReady !== true) return ["DAVE_SESSION_NOT_READY"];
  if ((current.daveProtocolVersion ?? 0) <= 0) return ["DAVE_PROTOCOL_UNSUPPORTED"];
  if (current.passthroughDisabled !== true) return ["DAVE_PASSTHROUGH_ENABLED"];
  if ((current.unencryptedPassthroughPackets ?? 0) > 0) return ["DAVE_PASSTHROUGH_ONLY"];
  const tolerance = current.wrapper?.failureTolerance ?? DEFAULT_FAILURE_TOLERANCE;
  if ((current.wrapper?.consecutiveFailures ?? 0) > tolerance) return ["DAVE_CONSECUTIVE_FAILURES_EXCEEDED"];
  return [];
}

export function createDaveGateState(current) {
  const baseline = daveSnapshot(current);
  return {
    baseline,
    lastSuccesses: baseline.successes,
    lastFailures: baseline.failures,
    lastAttempts: baseline.attempts,
    lastConsecutiveFailures: baseline.consecutiveFailures,
    lastActivityAt: null,
    flowStartedAt: null,
    flowSuccesses: baseline.successes,
    runStartedAt: null,
    packets: 0,
  };
}

/**
 * Stateful gate over dave-observer counters. Activity is any delivered AudioData OR counter growth
 * (attempts/failures/successes/consecutiveFailures), so failed packets that never emit data still
 * age the run. Genuine silence (no data, no counter growth) never does. A new failure run blocks
 * only after failureRunGraceMs of continuous activity without decrypt progress; a sustained
 * zero-decrypt activity flow blocks after decryptGraceMs. Total decryptFailures alone never blocks.
 */
export function evaluateDaveGate({
  state, current, now, packetFlowing = false,
  decryptGraceMs = DEFAULT_DECRYPT_GRACE_MS, failureRunGraceMs = DEFAULT_FAILURE_RUN_GRACE_MS,
}) {
  const hard = hardDaveBlockers(current);
  if (hard.length > 0) return { reason: hard[0], blockers: hard, state, toleratedFailure: false };
  const snapshot = daveSnapshot(current);
  const next = { ...state };
  const toleratedFailure = snapshot.failures > state.lastFailures;
  const successProgress = snapshot.successes > state.lastSuccesses;
  const counterReset = snapshot.successes < state.lastSuccesses;
  const counterActivity = snapshot.attempts > state.lastAttempts ||
    snapshot.failures > state.lastFailures ||
    snapshot.consecutiveFailures !== state.lastConsecutiveFailures ||
    successProgress || counterReset;
  const activity = packetFlowing || counterActivity;
  next.lastSuccesses = snapshot.successes;
  next.lastFailures = snapshot.failures;
  next.lastAttempts = snapshot.attempts;
  next.lastConsecutiveFailures = snapshot.consecutiveFailures;
  if (successProgress || counterReset) {
    next.flowStartedAt = now;
    next.flowSuccesses = snapshot.successes;
    next.runStartedAt = null;
  }
  if (!activity) return { reason: null, blockers: [], state: next, toleratedFailure };
  if (next.lastActivityAt === null || now - next.lastActivityAt > decryptGraceMs) {
    next.flowStartedAt = now;
    next.flowSuccesses = snapshot.successes;
    next.runStartedAt = null;
  }
  next.lastActivityAt = now;
  if (packetFlowing) next.packets += 1;
  if (snapshot.consecutiveFailures > state.baseline.consecutiveFailures && !successProgress && !counterReset) {
    if (next.runStartedAt === null) next.runStartedAt = now;
    else if (now - next.runStartedAt > failureRunGraceMs) {
      return { reason: "DAVE_FAILURE_RUN_SUSTAINED", blockers: ["DAVE_FAILURE_RUN_SUSTAINED"], state: next, toleratedFailure };
    }
  } else if (!successProgress && !counterReset) {
    next.runStartedAt = null;
  }
  if (now - next.flowStartedAt > decryptGraceMs && snapshot.successes <= next.flowSuccesses) {
    return { reason: "DAVE_NO_DECRYPTS", blockers: ["DAVE_NO_DECRYPTS"], state: next, toleratedFailure };
  }
  return { reason: null, blockers: [], state: next, toleratedFailure };
}

export function createOpusCodec() {
  const { OpusEncoder } = require("@discordjs/opus");
  return new OpusEncoder(PCM.sampleRate, PCM.channels);
}

function assertEpoch(epoch) {
  if ((typeof epoch === "string" && epoch.length > 0) || (Number.isSafeInteger(epoch) && epoch >= 0)) return epoch;
  throw new TypeError("epoch must be a non-empty string or a non-negative safe integer");
}

function drainAndDestroy(stream) {
  if (stream === null) return;
  while (stream.read() !== null) { /* flush buffered Opus packets before destroy */ }
  stream.destroy();
}

/**
 * Opens one DAVE-enabled Discord session and returns its duplex media adapter.
 * Tests inject the ClientClass/joinVoice/waitReady/sodiumReady/waitForDaveReady hooks.
 */
export async function openDiscordDuplex({
  token,
  guildId,
  channelId,
  ownerId,
  daveEncryption = true,
  selfMute = false,
  selfDeaf = false,
  includeTypingIntent = false,
  daveReadyTimeoutMs = 15_000,
  hooks = {},
  voice = discordVoice,
  codecFactory = createOpusCodec,
  opsLog = null,
  clock = SYSTEM_CLOCK,
  decryptGraceMs = DEFAULT_DECRYPT_GRACE_MS,
  failureRunGraceMs = DEFAULT_FAILURE_RUN_GRACE_MS,
  watchdogIntervalMs = 250,
  reconnect = undefined,
  tailPaddingMs = DEFAULT_TAIL_PADDING_MS,
  maxHoldFrames = DEFAULT_MAX_HOLD_FRAMES,
} = {}) {
  if (daveEncryption !== true) throw new TypeError("discord-duplex requires daveEncryption:true");
  if (selfMute !== false || selfDeaf !== false) {
    throw new TypeError("discord-duplex requires selfMute:false and selfDeaf:false");
  }
  const reconnectConfig = normalizeReconnectOptions(reconnect, daveReadyTimeoutMs);
  const normalizedTailMs = parseNonNegativeNumber(tailPaddingMs, "tailPaddingMs");
  const normalizedHoldFrames = parsePositiveInt(maxHoldFrames, "maxHoldFrames");
  const normalizedTypingIntent = includeTypingIntent === true;
  const { waitForDaveReady: waitDave = pollDaveReady, ...sessionHooks } = hooks;
  const session = await openReceiveSession({
    guildId, channelId, ownerId, token, daveEncryption, selfMute, selfDeaf,
    includeTypingIntent: normalizedTypingIntent, hooks: sessionHooks,
  });
  let daveReady = false;
  try {
    daveReady = await waitDave(session.connection, {
      timeoutMs: reconnectConfig.daveReadyTimeoutMs,
      intervalMs: reconnectConfig.davePollIntervalMs,
      clock,
    });
  } catch {
    /* readiness probe threw; fail closed and tear down the receive session */ // no-excuse-ok: catch
    await session.close();
    throw new DuplexFault(DAVE_DECRYPT_BLOCKED, "DAVE_READINESS_CHECK_FAILED");
  }
  if (!daveReady) {
    await session.close();
    throw new DuplexFault(DAVE_DECRYPT_BLOCKED, "DAVE_SESSION_NOT_READY");
  }
  return createDiscordDuplex({
    session,
    ownerId,
    voice,
    codecFactory,
    opsLog,
    clock,
    decryptGraceMs,
    failureRunGraceMs,
    watchdogIntervalMs,
    waitForDaveReady: waitDave,
    daveReadyTimeoutMs: reconnectConfig.daveReadyTimeoutMs,
    reconnect: reconnectConfig,
    tailPaddingMs: normalizedTailMs,
    maxHoldFrames: normalizedHoldFrames,
  });
}

/** Builds the media adapter over an already-open receive session (mockable without a gateway). */
export function createDiscordDuplex({
  session, ownerId = session.ownerId, botId, voice = discordVoice, codecFactory = createOpusCodec,
  opsLog = null, clock = SYSTEM_CLOCK,
  decryptGraceMs = DEFAULT_DECRYPT_GRACE_MS, failureRunGraceMs = DEFAULT_FAILURE_RUN_GRACE_MS,
  watchdogIntervalMs = 250,
  waitForDaveReady = pollDaveReady,
  daveReadyTimeoutMs = 15_000,
  reconnect = undefined,
  tailPaddingMs = DEFAULT_TAIL_PADDING_MS,
  maxHoldFrames = DEFAULT_MAX_HOLD_FRAMES,
} = {}) {
  const reconnectConfig = normalizeReconnectOptions(reconnect, daveReadyTimeoutMs);
  const normalizedTailMs = parseNonNegativeNumber(tailPaddingMs, "tailPaddingMs");
  const normalizedHoldFrames = parsePositiveInt(maxHoldFrames, "maxHoldFrames");
  if (typeof waitForDaveReady !== "function") throw new TypeError("waitForDaveReady must be a function");
  const adapter = new EventEmitter();
  const { guildId, channelId, client } = session;
  let connection = session.connection;
  const resolvedBotId = botId ?? client?.user?.id ?? connection?.joinConfig?.selfId;
  if (!resolvedBotId) throw new TypeError("discord-duplex requires a resolvable bot id");
  const IdleStatus = voice.AudioPlayerStatus?.Idle ?? "idle";
  const ConnectionStatus = {
    Ready: voice.VoiceConnectionStatus?.Ready ?? "ready",
    Disconnected: voice.VoiceConnectionStatus?.Disconnected ?? "disconnected",
    Signalling: voice.VoiceConnectionStatus?.Signalling ?? "signalling",
    Connecting: voice.VoiceConnectionStatus?.Connecting ?? "connecting",
    Destroyed: voice.VoiceConnectionStatus?.Destroyed ?? "destroyed",
  };

  const occupants = new Map();
  function rebuildOccupants(currentState = inspectDaveState(connection, ownerId)) {
    occupants.clear();
    const channel = session.channel ?? client?.channels?.cache?.get?.(channelId) ?? null;
    const hasChannelMembers = Boolean(
      channel?.members && typeof channel.members.values === "function" && channel.members.size > 0,
    );
    if (hasChannelMembers) {
      for (const member of channel.members.values()) {
        if (member?.id) occupants.set(member.id, { bot: member.user?.bot === true });
      }
    }
    for (const id of currentState?.connectedClients ?? []) {
      if (hasChannelMembers && id === ownerId) continue;
      if (!occupants.has(id)) {
        occupants.set(id, { bot: id === resolvedBotId ? true : id === ownerId ? false : null });
      }
    }
    occupants.set(resolvedBotId, { bot: true });
  }
  rebuildOccupants();

  const player = voice?.createAudioPlayer?.();
  if (!player || typeof player.play !== "function" || typeof player.stop !== "function") {
    throw new TypeError("discord-duplex requires a valid audio player");
  }
  let subscription = connection?.subscribe?.(player) ?? null;
  let attachedConnection = null;
  let connectionStateHandler = null;
  const fenced = new Set();
  const stats = {
    packets: 0, frames: 0, opusPackets: 0, tailOpusPackets: 0, pausedDroppedFrames: 0,
    malformedPackets: 0, decodeErrors: 0, streamErrors: 0, freshDecrypts: 0,
    staleWrites: 0, toleratedFailures: 0, watchdogChecks: 0,
    reconnectStarts: 0, rejoinAttempts: 0, reconnections: 0,
  };
  let fault = null, closed = false, detached = false, occupied = false;
  let mediaSuspended = false, recoveringPromise = null, recoveryAbort = null, activeStageCleanup = null;
  let receiveStream = null, streamHandlers = null, currentStream = null, currentGen = -1, activeEpoch = null;
  let paused = false, pausedHoldQueue = [], pausedEndPending = false;
  let stoppingPlayer = false, outputSequence = 0, watchdogTimer = null;
  let rtpSequence = null, rtpTimestamp = null, firstSsrc = null;
  let pendingPcm = Buffer.alloc(0), pendingTimestamp = 0, pendingSequence = null, pendingSsrc = null;
  let daveGate = createDaveGateState(inspectDaveState(connection, ownerId));
  let decoder = null, encoder = null;

  function logDave(event, extra = {}, current = inspectDaveState(connection, ownerId)) {
    if (typeof opsLog?.line !== "function") return;
    try {
      const payload = {
        at: new Date().toISOString(), event, ...daveSnapshot(current),
        streamErrors: stats.streamErrors, packets: stats.packets, freshDecrypts: stats.freshDecrypts, ...extra,
      };
      opsLog.line(`dave: ${JSON.stringify(payload)}`);
      for (const line of session.debugCapture?.tagLines?.("DAVE", 40) ?? []) opsLog.line(`dave-debug: ${line}`);
    } catch {
      /* operational logging is best-effort and must never mask a media fault */ // no-excuse-ok: catch
    }
  }

  function clearPauseState() {
    paused = false;
    pausedHoldQueue = [];
    pausedEndPending = false;
  }

  function abortRecoverySync() {
    const controller = recoveryAbort;
    recoveryAbort = null;
    if (activeStageCleanup !== null) {
      const cleanup = activeStageCleanup;
      activeStageCleanup = null;
      cleanup();
    }
    controller?.abort();
  }

  function detachConnection() {
    if (attachedConnection !== null && connectionStateHandler !== null) {
      attachedConnection.off?.("stateChange", connectionStateHandler);
    }
    attachedConnection = null;
    connectionStateHandler = null;
  }

  function attachConnection(target) {
    detachConnection();
    if (!target || typeof target.on !== "function") return;
    attachedConnection = target;
    connectionStateHandler = (oldState, newState) => onConnectionStateChange(target, oldState, newState);
    target.on("stateChange", connectionStateHandler);
  }

  function fail(code, reason, detail = {}) {
    if (fault !== null) return fault;
    mediaSuspended = true;
    abortRecoverySync();
    fault = new DuplexFault(code, reason, detail);
    stopWatchdog();
    stopInput();
    stopActivePlayback();
    pendingPcm = Buffer.alloc(0);
    logDave("fault", { code, reason });
    adapter.emit("fault", fault);
    return fault;
  }

  function checkGates(packetFlowing = false) {
    if (closed || fault !== null) return fault;
    const occupancy = roomOccupancyError(occupants, { ownerId, botId: resolvedBotId });
    if (occupancy !== null) return fail(occupancy.code, occupancy.reason, occupancy);
    const current = inspectDaveState(connection, ownerId);
    const fresh = Math.max(0, (current.daveDecryptedPackets ?? 0) - daveGate.lastSuccesses);
    if (fresh > 0) {
      stats.freshDecrypts += fresh;
      adapter.emit("daveFresh", { fresh, total: current.daveDecryptedPackets });
    }
    const outcome = evaluateDaveGate({ state: daveGate, current, now: clock.now(), packetFlowing, decryptGraceMs, failureRunGraceMs });
    daveGate = outcome.state;
    if (outcome.reason !== null) {
      return fail(DAVE_DECRYPT_BLOCKED, outcome.reason, { blockers: outcome.blockers, snapshot: daveSnapshot(current) });
    }
    if (outcome.toleratedFailure) {
      stats.toleratedFailures += 1;
      logDave("transient_failure", { tolerated: true }, current);
    }
    if (!occupied) {
      occupied = true;
      ensureSubscribed();
      adapter.emit("gateOpen", { occupied: true });
    }
    return null;
  }

  function scheduleWatchdog() {
    if (closed || fault !== null || mediaSuspended || watchdogTimer !== null) return;
    watchdogTimer = clock.setTimeout(() => {
      watchdogTimer = null;
      if (closed || fault !== null || mediaSuspended) return;
      stats.watchdogChecks += 1;
      try {
        checkGates(false);
      } finally {
        scheduleWatchdog();
      }
    }, watchdogIntervalMs);
    watchdogTimer?.unref?.();
  }

  function stopWatchdog() {
    if (watchdogTimer === null) return;
    clock.clearTimeout?.(watchdogTimer);
    watchdogTimer = null;
  }

  function stopInput() {
    const stream = receiveStream;
    const handlers = streamHandlers;
    receiveStream = null;
    streamHandlers = null;
    if (stream === null) return;
    for (const [event, handler] of handlers ?? []) stream.off?.(event, handler);
    try {
      stream.destroy();
    } catch {
      /* the receive stream may already be closed */ // no-excuse-ok: catch
    }
  }

  function stopActivePlayback() {
    clearPauseState();
    const stream = currentStream;
    currentStream = null;
    if (stream === null) return;
    stoppingPlayer = true;
    try {
      player.stop(true);
    } finally {
      stoppingPlayer = false;
      drainAndDestroy(stream);
    }
  }

  function isRecoveryCancelled(signal) {
    return closed || detached || fault !== null || signal.aborted;
  }

  function waitSoftGrace(targetConn, signal) {
    if (isRecoveryCancelled(signal)) return Promise.resolve(false);
    if (reconnectConfig.disconnectGraceMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const cleanup = () => {
        if (timer !== null) {
          clock.clearTimeout?.(timer);
          timer = null;
        }
        targetConn?.off?.("stateChange", onState);
        signal.removeEventListener("abort", onAbort);
        if (activeStageCleanup === onAbort) activeStageCleanup = null;
      };
      const finish = (recovered) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(recovered);
      };
      const onState = (_oldState, nextState) => {
        const status = nextState?.status;
        if (status === ConnectionStatus.Ready) {
          finish(true);
        } else if (status === ConnectionStatus.Destroyed) {
          finish(false);
        } else if (status === ConnectionStatus.Signalling || status === ConnectionStatus.Connecting) {
          /* transitioning toward Ready within the grace window */
        }
      };
      const onAbort = () => finish(false);
      activeStageCleanup = onAbort;
      targetConn?.on?.("stateChange", onState);
      signal.addEventListener("abort", onAbort, { once: true });
      timer = clock.setTimeout(() => finish(false), reconnectConfig.disconnectGraceMs);
      timer?.unref?.();
    });
  }

  function rebindConnection(nextConnection) {
    detachConnection();
    stopInput();
    try {
      subscription?.unsubscribe?.();
    } catch {
      /* previous player subscription may already be unsubscribed */ // no-excuse-ok: catch
    }
    connection = nextConnection;
    subscription = connection?.subscribe?.(player) ?? null;
    attachConnection(connection);
  }

  async function runRecovery(signal) {
    let attempts = 0;
    let mode = "soft";
    const softRecovered = await waitSoftGrace(connection, signal);
    if (isRecoveryCancelled(signal)) return { ok: false, fault };

    if (!softRecovered) {
      mode = "rejoin";
      if (typeof session.rejoinVoice !== "function") {
        fail(DAVE_DECRYPT_BLOCKED, "REJOIN_UNAVAILABLE");
        return { ok: false, fault };
      }
      let rejoined = false;
      for (let idx = 0; idx < reconnectConfig.maxRejoinAttempts; idx += 1) {
        if (isRecoveryCancelled(signal)) return { ok: false, fault };
        const delayMs = reconnectConfig.backoffMs[Math.min(idx, reconnectConfig.backoffMs.length - 1)];
        const waited = await sleepClock(clock, delayMs, signal);
        if (!waited || isRecoveryCancelled(signal)) return { ok: false, fault };
        attempts = idx + 1;
        stats.rejoinAttempts += 1;
        try {
          const result = await session.rejoinVoice({
            channelId,
            guildId,
            daveEncryption: true,
            selfDeaf: false,
            selfMute: false,
          });
          if (isRecoveryCancelled(signal)) return { ok: false, fault };
          const nextConn = result?.connection ?? session.connection;
          if (!nextConn) throw new Error("rejoinVoice returned no connection");
          rebindConnection(nextConn);
          rejoined = true;
          break;
        } catch (error) {
          if (isRecoveryCancelled(signal)) return { ok: false, fault };
          const code = error?.code ?? null;
          logDave("rejoin_attempt_failed", { attempt: attempts, code });
          if (code === "DAVE_REQUIRED" || code === "SESSION_CLOSED") {
            fail(DAVE_DECRYPT_BLOCKED, code);
            return { ok: false, fault };
          }
        }
      }
      if (!rejoined) {
        fail(DAVE_DECRYPT_BLOCKED, "RECONNECT_EXHAUSTED", { attempts });
        return { ok: false, fault };
      }
    }

    if (isRecoveryCancelled(signal)) return { ok: false, fault };

    // Stage 3a: mandatory DAVE readiness check with clock + AbortSignal before resuming media.
    let daveReady = false;
    try {
      daveReady = await waitForDaveReady(connection, {
        timeoutMs: reconnectConfig.daveReadyTimeoutMs,
        intervalMs: reconnectConfig.davePollIntervalMs,
        clock,
        signal,
      });
    } catch {
      /* readiness probe threw; fail closed without resuming media */ // no-excuse-ok: catch
      if (isRecoveryCancelled(signal)) return { ok: false, fault };
      fail(DAVE_DECRYPT_BLOCKED, "DAVE_READINESS_CHECK_FAILED");
      return { ok: false, fault };
    }
    if (isRecoveryCancelled(signal)) return { ok: false, fault };
    if (daveReady !== true) {
      fail(DAVE_DECRYPT_BLOCKED, "DAVE_SESSION_NOT_READY");
      return { ok: false, fault };
    }

    // Stage 3b: mandatory hard DAVE invariants before resuming media.
    const current = inspectDaveState(connection, ownerId);
    const blockers = hardDaveBlockers(current);
    if (blockers.length > 0) {
      fail(DAVE_DECRYPT_BLOCKED, blockers[0], { blockers, snapshot: daveSnapshot(current) });
      return { ok: false, fault };
    }

    // Stage 3c: rebuild occupants from channel.members + connectedClients + resolvedBotId.
    rebuildOccupants(current);
    const occupancy = roomOccupancyError(occupants, { ownerId, botId: resolvedBotId });
    if (occupancy !== null) {
      fail(occupancy.code, occupancy.reason, occupancy);
      return { ok: false, fault };
    }

    if (isRecoveryCancelled(signal)) return { ok: false, fault };

    // Stage 3 passed: reset DAVE gate & SSRC/RTP state, lift media suspension, re-subscribe.
    daveGate = createDaveGateState(current);
    firstSsrc = null;
    rtpSequence = null;
    rtpTimestamp = null;
    pendingSequence = null;
    pendingSsrc = null;
    mediaSuspended = false;
    occupied = true;
    ensureSubscribed();
    stats.reconnections += 1;
    logDave("reconnected", { mode, attempts }, current);
    adapter.emit("reconnected", { mode, attempts });
    return { ok: true, mode, attempts };
  }

  function startRecovery(reason) {
    if (recoveringPromise !== null) return recoveringPromise;
    mediaSuspended = true;
    stopWatchdog();
    stopInput();
    stopActivePlayback();
    pendingPcm = Buffer.alloc(0);
    firstSsrc = null;
    rtpSequence = null;
    rtpTimestamp = null;
    pendingSequence = null;
    pendingSsrc = null;
    const controller = new AbortController();
    recoveryAbort = controller;
    stats.reconnectStarts += 1;
    logDave("reconnecting", { reason });
    const promise = runRecovery(controller.signal).finally(() => {
      if (activeStageCleanup !== null) {
        const cleanup = activeStageCleanup;
        activeStageCleanup = null;
        cleanup();
      }
      if (recoveryAbort === controller) recoveryAbort = null;
      if (recoveringPromise === promise) recoveringPromise = null;
    });
    recoveringPromise = promise;
    adapter.emit("reconnecting", { reason, attempt: 0 });
    return promise;
  }

  function onConnectionStateChange(sourceConn, _oldState, newState) {
    if (sourceConn !== connection) return;
    if (closed || detached || fault !== null) return;
    if (!reconnectConfig.enabled) return;
    if (newState?.status !== ConnectionStatus.Disconnected) return;
    if (recoveringPromise !== null) return;
    startRecovery("DISCONNECTED");
  }

  async function waitForRecovery({ signal = null, timeoutMs = null } = {}) {
    if (recoveringPromise === null) {
      if (fault !== null) return { ok: false, fault };
      if (closed) return { ok: false, reason: "CLOSED" };
      if (detached) return { ok: false, reason: "DETACHED" };
      if (mediaSuspended) return { ok: false, reason: "MEDIA_SUSPENDED" };
      return { ok: true, recovering: false };
    }
    if (signal?.aborted) return { ok: false, reason: "ABORTED" };
    if (timeoutMs !== null && timeoutMs !== undefined) {
      parseNonNegativeNumber(timeoutMs, "waitForRecovery.timeoutMs");
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = (result) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clock.clearTimeout?.(timer);
          timer = null;
        }
        signal?.removeEventListener?.("abort", onAbort);
        resolve(result);
      };
      const onAbort = () => done({ ok: false, reason: "ABORTED" });
      signal?.addEventListener?.("abort", onAbort, { once: true });
      if (timeoutMs !== null && timeoutMs !== undefined) {
        timer = clock.setTimeout(() => done({ ok: false, reason: "TIMEOUT" }), timeoutMs);
        timer?.unref?.();
      }
      recoveringPromise.then(done, () => done({ ok: false, fault }));
    });
  }

  function emitFrame(pcm) {
    const frame = {
      pcm, sampleRate: PCM.sampleRate, channels: PCM.channels, encoding: "s16le",
      sequence: outputSequence, timestamp: pendingTimestamp, rtpSequence: pendingSequence, ssrc: pendingSsrc,
    };
    outputSequence += 1;
    pendingTimestamp += OPUS_SAMPLES_20MS;
    stats.frames += 1;
    return frame;
  }

  function reblock(pcm, packet) {
    let sequence = packet.sequence;
    let timestamp = packet.timestamp;
    if (sequence !== null) {
      sequence = unwrapSequence16(rtpSequence, sequence);
      rtpSequence = sequence;
    }
    if (timestamp === null) {
      timestamp = pendingTimestamp + pendingPcm.byteLength / 4;
    } else {
      timestamp = unwrapTimestamp32(rtpTimestamp, timestamp);
      rtpTimestamp = timestamp;
    }
    if (pendingPcm.length === 0) {
      pendingTimestamp = timestamp;
      pendingSequence = sequence;
      pendingSsrc = packet.ssrc;
    }
    pendingPcm = Buffer.concat([pendingPcm, pcm]);
    const frames = [];
    while (pendingPcm.length >= FRAME_BYTES) {
      frames.push(emitFrame(Buffer.from(pendingPcm.subarray(0, FRAME_BYTES))));
      pendingPcm = pendingPcm.subarray(FRAME_BYTES);
      if (pendingPcm.length > 0) {
        pendingSequence = sequence;
        pendingSsrc = packet.ssrc;
      }
    }
    if (frames.length > 0) adapter.emit("frames", frames);
  }

  function onPacket(input) {
    if (closed || detached || fault !== null || mediaSuspended) return;
    if (checkGates(true) !== null) return;
    let packet;
    try {
      packet = normalizeAudioPacket(input);
    } catch {
      stats.malformedPackets += 1;
      adapter.emit("packetRejected", { reason: "MALFORMED_PACKET" });
      return;
    }
    if (packet.ssrc !== null) {
      if (firstSsrc === null) firstSsrc = packet.ssrc;
      else if (packet.ssrc !== firstSsrc) {
        fail(PRIVACY_GATE_VIOLATION, "SSRC_ROLLOVER", { expected: firstSsrc, received: packet.ssrc });
        return;
      }
    }
    let pcm;
    try {
      decoder ??= codecFactory();
      pcm = Buffer.from(decoder.decode(packet.payload));
      if (pcm.byteLength === 0 || pcm.byteLength % OPUS_QUANTUM_BYTES !== 0 || pcm.byteLength > FRAME_BYTES * 6) {
        throw new TypeError("Invalid decoded Opus duration");
      }
    } catch {
      stats.decodeErrors += 1;
      adapter.emit("packetRejected", { reason: "OPUS_DECODE_FAILED" });
      return;
    }
    stats.packets += 1;
    reblock(pcm, packet);
  }

  function handleStreamError(error) {
    stats.streamErrors += 1;
    if (error?.daveDecryptFailure === true || /decrypt/i.test(String(error?.message ?? error))) {
      fail(DAVE_DECRYPT_BLOCKED, "DAVE_STREAM_DECRYPT_FAILED");
      return;
    }
    logDave("stream_error");
    stopInput();
  }

  function ensureSubscribed() {
    if (closed || detached || fault !== null || mediaSuspended || receiveStream !== null) return;
    const receiver = connection?.receiver;
    if (typeof receiver?.subscribe !== "function") return;
    const stream = receiver.subscribe(ownerId, { end: { behavior: voice.EndBehaviorType?.Manual ?? 0 } });
    const clear = () => {
      if (receiveStream !== stream) return;
      receiveStream = null;
      streamHandlers = null;
    };
    const handlers = [
      ["data", (packet) => onPacket(packet)],
      ["error", (error) => { if (receiveStream === stream) handleStreamError(error); }],
      ["close", clear],
      ["end", clear],
    ];
    for (const [event, handler] of handlers) stream.on(event, handler);
    receiveStream = stream;
    streamHandlers = handlers;
    daveGate = createDaveGateState(inspectDaveState(connection, ownerId));
    logDave("subscribe");
    scheduleWatchdog();
  }

  function onVoiceState(oldState, newState) {
    if (closed) return;
    const eventGuild = newState?.guild?.id ?? oldState?.guild?.id;
    if (eventGuild !== undefined && eventGuild !== guildId) return;
    const id = newState?.id ?? oldState?.id;
    if (!id) return;
    const before = oldState?.channelId ?? null;
    const after = newState?.channelId ?? null;
    if (before === after) return;
    if (after === channelId) {
      const isBot = id === resolvedBotId || newState?.member?.user?.bot === true;
      occupants.set(id, { bot: isBot });
    } else if (before === channelId || occupants.has(id)) {
      occupants.delete(id);
    }
    if (recoveringPromise !== null) {
      const effective = new Map(occupants);
      effective.set(resolvedBotId, { bot: true });
      const occupancy = roomOccupancyError(effective, { ownerId, botId: resolvedBotId });
      if (occupancy !== null) fail(occupancy.code, occupancy.reason, occupancy);
      return;
    }
    if (checkGates() === null) ensureSubscribed();
  }

  function onPlayerState(_oldState, newState) {
    if (newState?.status !== IdleStatus || currentStream === null) return;
    if (paused) return;
    const stream = currentStream;
    currentStream = null;
    clearPauseState();
    drainAndDestroy(stream);
    if (!closed && !stoppingPlayer) adapter.emit("playbackDrained", { gen: currentGen });
  }

  function writeTailAndEnd(gen) {
    if (currentStream === null || currentStream.destroyed || currentStream.writableEnded) return false;
    const tailFrames = normalizedTailMs > 0 ? Math.ceil(normalizedTailMs / OPUS_FRAME_MS) : 0;
    if (tailFrames > 0) {
      encoder ??= codecFactory();
      for (let i = 0; i < tailFrames; i += 1) {
        const silentOpus = Buffer.from(encoder.encode(SILENCE_PCM_20MS, OPUS_SAMPLES_20MS));
        currentStream.write(silentOpus);
        stats.tailOpusPackets += 1;
      }
    }
    currentStream.end();
    adapter.emit("playbackFinished", { gen, tailPackets: tailFrames });
    return true;
  }

  function writePcm48({ epoch, gen, pcm } = {}) {
    assertEpoch(epoch);
    if (!Number.isSafeInteger(gen) || gen < 0) throw new TypeError("gen must be a non-negative safe integer");
    if (!(pcm instanceof Uint8Array) || pcm.byteLength !== FRAME_BYTES) {
      throw new TypeError(`pcm must be exactly ${FRAME_BYTES} bytes of 48 kHz stereo s16le audio`);
    }
    if (closed || detached || fault !== null || mediaSuspended) return 0;
    if (activeEpoch === null) activeEpoch = epoch;
    if (epoch !== activeEpoch || gen < currentGen || fenced.has(gen)) {
      stats.staleWrites += 1;
      return 0;
    }
    if (gen === currentGen && currentStream !== null && currentStream.writableEnded) {
      stats.staleWrites += 1;
      return 0;
    }
    if (checkGates() !== null) return 0;
    if (gen > currentGen) {
      if (currentStream !== null) stopActivePlayback();
      else clearPauseState();
    }
    currentGen = gen;
    if (paused) {
      if (pausedHoldQueue.length >= normalizedHoldFrames) {
        pausedHoldQueue.shift();
        stats.pausedDroppedFrames += 1;
      }
      pausedHoldQueue.push(Buffer.from(pcm));
      return 1;
    }
    encoder ??= codecFactory();
    const opus = Buffer.from(encoder.encode(Buffer.from(pcm), OPUS_SAMPLES_20MS));
    if (currentStream === null || currentStream.destroyed) {
      currentStream = new PassThrough({ objectMode: true });
      player.play(voice.createAudioResource(currentStream, { inputType: voice.StreamType?.Opus ?? "opus" }));
      adapter.emit("playbackStarted", { gen });
    }
    currentStream.write(opus);
    stats.opusPackets += 1;
    return 1;
  }

  function pausePlayback(gen) {
    if (gen !== null && gen !== undefined && (!Number.isSafeInteger(gen) || gen < 0)) {
      throw new TypeError("gen must be a non-negative safe integer");
    }
    if (closed || detached || fault !== null || mediaSuspended) return false;
    if (gen === null || gen === undefined || gen !== currentGen || paused) return false;
    if (currentStream === null || currentStream.destroyed || currentStream.writableEnded) return false;
    paused = true;
    player.pause?.(true);
    adapter.emit("playbackPaused", { gen });
    return true;
  }

  function resumePlayback(gen) {
    if (gen !== null && gen !== undefined && (!Number.isSafeInteger(gen) || gen < 0)) {
      throw new TypeError("gen must be a non-negative safe integer");
    }
    if (closed || detached || fault !== null || mediaSuspended) return false;
    if (gen === null || gen === undefined || gen !== currentGen || !paused) return false;
    if (currentStream === null || currentStream.destroyed) return false;
    if (checkGates() !== null) return false;
    const queued = pausedHoldQueue;
    const endPending = pausedEndPending;
    clearPauseState();
    if (queued.length > 0) {
      encoder ??= codecFactory();
      for (const frame of queued) {
        const opus = Buffer.from(encoder.encode(frame, OPUS_SAMPLES_20MS));
        currentStream.write(opus);
        stats.opusPackets += 1;
      }
    }
    player.unpause?.();
    adapter.emit("playbackResumed", { gen, drainedFrames: queued.length });
    if (endPending) writeTailAndEnd(gen);
    return true;
  }

  function finishPlayback(gen) {
    if (closed || detached || fault !== null || mediaSuspended) return false;
    if (gen === null || gen === undefined || !Number.isSafeInteger(gen) || gen !== currentGen) return false;
    if (currentStream === null || currentStream.destroyed || currentStream.writableEnded) return false;
    if (paused) {
      if (pausedEndPending) return false;
      pausedEndPending = true;
      return true;
    }
    return writeTailAndEnd(gen);
  }

  function stopPlayback(gen) {
    if (!Number.isSafeInteger(gen) || gen < 0) throw new TypeError("gen must be a non-negative safe integer");
    fenced.add(gen);
    if (gen !== currentGen || currentStream === null) return false;
    stopActivePlayback();
    adapter.emit("playbackStopped", { gen });
    return true;
  }

  function detachMedia() {
    if (closed || detached) return false;
    detached = true;
    mediaSuspended = true;
    abortRecoverySync();
    stopWatchdog();
    stopInput();
    stopActivePlayback();
    pendingPcm = Buffer.alloc(0);
    adapter.emit("mediaDetached", { connectionPreserved: true });
    return true;
  }

  async function close() {
    if (closed) return;
    closed = true;
    mediaSuspended = true;
    abortRecoverySync();
    stopWatchdog();
    detachConnection();
    client?.off?.("voiceStateUpdate", onVoiceState);
    player?.off?.("stateChange", onPlayerState);
    stopInput();
    stopActivePlayback();
    pendingPcm = Buffer.alloc(0);
    subscription?.unsubscribe?.();
    await session.close();
  }

  attachConnection(connection);
  client?.on?.("voiceStateUpdate", onVoiceState);
  player?.on?.("stateChange", onPlayerState);
  adapter.writePcm48 = writePcm48;
  adapter.pausePlayback = pausePlayback;
  adapter.resumePlayback = resumePlayback;
  adapter.finishPlayback = finishPlayback;
  adapter.stopPlayback = stopPlayback;
  adapter.waitForRecovery = waitForRecovery;
  adapter.detachMedia = detachMedia;
  adapter.close = close;
  adapter.checkGates = (packetFlowing = false) => checkGates(packetFlowing);
  adapter.session = session;
  adapter.stats = () => ({
    ...stats,
    fault: fault === null ? null : { code: fault.code, reason: fault.reason },
    detached, occupied, activeEpoch, currentGen,
    paused, mediaSuspended, recovering: recoveringPromise !== null,
  });
  Object.defineProperties(adapter, {
    fault: { get: () => fault },
    detached: { get: () => detached },
    mediaSuspended: { get: () => mediaSuspended },
    recovering: { get: () => recoveringPromise !== null },
    paused: { get: () => paused },
  });
  queueMicrotask(() => {
    if (!closed && !mediaSuspended) checkGates();
  });
  return adapter;
}
