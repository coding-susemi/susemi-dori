// label: contract-fake. Offline contract tests for the Codex Live Discord DAVE duplex adapter.
// A fake discord.js client/connection and fake @discordjs/voice module are injected through
// openReceiveSession hooks; real @discordjs/voice AudioPacket and real @discordjs/opus codecs
// exercise normalization and 20 ms reblocking. No Discord gateway, token, or network is used.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";
import { AudioPacket } from "@discordjs/voice";
import { FRAME_BYTES, PCM } from "../src/core/pcm.mjs";
import {
  DAVE_DECRYPT_BLOCKED,
  PRIVACY_GATE_VIOLATION,
  daveDecryptBlockers,
  normalizeAudioPacket,
  openDiscordDuplex,
  roomOccupancyError,
  unwrapSequence16,
  unwrapTimestamp32,
} from "../src/adapters/codex-live/discord-duplex.mjs";

const { OpusEncoder } = createRequire(import.meta.url)("@discordjs/opus");
const GUILD_ID = "1471365369813008481", CHANNEL_ID = "1471365370723176550";
const OWNER_ID = "682201334220324894", BOT_ID = "1471360434035621932", OTHER_ID = "999999999999999999";
const TOKEN = "SENTINEL-DISCORD-TOKEN-do-not-leak";
const testEncoder = new OpusEncoder(PCM.sampleRate, PCM.channels);

function makeOpus(ms = 20, amplitude = 8000) {
  const samples = Math.round(ms * 48);
  const pcm = Buffer.alloc(samples * 4);
  for (let i = 0; i < samples * 2; i++) pcm.writeInt16LE(Math.round(Math.sin(i * 0.13) * amplitude), i * 2);
  return Buffer.from(testEncoder.encode(pcm, samples));
}

function makePcm48() {
  const pcm = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES / 2; i++) pcm.writeInt16LE(Math.round(Math.sin(i * 0.21) * 9000), i * 2);
  return pcm;
}

function makeVoiceHarness() {
  const players = [];
  return {
    players,
    module: {
      VoiceConnectionStatus: { Ready: "ready" },
      AudioPlayerStatus: { Idle: "idle", Playing: "playing" },
      StreamType: { Opus: "opus" },
      EndBehaviorType: { Manual: 0 },
      createAudioPlayer() {
        const player = new EventEmitter();
        player.state = { status: "idle" };
        player.playCalls = [];
        player.stopCalls = [];
        player.play = (resource) => {
          player.playCalls.push(resource);
          player.state = { status: "playing", resource };
        };
        player.stop = (force) => {
          player.stopCalls.push(force);
          const previous = player.state;
          player.state = { status: "idle" };
          player.emit("stateChange", previous, player.state);
        };
        players.push(player);
        return player;
      },
      createAudioResource(stream, options) { return { stream, options }; },
    },
  };
}

function voiceState(id, channelId, bot = false) {
  return { id, channelId, guild: { id: GUILD_ID }, member: { id, user: { id, bot } } };
}

