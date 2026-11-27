// Discord DAVE duplex media adapter for Codex Live: 48 kHz stereo PCM out, 20 ms Opus in.
// allow: SIZE_OK — Todo 4's deliverable contract fixes one adapter file, and the receive
// normalizer, bidirectional privacy/DAVE gate, generation fence, and player ownership share one
// mutable fence state; splitting them would export internals or duplicate the security gates.
// Receive packets are normalized from AudioPacket/Buffer and reblocked to exact 20 ms frames.
// Both directions require the owner-only room and fresh DAVE decryption counters; a violation
// hard-stops the player, drops pending media, and never falls back to a local audio path.
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createRequire } from "node:module";
import * as discordVoice from "@discordjs/voice";
import { openReceiveSession } from "../../../discord/receive-session.mjs";
import { inspectDaveState, waitForDaveReady } from "../../../discord/dave-observer.mjs";
import { FRAME_BYTES, PCM } from "../../core/pcm.mjs";

const require = createRequire(import.meta.url);
const OPUS_SAMPLES_20MS = 960;
const OPUS_QUANTUM_BYTES = 480;
const MAX_OPUS_PACKET_BYTES = 4096;
const RTP_SEQUENCE_MOD = 0x1_0000;
const RTP_TIMESTAMP_MOD = 0x1_0000_0000;
export const PRIVACY_GATE_VIOLATION = "PRIVACY_GATE_VIOLATION";
export const DAVE_DECRYPT_BLOCKED = "DAVE_DECRYPT_BLOCKED";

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

/** Compares consecutive dave-observer snapshots: only new passthrough/failure counts block. */
export function daveDecryptBlockers(previous, current) {
  const blockers = [];
  if (!current || current.daveSessionPresent !== true) blockers.push("DAVE_SESSION_ABSENT");
  if ((current?.decryptFailures ?? 0) > 0) blockers.push("DAVE_DECRYPT_FAILURES_OBSERVED");
  if ((current?.unencryptedPassthroughPackets ?? 0) > (previous?.unencryptedPassthroughPackets ?? 0)) {
    blockers.push("DAVE_PASSTHROUGH_ONLY");
  }
  return blockers;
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
  daveReadyTimeoutMs = 15_000,
  hooks = {},
  voice = discordVoice,
  codecFactory = createOpusCodec,
} = {}) {
  if (daveEncryption !== true) throw new TypeError("discord-duplex requires daveEncryption:true");
  if (selfMute !== false || selfDeaf !== false) {
    throw new TypeError("discord-duplex requires selfMute:false and selfDeaf:false");
  }
  const { waitForDaveReady: waitDave = waitForDaveReady, ...sessionHooks } = hooks;
  const session = await openReceiveSession({
    guildId, channelId, ownerId, token, daveEncryption, selfMute, selfDeaf, hooks: sessionHooks,
  });
  let daveReady = false;
  try {
    daveReady = await waitDave(session.connection, { timeoutMs: daveReadyTimeoutMs });
  } catch {
    await session.close();
    throw new DuplexFault(DAVE_DECRYPT_BLOCKED, "DAVE_READINESS_CHECK_FAILED");
  }
  if (!daveReady) {
    await session.close();
    throw new DuplexFault(DAVE_DECRYPT_BLOCKED, "DAVE_SESSION_NOT_READY");
  }
  return createDiscordDuplex({ session, ownerId, voice, codecFactory });
}