function makeHarness({ members = [[OWNER_ID, false], [BOT_ID, true]], dave = true, stats = {} } = {}) {
  const voice = makeVoiceHarness();
  const decryption = { successes: 0, failures: 0, passthroughs: 0, ...stats };
  const daveState = {
    protocolVersion: 1,
    session: {
      ready: true,
      getDecryptionStats: (userId) => (userId === OWNER_ID ? { ...decryption } : null),
      canPassthrough: () => true,
    },
    pendingTransitions: new Map(),
    reinitializing: false,
    consecutiveFailures: 0,
    failureTolerance: 0,
    downgraded: false,
    lastTransitionId: 1,
  };
  const connection = new EventEmitter();
  connection.state = {
    status: "ready",
    networking: {
      state: {
        dave: dave ? daveState : null,
        connectionData: { encryptionMode: "aead_xchacha20_poly1305_rtpsize", connectedClients: new Set(members.map(([id]) => id)) },
      },
    },
  };
  connection.joinConfig = { channelId: CHANNEL_ID, selfId: BOT_ID };

  const subscriptions = [], subscribeCalls = [], unsubscribes = [];
  const receiver = {
    subscriptions: new Map(),
    subscribe(userId, options) {
      subscribeCalls.push({ userId, options });
      const stream = new EventEmitter();
      stream.destroyed = false;
      stream.destroy = () => {
        stream.destroyed = true;
        receiver.subscriptions.delete(userId);
        stream.emit("close");
      };
      receiver.subscriptions.set(userId, stream);
      subscriptions.push(stream);
      return stream;
    },
  };
  let subscribedPlayer = null;
  connection.receiver = receiver;
  connection.subscribe = (player) => {
    subscribedPlayer = player;
    return { unsubscribe: () => unsubscribes.push(player) };
  };
  const destroyCalls = { connection: 0 };
  connection.destroy = () => { destroyCalls.connection += 1; };

  const channel = {
    id: CHANNEL_ID,
    guild: { id: GUILD_ID, voiceAdapterCreator: () => ({ sendPayload: () => true, destroy() {} }) },
    members: new Map(members.map(([id, bot]) => [id, { id, user: { id, bot } }])),
  };
  const client = new EventEmitter();
  client.user = { id: BOT_ID, bot: true };
  client.loginCalls = [];
  client.destroyCalls = 0;
  client.login = async (token) => { client.loginCalls.push(token); };
  client.isReady = () => true;
  client.destroy = async () => { client.destroyCalls += 1; };
  client.channels = { cache: new Map([[CHANNEL_ID, channel]]) };
  client.guilds = { cache: new Map([[GUILD_ID, channel.guild]]) };
  class FakeClient extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      return client;
    }
  }
  const joinCalls = [];
  const hooks = {
    ClientClass: FakeClient,
    joinVoice: (options) => { joinCalls.push(options); return connection; },
    waitReady: async () => {},
    sodiumReady: Promise.resolve(),
    waitForDaveReady: async () => true,
  };
  return {
    voice, voiceModule: voice.module, connection, client, channel, joinCalls, hooks,
    subscriptions, subscribeCalls, unsubscribes, destroyCalls, decryption, daveState,
    get player() { return subscribedPlayer; },
    emitJoin(id, bot = false) {
      client.emit("voiceStateUpdate", voiceState(id, null, bot), voiceState(id, CHANNEL_ID, bot));
    },
    emitLeave(id) {
      client.emit("voiceStateUpdate", voiceState(id, CHANNEL_ID), voiceState(id, null));
    },
  };
}

async function open(h, overrides = {}) {
  const adapter = await openDiscordDuplex({
    token: TOKEN, guildId: GUILD_ID, channelId: CHANNEL_ID, ownerId: OWNER_ID,
    hooks: h.hooks, voice: h.voiceModule, ...overrides,
  });
  await Promise.resolve();
  return adapter;
}

function drainPlayer(h) {
  const packets = [];
  for (const resource of h.player.playCalls) {
    let chunk;
    while ((chunk = resource.stream.read()) !== null) packets.push(chunk);
  }
  return packets;
}

function emitPacket(h, payload, { sequence = 0, timestamp = 0, ssrc = 1111 } = {}) {
  h.subscriptions.at(-1).emit("data", new AudioPacket(payload, sequence, timestamp, ssrc));
}

test("opens DAVE with selfMute/selfDeaf false and streams AudioPacket/Buffer Opus into 3840-byte frames", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  assert.equal(h.joinCalls.length, 1);
  const join = h.joinCalls[0];
  assert.deepEqual([join.guildId, join.channelId], [GUILD_ID, CHANNEL_ID]);
  assert.equal(join.selfMute, false);
  assert.equal(join.selfDeaf, false);
  assert.equal(join.daveEncryption, true);
  assert.equal(join.debug, true);
  assert.equal(h.client.loginCalls[0], TOKEN);
  assert.deepEqual(h.subscribeCalls.map((call) => call.userId), [OWNER_ID]);
  assert.equal(h.subscribeCalls[0].options.end.behavior, 0);

  const frames = [];
  adapter.on("frames", (batch) => frames.push(...batch));
  let sequence = 65534, timestamp = 0xfffff000;
  for (const ms of [2.5, 10, 20, 40, 60, 5, 2.5]) {
    emitPacket(h, makeOpus(ms), { sequence: sequence++ & 0xffff, timestamp, ssrc: 77 });
    timestamp = (timestamp + Math.round(ms * 48)) >>> 0;
  }
  h.subscriptions.at(-1).emit("data", makeOpus(20));

  assert.equal(frames.length, 8);
  for (const frame of frames) {
    assert.equal(frame.pcm.byteLength, FRAME_BYTES);
    assert.equal(frame.sampleRate, PCM.sampleRate);
    assert.equal(frame.channels, PCM.channels);
    assert.equal(frame.encoding, "s16le");
  }
  assert.deepEqual(frames.map((frame) => frame.sequence), [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(frames.map((frame) => frame.timestamp - frames[0].timestamp), [0, 960, 1920, 2880, 3840, 4800, 5760, 6720]);
  assert.deepEqual(frames.slice(0, 7).map((frame) => frame.rtpSequence), [65534, 65536, 65537, 65537, 65538, 65538, 65538]);
  assert.equal(frames[7].rtpSequence, null);
  assert.equal(frames[7].ssrc, null);
  assert.equal(adapter.stats().packets, 8);
  assert.equal(adapter.stats().frames, 8);
  assert.equal(adapter.fault, null);
  await adapter.close();
  assert.equal(h.destroyCalls.connection, 1);
  assert.equal(h.client.destroyCalls, 1);
});

test("writePcm48 encodes exact 20 ms 48 kHz stereo PCM on one player and rejects malformed writes", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  assert.equal(h.player.playCalls.length, 1);
  assert.equal(h.player.playCalls[0].options.inputType, "opus");
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  assert.equal(h.player.playCalls.length, 1);
  const packets = drainPlayer(h);
  assert.equal(packets.length, 2);
  const decoder = new OpusEncoder(PCM.sampleRate, PCM.channels);
  for (const packet of packets) assert.equal(Buffer.from(decoder.decode(packet)).byteLength, FRAME_BYTES);

  const bad = [
    { epoch: "call-1", gen: 1, pcm: Buffer.alloc(FRAME_BYTES / 2) },
    { epoch: "call-1", gen: 1, pcm: "not-pcm" },
    { epoch: "call-1", gen: -1, pcm: makePcm48() },
    { epoch: "call-1", gen: 1.5, pcm: makePcm48() },
    { epoch: "", gen: 1, pcm: makePcm48() },
    { epoch: "call-1", gen: 1 },
  ];
  for (const input of bad) assert.throws(() => adapter.writePcm48(input), TypeError);
  assert.equal(drainPlayer(h).length, 0);
  assert.equal(adapter.stats().opusPackets, 2);

  assert.equal(adapter.writePcm48({ epoch: "call-2", gen: 1, pcm: makePcm48() }), 0);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 0, pcm: makePcm48() }), 0);
  assert.equal(adapter.stats().staleWrites, 2);
  assert.equal(drainPlayer(h).length, 0);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  assert.equal(drainPlayer(h).length, 1);
  await adapter.close();
});

test("stopPlayback is generation-matched: stale stop(1) never stops generation 2", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  const gen1 = h.player.playCalls[0].stream;
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 2, pcm: makePcm48() }), 1);
  assert.equal(h.player.playCalls.length, 2);
  assert.equal(gen1.destroyed, true);
  assert.deepEqual(h.player.stopCalls, [true]);
  const gen2 = h.player.playCalls[1].stream;
  assert.equal(adapter.stopPlayback(1), false);
  assert.deepEqual(h.player.stopCalls, [true]);
  assert.equal(gen2.destroyed, false);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 2, pcm: makePcm48() }), 1);
  assert.equal(drainPlayer(h).length, 2);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 0);
  assert.equal(adapter.stopPlayback(2), true);
  assert.deepEqual(h.player.stopCalls, [true, true]);
  assert.equal(gen2.destroyed, true);
  assert.equal(gen2.read(), null);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 2, pcm: makePcm48() }), 0);
  assert.equal(adapter.stopPlayback(2), false);
  assert.equal(drainPlayer(h).length, 0);
  await adapter.close();
});

test("third-party entry and owner departure fault and stop both directions without fallback", async () => {
  const third = makeHarness();
  const adapter = await open(third);
  const faults = [];
  adapter.on("fault", (fault) => faults.push(fault));
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  const stream = third.subscriptions.at(-1);
  third.emitJoin(OTHER_ID);
  assert.deepEqual(faults.map((fault) => fault.reason), ["ROOM_NOT_EXCLUSIVE"]);
  assert.equal(adapter.fault?.code, PRIVACY_GATE_VIOLATION);
  assert.equal(adapter.fault?.reason, "ROOM_NOT_EXCLUSIVE");
  assert.deepEqual(third.player.stopCalls, [true]);
  assert.equal(stream.destroyed, true);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 0);
  assert.equal(adapter.stopPlayback(1), false);
  const frames = [];
  adapter.on("frames", (batch) => frames.push(...batch));
  third.subscriptions.at(-1).emit("data", new AudioPacket(makeOpus(20), 1, 0, 1111));
  assert.equal(frames.length, 0);
  await adapter.close();

  const owner = makeHarness();
  const ownerAdapter = await open(owner);
  assert.equal(ownerAdapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  owner.emitLeave(OWNER_ID);
  assert.equal(ownerAdapter.fault?.code, PRIVACY_GATE_VIOLATION);
  assert.equal(ownerAdapter.fault?.reason, "OWNER_ABSENT");
  assert.deepEqual(owner.player.stopCalls, [true]);
  assert.equal(ownerAdapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 0);
  await ownerAdapter.close();
});