/** Builds the media adapter over an already-open receive session (mockable without a gateway). */
export function createDiscordDuplex({ session, ownerId = session.ownerId, botId, voice = discordVoice, codecFactory = createOpusCodec } = {}) {
  const adapter = new EventEmitter();
  const { guildId, channelId, connection, client } = session;
  const resolvedBotId = botId ?? client?.user?.id ?? connection?.joinConfig?.selfId;
  if (!resolvedBotId) throw new TypeError("discord-duplex requires a resolvable bot id");
  const IdleStatus = voice.AudioPlayerStatus?.Idle ?? "idle";

  const occupants = new Map();
  const channel = session.channel ?? client?.channels?.cache?.get?.(channelId) ?? null;
  if (channel?.members && typeof channel.members.values === "function" && channel.members.size > 0) {
    for (const member of channel.members.values()) {
      if (member?.id) occupants.set(member.id, { bot: member.user?.bot === true });
    }
  } else {
    for (const id of inspectDaveState(connection, ownerId).connectedClients) {
      occupants.set(id, { bot: id === resolvedBotId ? true : id === ownerId ? false : null });
    }
  }
  occupants.set(resolvedBotId, { bot: true });

  const player = voice.createAudioPlayer();
  const subscription = connection.subscribe?.(player) ?? null;
  const fenced = new Set();
  const stats = {
    packets: 0, frames: 0, opusPackets: 0, malformedPackets: 0, decodeErrors: 0,
    streamErrors: 0, freshDecrypts: 0, staleWrites: 0,
  };
  let fault = null, closed = false, detached = false, occupied = false;
  let receiveStream = null, streamHandlers = null, currentStream = null, currentGen = -1, activeEpoch = null;
  let stoppingPlayer = false, outputSequence = 0;
  let rtpSequence = null, rtpTimestamp = null, firstSsrc = null;
  let pendingPcm = Buffer.alloc(0), pendingTimestamp = 0, pendingSequence = null, pendingSsrc = null;
  let daveBaseline = inspectDaveState(connection, ownerId);
  let decoder = null, encoder = null;

  function fail(code, reason, detail = {}) {
    if (fault !== null) return fault;
    fault = new DuplexFault(code, reason, detail);
    stopInput();
    stopActivePlayback();
    pendingPcm = Buffer.alloc(0);
    adapter.emit("fault", fault);
    return fault;
  }

  function checkGates() {
    if (closed) return fault;
    const occupancy = roomOccupancyError(occupants, { ownerId, botId: resolvedBotId });
    if (occupancy !== null) return fail(occupancy.code, occupancy.reason, occupancy);
    const currentDave = inspectDaveState(connection, ownerId);
    const fresh = Math.max(0, (currentDave.daveDecryptedPackets ?? 0) - daveBaseline.daveDecryptedPackets);
    if (fresh > 0) {
      stats.freshDecrypts += fresh;
      adapter.emit("daveFresh", { fresh, total: currentDave.daveDecryptedPackets });
    }
    const blockers = daveDecryptBlockers(daveBaseline, currentDave);
    daveBaseline = currentDave;
    if (blockers.length > 0) return fail(DAVE_DECRYPT_BLOCKED, blockers[0], { blockers });
    if (!occupied) {
      occupied = true;
      ensureSubscribed();
      adapter.emit("gateOpen", { occupied: true });
    }
    return null;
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
    if (closed || detached || fault !== null) return;
    if (checkGates() !== null) return;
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
    stopInput();
  }

  function ensureSubscribed() {
    if (closed || detached || fault !== null || receiveStream !== null) return;
    const receiver = connection.receiver;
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
      const isBot = id === resolvedBotId || (id !== ownerId && newState?.member?.user?.bot === true);
      occupants.set(id, { bot: isBot });
    } else if (before === channelId) {
      occupants.delete(id);
    }
    if (checkGates() === null) ensureSubscribed();
  }

  function onPlayerState(_oldState, newState) {
    if (newState?.status !== IdleStatus || currentStream === null) return;
    const stream = currentStream;
    currentStream = null;
    drainAndDestroy(stream);
    if (!closed && !stoppingPlayer) adapter.emit("playbackDrained", { gen: currentGen });
  }

  function writePcm48({ epoch, gen, pcm } = {}) {
    assertEpoch(epoch);
    if (!Number.isSafeInteger(gen) || gen < 0) throw new TypeError("gen must be a non-negative safe integer");
    if (!(pcm instanceof Uint8Array) || pcm.byteLength !== FRAME_BYTES) {
      throw new TypeError(`pcm must be exactly ${FRAME_BYTES} bytes of 48 kHz stereo s16le audio`);
    }
    if (closed || detached || fault !== null) return 0;
    if (activeEpoch === null) activeEpoch = epoch;
    if (epoch !== activeEpoch || gen < currentGen || fenced.has(gen)) {
      stats.staleWrites += 1;
      return 0;
    }
    if (checkGates() !== null) return 0;
    if (gen > currentGen && currentStream !== null) stopActivePlayback();
    currentGen = gen;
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
    stopInput();
    stopActivePlayback();
    pendingPcm = Buffer.alloc(0);
    adapter.emit("mediaDetached", { connectionPreserved: true });
    return true;
  }

  async function close() {
    if (closed) return;
    closed = true;
    client?.off?.("voiceStateUpdate", onVoiceState);
    player?.off?.("stateChange", onPlayerState);
    stopInput();
    stopActivePlayback();
    pendingPcm = Buffer.alloc(0);
    subscription?.unsubscribe?.();
    await session.close();
  }

  client?.on?.("voiceStateUpdate", onVoiceState);
  player?.on?.("stateChange", onPlayerState);
  adapter.writePcm48 = writePcm48;
  adapter.stopPlayback = stopPlayback;
  adapter.detachMedia = detachMedia;
  adapter.close = close;
  adapter.checkGates = checkGates;
  adapter.session = session;
  adapter.stats = () => ({
    ...stats,
    fault: fault === null ? null : { code: fault.code, reason: fault.reason },
    detached, occupied, activeEpoch, currentGen,
  });
  Object.defineProperties(adapter, {
    fault: { get: () => fault },
    detached: { get: () => detached },
  });
  queueMicrotask(() => {
    if (!closed) checkGates();
  });
  return adapter;
}