test("initial silence stays pending; fresh decrypts pass; passthrough or failure increments block both directions", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  const faults = [];
  adapter.on("fault", (fault) => faults.push(fault));
  assert.equal(adapter.fault, null);
  assert.equal(adapter.checkGates(), null);
  assert.equal(adapter.stats().frames, 0);
  const frames = [];
  adapter.on("frames", (batch) => frames.push(...batch));
  emitPacket(h, makeOpus(20), { sequence: 1 });
  assert.equal(frames.length, 1);
  assert.equal(adapter.fault, null);

  h.decryption.successes = 3;
  assert.equal(adapter.checkGates(), null);
  assert.equal(adapter.stats().freshDecrypts, 3);

  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  h.decryption.passthroughs = 1;
  assert.equal(adapter.checkGates()?.reason, "DAVE_PASSTHROUGH_ONLY");
  assert.deepEqual(faults.map((fault) => fault.code), [DAVE_DECRYPT_BLOCKED]);
  assert.deepEqual(faults.map((fault) => fault.reason), ["DAVE_PASSTHROUGH_ONLY"]);
  assert.equal(adapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.deepEqual(h.player.stopCalls, [true]);
  const frameCount = frames.length;
  emitPacket(h, makeOpus(20), { sequence: 2 });
  assert.equal(frames.length, frameCount);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 0);
  await adapter.close();

  const failure = makeHarness();
  const failureAdapter = await open(failure);
  assert.equal(failureAdapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  failure.decryption.failures = 1;
  assert.equal(failureAdapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 0);
  assert.equal(failureAdapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(failureAdapter.fault?.reason, "DAVE_DECRYPT_FAILURES_OBSERVED");
  assert.deepEqual(failure.player.stopCalls, [true]);
  assert.equal(drainPlayer(failure).length, 0);
  await failureAdapter.close();

  const absent = makeHarness({ dave: false });
  const absentAdapter = await open(absent);
  assert.equal(absentAdapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(absentAdapter.fault?.reason, "DAVE_SESSION_ABSENT");
  await absentAdapter.close();
});

test("SSRC rollover and malformed or corrupt packets are contained without a privacy fault", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  const frames = [];
  adapter.on("frames", (batch) => frames.push(...batch));
  const stream = h.subscriptions.at(-1);
  for (const bad of [null, {}, new AudioPacket("not-a-buffer", 1, 1, 1111), Buffer.alloc(0),
    new AudioPacket(makeOpus(20), 70000, 0, 1111), new AudioPacket(makeOpus(20), 1, -1, 1111)]) {
    stream.emit("data", bad);
  }
  assert.equal(frames.length, 0);
  assert.equal(adapter.fault, null);
  assert.equal(adapter.stats().malformedPackets, 6);
  stream.emit("data", Buffer.from([0xff, 0x00, 0xff, 0x00]));
  assert.equal(adapter.stats().decodeErrors, 1);
  assert.equal(frames.length, 0);

  emitPacket(h, makeOpus(20), { sequence: 10, timestamp: 0, ssrc: 500 });
  assert.equal(frames.length, 1);
  emitPacket(h, makeOpus(20), { sequence: 11, timestamp: 960, ssrc: 501 });
  assert.equal(frames.length, 1);
  assert.equal(adapter.fault?.code, PRIVACY_GATE_VIOLATION);
  assert.equal(adapter.fault?.reason, "SSRC_ROLLOVER");
  assert.equal(stream.destroyed, true);
  await adapter.close();
});

test("detachMedia stops media but preserves the Discord connection, and close is idempotent", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  const stream = h.subscriptions.at(-1);
  assert.equal(adapter.detachMedia(), true);
  assert.equal(adapter.detached, true);
  assert.deepEqual(h.player.stopCalls, [true]);
  assert.equal(stream.destroyed, true);
  assert.equal(h.destroyCalls.connection, 0);
  assert.equal(h.client.destroyCalls, 0);
  assert.equal(adapter.detachMedia(), false);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 0);
  await adapter.close();
  await adapter.close();
  assert.equal(h.destroyCalls.connection, 1);
  assert.equal(h.client.destroyCalls, 1);
  assert.equal(h.unsubscribes.length, 1);
});

test("open rejects non-duplex config, a missing token, and an unready DAVE session without leaking the token", async () => {
  const config = makeHarness();
  await assert.rejects(openDiscordDuplex({ token: TOKEN, hooks: config.hooks, voice: config.voiceModule, daveEncryption: false }), TypeError);
  await assert.rejects(openDiscordDuplex({ token: TOKEN, hooks: config.hooks, voice: config.voiceModule, selfMute: true }), TypeError);
  await assert.rejects(openDiscordDuplex({ token: TOKEN, hooks: config.hooks, voice: config.voiceModule, selfDeaf: true }), TypeError);
  assert.equal(config.joinCalls.length, 0);
  assert.equal(config.client.loginCalls.length, 0);

  const missing = makeHarness();
  await assert.rejects(openDiscordDuplex({ token: "", hooks: missing.hooks, voice: missing.voiceModule }), { code: "TOKEN_MISSING" });
  assert.equal(missing.joinCalls.length, 0);

  const unready = makeHarness();
  unready.hooks.waitForDaveReady = async () => false;
  await assert.rejects(openDiscordDuplex({ token: TOKEN, hooks: unready.hooks, voice: unready.voiceModule }),
    (error) => error.code === DAVE_DECRYPT_BLOCKED && error.reason === "DAVE_SESSION_NOT_READY" && !String(error.message).includes(TOKEN));
  assert.equal(unready.destroyCalls.connection, 1);
  assert.equal(unready.client.destroyCalls, 1);
});

test("pure helpers unwrap RTP counters and classify occupancy and DAVE deltas", () => {
  assert.equal(unwrapSequence16(null, 65534), 65534);
  assert.equal(unwrapSequence16(65535, 0), 65536);
  assert.equal(unwrapSequence16(65536, 1), 65537);
  assert.equal(unwrapSequence16(20, 10), 10);
  assert.throws(() => unwrapSequence16(0, 70000), TypeError);
  assert.equal(unwrapTimestamp32(null, 0xffffff00), 0xffffff00);
  assert.equal(unwrapTimestamp32(0xffffff00, 0x20), 0x100000020);
  assert.throws(() => unwrapTimestamp32(0, -1), TypeError);

  const exclusive = new Map([[OWNER_ID, { bot: false }], [BOT_ID, { bot: true }]]);
  assert.equal(roomOccupancyError(exclusive, { ownerId: OWNER_ID, botId: BOT_ID }), null);
  assert.equal(roomOccupancyError(new Map([[BOT_ID, { bot: true }]]), { ownerId: OWNER_ID, botId: BOT_ID })?.reason, "OWNER_ABSENT");
  assert.equal(roomOccupancyError(new Map([...exclusive, [OTHER_ID, { bot: false }]]), { ownerId: OWNER_ID, botId: BOT_ID })?.reason, "ROOM_NOT_EXCLUSIVE");
  assert.equal(roomOccupancyError(new Map([[OWNER_ID, { bot: true }], [BOT_ID, { bot: true }]]), { ownerId: OWNER_ID, botId: BOT_ID })?.reason, "OWNER_IS_BOT");
  assert.equal(roomOccupancyError(new Map(), { ownerId: OWNER_ID, botId: BOT_ID })?.reason, "ROOM_NOT_EXCLUSIVE");

  const base = { daveSessionPresent: true, decryptFailures: 0, unencryptedPassthroughPackets: 0 };
  assert.deepEqual(daveDecryptBlockers(base, { ...base }), []);
  assert.deepEqual(daveDecryptBlockers(base, { ...base, decryptFailures: 1 }), ["DAVE_DECRYPT_FAILURES_OBSERVED"]);
  assert.deepEqual(daveDecryptBlockers({ ...base, decryptFailures: 1 }, { ...base, decryptFailures: 1 }), ["DAVE_DECRYPT_FAILURES_OBSERVED"]);
  assert.deepEqual(daveDecryptBlockers(base, { ...base, unencryptedPassthroughPackets: 1 }), ["DAVE_PASSTHROUGH_ONLY"]);
  assert.deepEqual(daveDecryptBlockers(base, { ...base, daveSessionPresent: false }), ["DAVE_SESSION_ABSENT"]);

  const packet = normalizeAudioPacket(new AudioPacket(makeOpus(20), 7, 960, 42));
  assert.deepEqual([packet.sequence, packet.timestamp, packet.ssrc], [7, 960, 42]);
  assert.equal(normalizeAudioPacket(makeOpus(20)).sequence, null);
  assert.throws(() => normalizeAudioPacket({ payload: "nope" }), TypeError);
  assert.throws(() => normalizeAudioPacket(new AudioPacket(makeOpus(20), 1, 1, 0x1_0000_0000)), TypeError);
});
