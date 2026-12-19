// label: contract-fake. Offline contract tests for the Codex Live Discord DAVE duplex adapter.
// allow: SIZE_OK — single offline contract suite for discord-duplex sharing the fake gateway/DAVE/clock harness across baseline and v4 P1/P2 gates.
// A fake discord.js client/connection and fake @discordjs/voice module are injected through
// openReceiveSession hooks; real @discordjs/voice AudioPacket and real @discordjs/opus codecs
// exercise normalization and 20 ms reblocking. No Discord gateway, token, or network is used.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";
import { AudioPacket } from "@discordjs/voice";
import { GatewayIntentBits } from "discord.js";
import { RECEIVE_INTENTS } from "../discord/receive-session.mjs";
import { FRAME_BYTES, PCM } from "../src/core/pcm.mjs";
import {
  DAVE_DECRYPT_BLOCKED,
  PRIVACY_GATE_VIOLATION,
  createDaveGateState,
  createDiscordDuplex,
  daveSnapshot,
  evaluateDaveGate,
  hardDaveBlockers,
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

function fakeClock() {
  let nextId = 0;
  const clock = {
    t: 0,
    timers: new Map(),
    now() { return clock.t; },
    setTimeout(fn, ms) {
      const id = ++nextId;
      clock.timers.set(id, { fn, at: clock.t + ms });
      return id;
    },
    clearTimeout(id) { clock.timers.delete(id); },
    advance(ms) {
      const target = clock.t + ms;
      for (;;) {
        const due = [...clock.timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        clock.timers.delete(due[0]);
        clock.t = due[1].at;
        due[1].fn();
      }
      clock.t = target;
    },
  };
  return clock;
}

function makeHarness({
  members = [[OWNER_ID, false], [BOT_ID, true]], dave = true, stats = {},
  passthroughEnabled = false, consecutiveFailures = 0, failureTolerance = 36,
  reinitializing = false, lastTransitionId = 1, sessionReady = true, protocolVersion = 1,
} = {}) {
  const voice = makeVoiceHarness();
  const clock = fakeClock();
  const opsLog = { lines: [], line(message) { this.lines.push(message); } };
  const decryption = { successes: 0, failures: 0, passthroughs: 0, ...stats };
  const daveState = {
    protocolVersion,
    session: {
      ready: sessionReady,
      getDecryptionStats: (userId) => {
        if (userId !== OWNER_ID) return null;
        const snapshot = { ...decryption };
        snapshot.attempts ??= snapshot.successes + snapshot.failures;
        return snapshot;
      },
      canPassthrough: () => passthroughEnabled,
    },
    pendingTransitions: new Map(),
    reinitializing,
    consecutiveFailures,
    failureTolerance,
    downgraded: false,
    lastTransitionId,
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
  const clientIntents = [];
  class FakeClient extends EventEmitter {
    constructor(options) {
      super();
      clientIntents.push(options?.intents);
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
    voice, voiceModule: voice.module, connection, client, clientIntents, channel, joinCalls, hooks,
    subscriptions, subscribeCalls, unsubscribes, destroyCalls, decryption, daveState, clock, opsLog,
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
    hooks: h.hooks, voice: h.voiceModule, clock: h.clock, opsLog: h.opsLog, ...overrides,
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

test("initial silence stays pending and fresh decrypts are counted", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  assert.equal(adapter.fault, null);
  assert.equal(adapter.checkGates(), null);
  assert.equal(adapter.stats().frames, 0);
  h.decryption.successes = 3;
  assert.equal(adapter.checkGates(), null);
  assert.equal(adapter.stats().freshDecrypts, 3);
  await adapter.close();
});

test("transient DAVE transition failure is tolerated while decrypts continue and the gate logs a snapshot", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  const faults = [];
  adapter.on("fault", (fault) => faults.push(fault));
  h.connection.emit("debug", "[DAVE] transition packet failed; retrying");
  const frames = [];
  adapter.on("frames", (batch) => frames.push(...batch));
  emitPacket(h, makeOpus(20), { sequence: 1 });
  assert.equal(adapter.fault, null);
  assert.equal(frames.length, 1);

  h.decryption.failures = 1;
  h.daveState.consecutiveFailures = 1;
  emitPacket(h, makeOpus(20), { sequence: 2 });
  assert.equal(adapter.fault, null);
  assert.equal(adapter.stats().toleratedFailures, 1);
  const snapshotLine = h.opsLog.lines.find((line) => line.includes('"event":"transient_failure"'));
  assert.ok(snapshotLine, "the tolerated failure must be logged");
  for (const key of ["successes", "failures", "consecutiveFailures", "failureTolerance",
    "pendingTransitions", "reinitialized", "lastTransitionId"]) {
    assert.ok(snapshotLine.includes(`"${key}"`), `opsLog snapshot missing ${key}`);
  }
  assert.ok(h.opsLog.lines.some((line) => line.startsWith("dave-debug:") && line.includes("[DAVE]")));

  h.clock.advance(20);
  h.decryption.successes = 2;
  h.daveState.consecutiveFailures = 0;
  emitPacket(h, makeOpus(20), { sequence: 3 });
  assert.equal(adapter.fault, null);
  assert.deepEqual(faults, []);
  assert.equal(adapter.stats().freshDecrypts, 2);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  await adapter.close();
});

test("consecutive DAVE failures over the wrapper tolerance block both directions immediately", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  h.decryption.failures = 37;
  h.daveState.consecutiveFailures = 37;
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 0);
  assert.equal(adapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(adapter.fault?.reason, "DAVE_CONSECUTIVE_FAILURES_EXCEEDED");
  assert.deepEqual(h.player.stopCalls, [true]);
  const faultLine = h.opsLog.lines.find((line) => line.includes('"event":"fault"'));
  assert.ok(faultLine?.includes('"consecutiveFailures":37'));
  assert.ok(faultLine?.includes('"failureTolerance":36'));
  const frames = [];
  adapter.on("frames", (batch) => frames.push(...batch));
  h.subscriptions.at(-1).emit("data", new AudioPacket(makeOpus(20), 2, 0, 1111));
  assert.equal(frames.length, 0);
  await adapter.close();
});

test("a new sustained failure run below tolerance blocks after the grace window", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  h.decryption.failures = 3;
  h.daveState.consecutiveFailures = 3;
  emitPacket(h, makeOpus(20), { sequence: 1 });
  assert.equal(adapter.fault, null);
  for (let i = 0; i < 25 && adapter.fault === null; i++) {
    h.clock.advance(100);
    emitPacket(h, makeOpus(20), { sequence: i + 2 });
  }
  assert.equal(adapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(adapter.fault?.reason, "DAVE_FAILURE_RUN_SUSTAINED");
  await adapter.close();
});

test("sustained zero-decrypt packet flow blocks after the grace window", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  const frames = [];
  adapter.on("frames", (batch) => frames.push(...batch));
  for (let i = 0; i < 25 && adapter.fault === null; i++) {
    h.clock.advance(100);
    emitPacket(h, makeOpus(20), { sequence: i + 1 });
  }
  assert.equal(adapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(adapter.fault?.reason, "DAVE_NO_DECRYPTS");
  assert.ok(frames.length > 0, "packets before the grace expiry still produced frames");
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 0);
  await adapter.close();
});

test("DAVE failures that never emit receiver data age the watchdog and block both directions", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  const frames = [];
  adapter.on("frames", (batch) => frames.push(...batch));
  for (let i = 0; i < 40 && adapter.fault === null; i++) {
    h.decryption.failures = i + 1;
    h.decryption.attempts = i + 1;
    h.daveState.consecutiveFailures = i + 1;
    h.clock.advance(100);
  }
  assert.equal(adapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(adapter.fault?.reason, "DAVE_FAILURE_RUN_SUSTAINED");
  assert.ok(adapter.stats().watchdogChecks > 0, "the attempt-driven watchdog ran");
  assert.equal(frames.length, 0, "no receiver data was ever delivered");
  assert.deepEqual(h.player.stopCalls, [true]);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 0);
  h.subscriptions.at(-1).emit("data", new AudioPacket(makeOpus(20), 1, 0, 1111));
  assert.equal(frames.length, 0);
  await adapter.close();
});

test("genuine DAVE silence never trips the failure watchdog", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  h.clock.advance(10_000);
  assert.equal(adapter.fault, null);
  assert.ok(adapter.stats().watchdogChecks > 10, "the watchdog polled during silence");
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  h.clock.advance(5_000);
  assert.equal(adapter.fault, null);
  await adapter.close();
});

test("DAVE passthrough, enabled passthrough, and stream decrypt errors block at the hard invariants", async () => {
  const h = makeHarness();
  const adapter = await open(h);
  assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: makePcm48() }), 1);
  h.decryption.passthroughs = 1;
  assert.equal(adapter.checkGates()?.reason, "DAVE_PASSTHROUGH_ONLY");
  assert.equal(adapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.deepEqual(h.player.stopCalls, [true]);
  const frameCount = adapter.stats().frames;
  h.subscriptions.at(-1).emit("data", new AudioPacket(makeOpus(20), 2, 0, 1111));
  assert.equal(adapter.stats().frames, frameCount);
  await adapter.close();

  const enabled = makeHarness({ passthroughEnabled: true });
  const enabledAdapter = await open(enabled);
  assert.equal(enabledAdapter.fault?.reason, "DAVE_PASSTHROUGH_ENABLED");
  await enabledAdapter.close();

  const streamError = makeHarness();
  const streamAdapter = await open(streamError);
  streamError.subscriptions.at(-1).emit("error", Object.assign(new Error("Failed to decrypt packet"), { daveDecryptFailure: true }));
  assert.equal(streamAdapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(streamAdapter.fault?.reason, "DAVE_STREAM_DECRYPT_FAILED");
  await streamAdapter.close();
});

test("absent, unready, and protocol-less DAVE sessions block", async () => {
  const absent = makeHarness({ dave: false });
  const absentAdapter = await open(absent);
  assert.equal(absentAdapter.fault?.reason, "DAVE_SESSION_ABSENT");
  await absentAdapter.close();

  const unready = makeHarness({ sessionReady: false });
  const unreadyAdapter = await open(unready);
  assert.equal(unreadyAdapter.fault?.reason, "DAVE_SESSION_NOT_READY");
  await unreadyAdapter.close();

  const legacy = makeHarness({ protocolVersion: 0 });
  const legacyAdapter = await open(legacy);
  assert.equal(legacyAdapter.fault?.reason, "DAVE_PROTOCOL_UNSUPPORTED");
  await legacyAdapter.close();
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

test("forwards includeTypingIntent to openReceiveSession while defaulting to the four receive intents", async () => {
  const plain = makeHarness();
  const defaultAdapter = await open(plain);
  assert.equal(plain.clientIntents.length, 1);
  assert.deepEqual([...plain.clientIntents[0]], [...RECEIVE_INTENTS]);
  assert.equal(plain.clientIntents[0].includes(GatewayIntentBits.GuildMessageTyping), false);
  await defaultAdapter.close();

  const explicitFalse = makeHarness();
  const falseAdapter = await open(explicitFalse, { includeTypingIntent: false });
  assert.deepEqual([...explicitFalse.clientIntents[0]], [...RECEIVE_INTENTS]);
  await falseAdapter.close();

  const enabled = makeHarness();
  const typingAdapter = await open(enabled, { includeTypingIntent: true });
  assert.equal(enabled.clientIntents.length, 1);
  assert.equal(enabled.clientIntents[0].includes(GatewayIntentBits.GuildMessageTyping), true);
  assert.equal(enabled.clientIntents[0].length, RECEIVE_INTENTS.length + 1);
  for (const intent of RECEIVE_INTENTS) assert.equal(enabled.clientIntents[0].includes(intent), true);
  await typingAdapter.close();
  assert.equal(enabled.destroyCalls.connection, 1);
  assert.equal(enabled.client.destroyCalls, 1);
});

test("ignores non-boolean includeTypingIntent values safely without echoing the token", async () => {
  for (const value of ["true", 1, {}, null, undefined]) {
    const h = makeHarness();
    const adapter = await open(h, { includeTypingIntent: value });
    assert.equal(h.clientIntents.length, 1);
    assert.deepEqual([...h.clientIntents[0]], [...RECEIVE_INTENTS]);
    assert.equal(h.clientIntents[0].includes(GatewayIntentBits.GuildMessageTyping), false);
    for (const line of h.opsLog.lines) assert.equal(line.includes(TOKEN), false);
    await adapter.close();
  }
});

test("pure helpers unwrap RTP counters, classify occupancy, and evaluate the DAVE gate", () => {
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

  const base = {
    daveSessionPresent: true, daveSessionReady: true, daveProtocolVersion: 1,
    passthroughDisabled: true, daveDecryptedPackets: 0, decryptFailures: 0, unencryptedPassthroughPackets: 0,
    wrapper: { consecutiveFailures: 0, failureTolerance: 36, pendingTransitionIds: [], reinitializing: false, lastTransitionId: 8 },
  };
  assert.deepEqual(hardDaveBlockers(base), []);
  assert.deepEqual(hardDaveBlockers({ ...base, decryptFailures: 1 }), [], "one accumulated transition failure is not a hard block");
  assert.deepEqual(hardDaveBlockers({ ...base, unencryptedPassthroughPackets: 1 }), ["DAVE_PASSTHROUGH_ONLY"]);
  assert.deepEqual(hardDaveBlockers({ ...base, passthroughDisabled: false }), ["DAVE_PASSTHROUGH_ENABLED"]);
  assert.deepEqual(hardDaveBlockers({ ...base, wrapper: { ...base.wrapper, consecutiveFailures: 37 } }), ["DAVE_CONSECUTIVE_FAILURES_EXCEEDED"]);
  assert.deepEqual(hardDaveBlockers({ ...base, daveSessionPresent: false }), ["DAVE_SESSION_ABSENT"]);
  assert.deepEqual(hardDaveBlockers({ ...base, daveSessionReady: false }), ["DAVE_SESSION_NOT_READY"]);
  assert.deepEqual(hardDaveBlockers({ ...base, daveProtocolVersion: 0 }), ["DAVE_PROTOCOL_UNSUPPORTED"]);

  const snapshot = daveSnapshot({ ...base, decryptFailures: 2, wrapper: { ...base.wrapper, consecutiveFailures: 3, pendingTransitionIds: [7], reinitializing: true, lastTransitionId: 8 } });
  assert.deepEqual([snapshot.failures, snapshot.consecutiveFailures, snapshot.failureTolerance, snapshot.pendingTransitions,
    snapshot.reinitialized, snapshot.lastTransitionId], [2, 3, 36, [7], true, 8]);

  const failed = { ...base, decryptFailures: 1, wrapper: { ...base.wrapper, consecutiveFailures: 1 } };
  const first = evaluateDaveGate({ state: createDaveGateState(base), current: failed, now: 0, packetFlowing: true });
  assert.equal(first.reason, null);
  assert.equal(first.toleratedFailure, true);
  const recovered = evaluateDaveGate({
    state: first.state,
    current: { ...base, daveDecryptedPackets: 1, decryptFailures: 1, wrapper: { ...base.wrapper, consecutiveFailures: 0 } },
    now: 20, packetFlowing: true,
  });
  assert.equal(recovered.reason, null);

  const run = evaluateDaveGate({ state: createDaveGateState(base), current: { ...base, decryptFailures: 3, wrapper: { ...base.wrapper, consecutiveFailures: 3 } }, now: 0, packetFlowing: true });
  assert.equal(run.reason, null);
  const runAgedSilently = evaluateDaveGate({ state: run.state, current: { ...base, decryptFailures: 3, wrapper: { ...base.wrapper, consecutiveFailures: 3 } }, now: 2101, packetFlowing: false });
  assert.equal(runAgedSilently.reason, null, "a silent call never ages a failure run");
  const runAged = evaluateDaveGate({ state: run.state, current: { ...base, decryptFailures: 3, wrapper: { ...base.wrapper, consecutiveFailures: 3 } }, now: 2_101, packetFlowing: true });
  assert.equal(runAged.reason, null, "a packet gap longer than the grace resets the run window");
  const runMid = evaluateDaveGate({ state: run.state, current: { ...base, decryptFailures: 3, wrapper: { ...base.wrapper, consecutiveFailures: 3 } }, now: 1_500, packetFlowing: true });
  assert.equal(runMid.reason, null);
  const runSustained = evaluateDaveGate({ state: runMid.state, current: { ...base, decryptFailures: 3, wrapper: { ...base.wrapper, consecutiveFailures: 3 } }, now: 3_000, packetFlowing: true });
  assert.equal(runSustained.reason, "DAVE_FAILURE_RUN_SUSTAINED");

  const stalledState = { ...createDaveGateState(base), lastActivityAt: 1_000, flowStartedAt: 0, flowSuccesses: 0 };
  assert.equal(evaluateDaveGate({ state: stalledState, current: base, now: 2_101, packetFlowing: true }).reason, "DAVE_NO_DECRYPTS");
  const resetState = { ...createDaveGateState(base), lastSuccesses: 5, flowStartedAt: 0, flowSuccesses: 5 };
  assert.equal(evaluateDaveGate({ state: resetState, current: { ...base, daveDecryptedPackets: 1 }, now: 2_101, packetFlowing: true }).reason, null, "a counter reset starts a fresh decrypt window");
  assert.equal(daveSnapshot({ ...base, nativeStats: { attempts: 7 } }).attempts, 7);
  assert.equal(daveSnapshot({ ...base, decryptFailures: 2, daveDecryptedPackets: 3 }).attempts, 5);

  const packet = normalizeAudioPacket(new AudioPacket(makeOpus(20), 7, 960, 42));
  assert.deepEqual([packet.sequence, packet.timestamp, packet.ssrc], [7, 960, 42]);
  assert.equal(normalizeAudioPacket(makeOpus(20)).sequence, null);
  assert.throws(() => normalizeAudioPacket({ payload: "nope" }), TypeError);
  assert.throws(() => normalizeAudioPacket(new AudioPacket(makeOpus(20), 1, 1, 0x1_0000_0000)), TypeError);
});

function makeV4Connection({
  members = [[OWNER_ID, false], [BOT_ID, true]], dave = true, stats = {},
  passthroughEnabled = false, consecutiveFailures = 0, failureTolerance = 36,
  sessionReady = true, protocolVersion = 1,
} = {}) {
  const decryption = { successes: 0, failures: 0, passthroughs: 0, ...stats };
  const daveState = {
    protocolVersion,
    session: {
      ready: sessionReady,
      getDecryptionStats: (userId) => {
        if (userId !== OWNER_ID) return null;
        const snapshot = { ...decryption };
        snapshot.attempts ??= snapshot.successes + snapshot.failures;
        return snapshot;
      },
      canPassthrough: () => passthroughEnabled,
    },
    pendingTransitions: new Map(),
    reinitializing: false,
    consecutiveFailures,
    failureTolerance,
    downgraded: false,
    lastTransitionId: 1,
  };
  const conn = new EventEmitter();
  conn.state = {
    status: "ready",
    networking: {
      state: {
        dave: dave ? daveState : null,
        connectionData: { encryptionMode: "aead_xchacha20_poly1305_rtpsize", connectedClients: new Set(members.map(([id]) => id)) },
      },
    },
  };
  conn.joinConfig = { channelId: CHANNEL_ID, selfId: BOT_ID };
  const subscriptions = [], subscribeCalls = [], unsubscribes = [];
  conn.receiver = {
    subscriptions: new Map(),
    subscribe(userId, options) {
      subscribeCalls.push({ userId, options });
      const stream = new EventEmitter();
      stream.destroyed = false;
      stream.destroy = () => {
        stream.destroyed = true;
        conn.receiver.subscriptions.delete(userId);
        stream.emit("close");
      };
      conn.receiver.subscriptions.set(userId, stream);
      subscriptions.push(stream);
      return stream;
    },
  };
  conn.subscribe = (player) => ({ unsubscribe: () => unsubscribes.push(player) });
  conn.destroyCalls = 0;
  conn.destroy = () => { conn.destroyCalls += 1; };
  return { conn, decryption, daveState, subscriptions, subscribeCalls, unsubscribes };
}

function attachPauseSpies(player) {
  player.pauseCalls = [];
  player.unpauseCalls = 0;
  player.pause = (interpolateSilence) => {
    player.pauseCalls.push(interpolateSilence);
    player.state = { status: "paused", resource: player.state?.resource };
    return true;
  };
  player.unpause = () => {
    player.unpauseCalls += 1;
    player.state = { status: "playing", resource: player.state?.resource };
    return true;
  };
}

function emitConnStatus(conn, nextStatus) {
  const prev = { ...conn.state };
  conn.state = { ...conn.state, status: nextStatus };
  conn.emit("stateChange", prev, conn.state);
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

test("P1 soft grace recovers within disconnectGraceMs without rejoin, coalesces Disconnected, and stays off by default", async () => {
  const off = makeHarness();
  const offAdapter = await open(off);
  const offEvents = [];
  offAdapter.on("reconnecting", (e) => offEvents.push(e));
  emitConnStatus(off.connection, "disconnected");
  assert.equal(offEvents.length, 0);
  assert.equal(offAdapter.mediaSuspended, false);
  assert.equal(offAdapter.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 1);
  await offAdapter.close();

  const h = makeHarness();
  const waitDaveCalls = [];
  h.hooks.waitForDaveReady = async (conn, opts) => {
    waitDaveCalls.push({ conn, hasClock: typeof opts?.clock?.now === "function", hasSignal: Boolean(opts?.signal) });
    return true;
  };
  const adapter = await open(h, { reconnect: { enabled: true, disconnectGraceMs: 5_000 } });
  const events = [];
  adapter.on("reconnecting", (e) => events.push(["reconnecting", e]));
  adapter.on("reconnected", (e) => events.push(["reconnected", e]));

  // Non-Disconnected transitions never trigger recovery.
  emitConnStatus(h.connection, "signalling");
  emitConnStatus(h.connection, "connecting");
  assert.equal(events.length, 0);
  assert.equal(adapter.mediaSuspended, false);

  assert.equal(adapter.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 1);
  emitConnStatus(h.connection, "disconnected");
  emitConnStatus(h.connection, "disconnected"); // single-flight coalesce
  assert.equal(events.length, 1);
  assert.equal(events[0][0], "reconnecting");
  assert.equal(adapter.mediaSuspended, true);
  assert.equal(adapter.recovering, true);
  assert.equal(adapter.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 0);

  const waitPromise = adapter.waitForRecovery();
  h.clock.advance(2_000);
  emitConnStatus(h.connection, "signalling");
  h.clock.advance(1_000);
  emitConnStatus(h.connection, "connecting");
  h.clock.advance(1_000);
  emitConnStatus(h.connection, "ready");
  const outcome = await waitPromise;
  assert.deepEqual(outcome, { ok: true, mode: "soft", attempts: 0 });
  assert.equal(h.joinCalls.length, 1, "soft grace must not call session.rejoinVoice");
  assert.equal(adapter.mediaSuspended, false);
  assert.equal(adapter.recovering, false);
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], ["reconnected", { mode: "soft", attempts: 0 }]);
  assert.equal(waitDaveCalls.at(-1).hasClock, true);
  assert.equal(waitDaveCalls.at(-1).hasSignal, true);
  assert.equal(adapter.writePcm48({ epoch: "e1", gen: 2, pcm: makePcm48() }), 1);
  await adapter.close();
});

test("P1 hard rejoin resets SSRC, exempts Stage-2 bot voiceStateUpdate, isolates old transport, and bounds attempts", async () => {
  const h = makeHarness();
  const nextConn = makeV4Connection();
  let rejoinCallCount = 0;
  h.hooks.joinVoice = (opts) => {
    h.joinCalls.push(opts);
    if (h.joinCalls.length === 1) return h.connection;
    rejoinCallCount += 1;
    if (rejoinCallCount === 1) throw new Error("transient gateway failure");
    return nextConn.conn;
  };
  const adapter = await open(h, {
    reconnect: { enabled: true, disconnectGraceMs: 5_000, maxRejoinAttempts: 5, backoffMs: [1000, 2000, 4000, 8000, 15000] },
  });

  // Establish initial SSRC=500 before drop.
  const frames = [];
  adapter.on("frames", (batch) => frames.push(...batch));
  emitPacket(h, makeOpus(20), { sequence: 1, timestamp: 0, ssrc: 500 });
  assert.equal(frames.length, 1);
  const oldStream = h.subscriptions.at(-1);

  emitConnStatus(h.connection, "disconnected");
  const recovery = adapter.waitForRecovery();
  // Stage-2 bot voiceStateUpdate (bot_absent) during recovery is exempt.
  h.emitLeave(BOT_ID);
  assert.equal(adapter.fault, null);

  // Grace expires at 5000ms -> backoff 1000ms (attempt 1 fails) -> backoff 2000ms (attempt 2 succeeds).
  h.clock.advance(5_000);
  await flushMicrotasks();
  h.clock.advance(1_000);
  await flushMicrotasks();
  assert.equal(rejoinCallCount, 1);
  assert.equal(adapter.mediaSuspended, true);
  h.clock.advance(2_000);
  await flushMicrotasks();
  const outcome = await recovery;
  assert.deepEqual(outcome, { ok: true, mode: "rejoin", attempts: 2 });
  assert.equal(adapter.mediaSuspended, false);
  assert.equal(adapter.fault, null);
  assert.equal(h.joinCalls.at(-1).daveEncryption, true);
  assert.equal(h.unsubscribes.length, 1, "old player subscription must be detached on rebind");

  // Old transport events must not disturb the rebound connection.
  emitConnStatus(h.connection, "disconnected");
  oldStream.emit("data", new AudioPacket(makeOpus(20), 2, 960, 500));
  assert.equal(adapter.recovering, false);
  assert.equal(adapter.fault, null);

  // New SSRC=9999 accepted after SSRC reset.
  nextConn.subscriptions.at(-1).emit("data", new AudioPacket(makeOpus(20), 10, 0, 9999));
  assert.equal(frames.length, 2);
  assert.equal(frames[1].ssrc, 9999);
  assert.equal(adapter.fault, null);
  await adapter.close();

  // Bounded attempts: exhaustion produces terminal fault and leaves 0 timers.
  const exh = makeHarness();
  let exhJoins = 0;
  exh.hooks.joinVoice = (opts) => {
    exh.joinCalls.push(opts);
    exhJoins += 1;
    if (exhJoins === 1) return exh.connection;
    throw new Error("still down");
  };
  const exhAdapter = await open(exh, {
    reconnect: { enabled: true, disconnectGraceMs: 100, maxRejoinAttempts: 2, backoffMs: [50, 100] },
  });
  emitConnStatus(exh.connection, "disconnected");
  const exhRec = exhAdapter.waitForRecovery();
  exh.clock.advance(100);
  await flushMicrotasks();
  exh.clock.advance(50);
  await flushMicrotasks();
  exh.clock.advance(100);
  await flushMicrotasks();
  const exhOut = await exhRec;
  assert.equal(exhOut.ok, false);
  assert.equal(exhAdapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(exhAdapter.fault?.reason, "RECONNECT_EXHAUSTED");
  assert.equal(exhAdapter.mediaSuspended, true);
  assert.equal(exh.clock.timers.size, 0);
  await exhAdapter.close();
});

test("P1 Stage-3 re-gate fails closed on unencryptedPassthroughPackets, waitForDaveReady false/throw, or occupancy breach", async () => {
  // (a) unencryptedPassthroughPackets: 1 -> terminal DAVE_PASSTHROUGH_ONLY, never emits reconnected.
  const pt = makeHarness();
  const ptNext = makeV4Connection({ stats: { passthroughs: 1 } });
  pt.hooks.joinVoice = (opts) => {
    pt.joinCalls.push(opts);
    return pt.joinCalls.length === 1 ? pt.connection : ptNext.conn;
  };
  const ptAdapter = await open(pt, {
    reconnect: { enabled: true, disconnectGraceMs: 100, maxRejoinAttempts: 2, backoffMs: [50] },
  });
  const ptReconnected = [];
  ptAdapter.on("reconnected", (e) => ptReconnected.push(e));
  emitConnStatus(pt.connection, "disconnected");
  const ptRec = ptAdapter.waitForRecovery();
  pt.clock.advance(100);
  await flushMicrotasks();
  pt.clock.advance(50);
  await flushMicrotasks();
  await ptRec;
  assert.equal(ptAdapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(ptAdapter.fault?.reason, "DAVE_PASSTHROUGH_ONLY");
  assert.equal(ptAdapter.mediaSuspended, true);
  assert.equal(ptReconnected.length, 0);
  assert.equal(ptAdapter.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 0);
  await ptAdapter.close();

  // (b) waitForDaveReady => false -> terminal DAVE_SESSION_NOT_READY, mediaSuspended stays true.
  const nr = makeHarness();
  let daveCalls = 0;
  nr.hooks.waitForDaveReady = async () => {
    daveCalls += 1;
    return daveCalls === 1;
  };
  const nrAdapter = await open(nr, { reconnect: { enabled: true, disconnectGraceMs: 100 } });
  emitConnStatus(nr.connection, "disconnected");
  const nrRec = nrAdapter.waitForRecovery();
  emitConnStatus(nr.connection, "ready");
  await nrRec;
  assert.equal(nrAdapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(nrAdapter.fault?.reason, "DAVE_SESSION_NOT_READY");
  assert.equal(nrAdapter.mediaSuspended, true);
  assert.equal(nr.clock.timers.size, 0);
  await nrAdapter.close();

  // (c) waitForDaveReady throws -> terminal DAVE_READINESS_CHECK_FAILED.
  const th = makeHarness();
  let thCalls = 0;
  th.hooks.waitForDaveReady = async () => {
    thCalls += 1;
    if (thCalls === 1) return true;
    throw new Error("probe exploded");
  };
  const thAdapter = await open(th, { reconnect: { enabled: true, disconnectGraceMs: 100 } });
  emitConnStatus(th.connection, "disconnected");
  const thRec = thAdapter.waitForRecovery();
  emitConnStatus(th.connection, "ready");
  await thRec;
  assert.equal(thAdapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(thAdapter.fault?.reason, "DAVE_READINESS_CHECK_FAILED");
  assert.equal(thAdapter.mediaSuspended, true);
  await thAdapter.close();

  // (d) Default clock-based pollDaveReady bounds wait and leaves 0 timers on timeout.
  const poll = makeHarness();
  delete poll.hooks.waitForDaveReady;
  const pollAdapter = await open(poll, {
    reconnect: { enabled: true, disconnectGraceMs: 100, daveReadyTimeoutMs: 500, davePollIntervalMs: 100 },
  });
  poll.daveState.session.ready = false;
  emitConnStatus(poll.connection, "disconnected");
  const pollRec = pollAdapter.waitForRecovery();
  emitConnStatus(poll.connection, "ready");
  await flushMicrotasks();
  for (let i = 0; i < 6; i += 1) {
    poll.clock.advance(100);
    await flushMicrotasks();
  }
  await pollRec;
  assert.equal(pollAdapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(pollAdapter.fault?.reason, "DAVE_SESSION_NOT_READY");
  assert.equal(poll.clock.timers.size, 0);
  await pollAdapter.close();
});

test("P1 OWNER_ABSENT (null & move), 3rd-party join, and OWNER_IS_BOT during recovery execute 0ms sync cutoff", async () => {
  const cases = [
    {
      label: "OWNER_ABSENT after===null",
      reason: "OWNER_ABSENT",
      trigger: (h) => h.emitLeave(OWNER_ID),
    },
    {
      label: "OWNER_ABSENT channel move",
      reason: "OWNER_ABSENT",
      trigger: (h) => h.client.emit("voiceStateUpdate", voiceState(OWNER_ID, CHANNEL_ID), voiceState(OWNER_ID, "999000111222")),
    },
    {
      label: "ROOM_NOT_EXCLUSIVE 3rd-party join",
      reason: "ROOM_NOT_EXCLUSIVE",
      trigger: (h) => h.emitJoin(OTHER_ID),
    },
    {
      label: "OWNER_IS_BOT",
      reason: "OWNER_IS_BOT",
      trigger: (h) => {
        h.client.emit("voiceStateUpdate", voiceState(OWNER_ID, "other-ch", true), voiceState(OWNER_ID, CHANNEL_ID, true));
      },
    },
  ];
  for (const scenario of cases) {
    const h = makeHarness();
    const adapter = await open(h, {
      reconnect: { enabled: true, disconnectGraceMs: 5_000, maxRejoinAttempts: 3, backoffMs: [1000] },
    });
    const reconnected = [];
    adapter.on("reconnected", (e) => reconnected.push(e));
    emitConnStatus(h.connection, "disconnected");
    const recPromise = adapter.waitForRecovery();
    assert.ok(h.clock.timers.size > 0, `${scenario.label}: soft-grace timer should be armed`);

    // Trigger privacy breach at t=0ms synchronously before advancing clock.
    scenario.trigger(h);
    assert.equal(adapter.fault?.code, PRIVACY_GATE_VIOLATION, scenario.label);
    assert.equal(adapter.fault?.reason, scenario.reason, scenario.label);
    assert.equal(adapter.mediaSuspended, true, scenario.label);
    assert.equal(h.clock.timers.size, 0, `${scenario.label}: recovery timers must be preempted at 0ms`);

    h.clock.advance(60_000);
    await flushMicrotasks();
    const out = await recPromise;
    assert.equal(out.ok, false, scenario.label);
    assert.equal(h.joinCalls.length, 1, `${scenario.label}: must not attempt rejoin after privacy fault`);
    assert.equal(reconnected.length, 0, scenario.label);
    await adapter.close();

    // Also verify AbortSignal preemption during Stage-3 waitForDaveReady for OWNER_ABSENT.
    if (scenario.label === "OWNER_ABSENT after===null") {
      const h3 = makeHarness();
      let sig3 = null;
      let calls3 = 0;
      h3.hooks.waitForDaveReady = async (_conn, opts) => {
        calls3 += 1;
        if (calls3 === 1) return true;
        sig3 = opts.signal;
        return new Promise((resolve) => {
          opts.signal.addEventListener("abort", () => resolve(false), { once: true });
        });
      };
      const a3 = await open(h3, { reconnect: { enabled: true, disconnectGraceMs: 5_000 } });
      emitConnStatus(h3.connection, "disconnected");
      const r3 = a3.waitForRecovery();
      emitConnStatus(h3.connection, "ready");
      await flushMicrotasks();
      assert.equal(sig3?.aborted, false);
      h3.emitLeave(OWNER_ID);
      assert.equal(sig3?.aborted, true, "Stage-3 waitForDaveReady signal must abort at 0ms on OWNER_ABSENT");
      assert.equal(a3.fault?.reason, "OWNER_ABSENT");
      await r3;
      await a3.close();
    }
  }
});

test("P2 pausePlayback/resumePlayback buffer up to 30 frames, ignore Idle while paused, and finishPlayback writes 13x20ms=260ms Opus tail", async () => {
  const h = makeHarness();
  const adapter = await open(h, { tailPaddingMs: 250, maxHoldFrames: 30 });
  attachPauseSpies(h.player);
  const events = [];
  for (const name of ["playbackStarted", "playbackPaused", "playbackResumed", "playbackFinished", "playbackDrained"]) {
    adapter.on(name, (payload) => events.push([name, payload]));
  }

  assert.equal(adapter.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 1);
  assert.equal(adapter.pausePlayback(1), true);
  assert.equal(adapter.pausePlayback(1), false, "duplicate pause is a no-op");
  assert.deepEqual(h.player.pauseCalls, [true]);

  // Idle while paused is ignored (no playbackDrained, stream stays open).
  h.player.emit("stateChange", { status: "paused" }, { status: "idle" });
  assert.equal(events.some(([name]) => name === "playbackDrained"), false);

  // Write 35 frames while paused -> drop oldest 5, hold 30, 0 written to stream yet.
  for (let i = 0; i < 35; i += 1) {
    assert.equal(adapter.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 1);
  }
  assert.equal(adapter.stats().opusPackets, 1);
  assert.equal(adapter.stats().pausedDroppedFrames, 5);

  // finishPlayback while paused defers until resumePlayback.
  assert.equal(adapter.finishPlayback(1), true);
  assert.equal(adapter.finishPlayback(1), false, "duplicate finish while paused is a no-op");
  assert.equal(adapter.stats().tailOpusPackets, 0);

  // Resume drains 30 held frames, calls unpause, then appends 13x20ms=260ms tail and ends stream.
  assert.equal(adapter.resumePlayback(1), true);
  assert.equal(h.player.unpauseCalls, 1);
  assert.equal(adapter.stats().opusPackets, 31);
  assert.equal(adapter.stats().tailOpusPackets, 13);
  const stream = h.player.playCalls[0].stream;
  assert.equal(stream.writableEnded, true);

  // Duplicate finishPlayback and gen>currentGen / null are safe no-ops; late write to ended gen is stale.
  assert.equal(adapter.finishPlayback(1), false);
  assert.equal(adapter.finishPlayback(null), false);
  assert.equal(adapter.finishPlayback(2), false);
  assert.equal(adapter.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 0);
  assert.equal(adapter.stats().tailOpusPackets, 13);

  // Verify every emitted packet (31 audio + 13 tail = 44) decodes to 3840 bytes, and last 13 are near-silent.
  const packets = drainPlayer(h);
  assert.equal(packets.length, 44);
  const dec = new OpusEncoder(PCM.sampleRate, PCM.channels);
  for (const pkt of packets) assert.equal(Buffer.from(dec.decode(pkt)).byteLength, FRAME_BYTES);
  const lastTailPcm = Buffer.from(dec.decode(packets.at(-1)));
  let peak = 0;
  for (let i = 0; i < lastTailPcm.length; i += 2) peak = Math.max(peak, Math.abs(lastTailPcm.readInt16LE(i)));
  assert.ok(peak < 50, `tail Opus frame must decode to near-silence, got peak=${peak}`);

  // Player transitions to Idle -> playbackDrained fires AFTER playbackFinished.
  h.player.emit("stateChange", { status: "playing" }, { status: "idle" });
  assert.deepEqual(events.map(([name]) => name), [
    "playbackStarted", "playbackPaused", "playbackResumed", "playbackFinished", "playbackDrained",
  ]);
  await adapter.close();
});

test("P2 stopPlayback, gen>currentGen, and fail during pause clear queue with 0 tail and no playbackDrained", async () => {
  // (a) stopPlayback during pause -> 0 held frames written, 0 tail, no playbackDrained.
  const s = makeHarness();
  const sa = await open(s, { tailPaddingMs: 250 });
  attachPauseSpies(s.player);
  const sEvents = [];
  for (const name of ["playbackFinished", "playbackDrained", "playbackStopped"]) {
    sa.on(name, () => sEvents.push(name));
  }
  assert.equal(sa.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 1);
  assert.equal(sa.pausePlayback(1), true);
  assert.equal(sa.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 1);
  assert.equal(sa.finishPlayback(1), true);
  assert.equal(sa.stopPlayback(1), true);
  assert.equal(sa.paused, false);
  assert.equal(sa.stats().opusPackets, 1);
  assert.equal(sa.stats().tailOpusPackets, 0);
  assert.equal(s.player.playCalls[0].stream.destroyed, true);
  assert.deepEqual(sEvents, ["playbackStopped"]);
  assert.equal(sa.resumePlayback(1), false);
  await sa.close();

  // (b) gen > currentGen during pause clears pause/queue/endPending with 0 tail and no playbackDrained.
  const g = makeHarness();
  const ga = await open(g, { tailPaddingMs: 250 });
  attachPauseSpies(g.player);
  const gDrained = [];
  ga.on("playbackDrained", (e) => gDrained.push(e));
  assert.equal(ga.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 1);
  assert.equal(ga.pausePlayback(1), true);
  assert.equal(ga.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 1);
  assert.equal(ga.finishPlayback(1), true);
  assert.equal(ga.writePcm48({ epoch: "e1", gen: 2, pcm: makePcm48() }), 1);
  assert.equal(ga.paused, false);
  assert.equal(ga.stats().tailOpusPackets, 0);
  assert.equal(g.player.playCalls[0].stream.destroyed, true);
  assert.equal(gDrained.length, 0);
  assert.equal(ga.finishPlayback(2), true);
  assert.equal(ga.stats().tailOpusPackets, 13);
  await ga.close();

  // (c) fail() during pause -> 0 plaintext, 0 tail, no playbackDrained.
  const f = makeHarness();
  const fa = await open(f, { tailPaddingMs: 250 });
  attachPauseSpies(f.player);
  const fDrained = [];
  fa.on("playbackDrained", () => fDrained.push(true));
  assert.equal(fa.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 1);
  assert.equal(fa.pausePlayback(1), true);
  assert.equal(fa.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 1);
  f.emitLeave(OWNER_ID);
  assert.equal(fa.fault?.reason, "OWNER_ABSENT");
  assert.equal(fa.paused, false);
  assert.equal(fa.stats().opusPackets, 1);
  assert.equal(fa.stats().tailOpusPackets, 0);
  assert.equal(fDrained.length, 0);
  await fa.close();

  // (d) Default tailPaddingMs: 0 writes 0 tail packets on finishPlayback.
  const z = makeHarness();
  const za = await open(z);
  assert.equal(za.writePcm48({ epoch: "e1", gen: 1, pcm: makePcm48() }), 1);
  assert.equal(za.finishPlayback(1), true);
  assert.equal(za.stats().tailOpusPackets, 0);
  assert.equal(z.player.playCalls[0].stream.writableEnded, true);
  await za.close();
});

test("malformed reconnect/tail config, missing player, and waitForRecovery abort/timeout fail closed cleanly", async () => {
  const h = makeHarness();
  const badConfigs = [
    { reconnect: "yes" },
    { reconnect: { enabled: "true" } },
    { reconnect: { enabled: true, backoffMs: [] } },
    { reconnect: { enabled: true, backoffMs: [-1] } },
    { reconnect: { enabled: true, maxRejoinAttempts: 0 } },
    { reconnect: { enabled: true, disconnectGraceMs: -10 } },
    { tailPaddingMs: -5 },
    { maxHoldFrames: 0 },
  ];
  for (const bad of badConfigs) {
    await assert.rejects(
      openDiscordDuplex({ token: TOKEN, hooks: h.hooks, voice: h.voiceModule, clock: h.clock, ...bad }),
      (err) => err instanceof TypeError || err instanceof RangeError,
    );
  }
  assert.equal(h.joinCalls.length, 0);

  // Missing player fails closed in createDiscordDuplex.
  assert.throws(() => createDiscordDuplex({
    session: { guildId: GUILD_ID, channelId: CHANNEL_ID, ownerId: OWNER_ID, connection: h.connection, client: h.client, close: async () => {} },
    voice: { createAudioPlayer: () => null },
  }), TypeError);

  // waitForRecovery respects AbortSignal and timeoutMs without leaking timers.
  const wr = makeHarness();
  const wra = await open(wr, { reconnect: { enabled: true, disconnectGraceMs: 5_000 } });
  emitConnStatus(wr.connection, "disconnected");
  const ac = new AbortController();
  const abortedWait = wra.waitForRecovery({ signal: ac.signal });
  ac.abort();
  assert.deepEqual(await abortedWait, { ok: false, reason: "ABORTED" });

  const timedWait = wra.waitForRecovery({ timeoutMs: 200 });
  wr.clock.advance(200);
  assert.deepEqual(await timedWait, { ok: false, reason: "TIMEOUT" });
  await wra.close();
  assert.equal(wr.clock.timers.size, 0);
});

test("P1 bot_absent during recovery does not mask subsequent 3rd-party join or owner departure", async () => {
  // (a) Stage-2 bot_absent followed by 3rd-party join -> 0ms sync cutoff ROOM_NOT_EXCLUSIVE, 0 timers left.
  const third = makeHarness();
  const thirdAdapter = await open(third, {
    reconnect: { enabled: true, disconnectGraceMs: 5_000, maxRejoinAttempts: 3, backoffMs: [1000] },
  });
  const thirdReconnected = [];
  thirdAdapter.on("reconnected", (e) => thirdReconnected.push(e));
  emitConnStatus(third.connection, "disconnected");
  const thirdRec = thirdAdapter.waitForRecovery();
  third.emitLeave(BOT_ID);
  assert.equal(thirdAdapter.fault, null, "bot_absent alone during recovery stays exempt");
  assert.ok(third.clock.timers.size > 0);
  third.emitJoin(OTHER_ID);
  assert.equal(thirdAdapter.fault?.code, PRIVACY_GATE_VIOLATION);
  assert.equal(thirdAdapter.fault?.reason, "ROOM_NOT_EXCLUSIVE");
  assert.equal(thirdAdapter.mediaSuspended, true);
  assert.equal(third.clock.timers.size, 0, "recovery timers must abort at 0ms");
  third.clock.advance(60_000);
  await flushMicrotasks();
  assert.equal((await thirdRec).ok, false);
  assert.equal(third.joinCalls.length, 1);
  assert.equal(thirdReconnected.length, 0);
  await thirdAdapter.close();

  // (b) Stage-2 bot_absent followed by owner departure (null and move) -> 0ms sync cutoff OWNER_ABSENT, 0 timers left.
  for (const [label, trigger] of [
    ["after===null", (h) => h.emitLeave(OWNER_ID)],
    ["channel move", (h) => h.client.emit("voiceStateUpdate", voiceState(OWNER_ID, CHANNEL_ID), voiceState(OWNER_ID, "999000111222"))],
  ]) {
    const owner = makeHarness();
    const ownerAdapter = await open(owner, {
      reconnect: { enabled: true, disconnectGraceMs: 5_000, maxRejoinAttempts: 3, backoffMs: [1000] },
    });
    emitConnStatus(owner.connection, "disconnected");
    const ownerRec = ownerAdapter.waitForRecovery();
    owner.emitLeave(BOT_ID);
    assert.equal(ownerAdapter.fault, null, `${label}: bot_absent alone stays exempt`);
    trigger(owner);
    assert.equal(ownerAdapter.fault?.code, PRIVACY_GATE_VIOLATION, label);
    assert.equal(ownerAdapter.fault?.reason, "OWNER_ABSENT", label);
    assert.equal(ownerAdapter.mediaSuspended, true, label);
    assert.equal(owner.clock.timers.size, 0, `${label}: recovery timers must abort at 0ms`);
    owner.clock.advance(60_000);
    await flushMicrotasks();
    assert.equal((await ownerRec).ok, false, label);
    assert.equal(owner.joinCalls.length, 1, label);
    await ownerAdapter.close();
  }
});

test("P1 synchronous waitForRecovery inside reconnecting listener awaits full Stage 1-3 re-gate", async () => {
  // (a) Happy path: waitForRecovery called synchronously from "reconnecting" waits through soft grace, rejoin, and Stage-3 DAVE re-gate.
  const h = makeHarness();
  const nextConn = makeV4Connection();
  h.hooks.joinVoice = (opts) => {
    h.joinCalls.push(opts);
    return h.joinCalls.length === 1 ? h.connection : nextConn.conn;
  };
  let waitDaveCalls = 0;
  h.hooks.waitForDaveReady = async () => {
    waitDaveCalls += 1;
    return true;
  };
  const adapter = await open(h, {
    reconnect: { enabled: true, disconnectGraceMs: 200, maxRejoinAttempts: 2, backoffMs: [100] },
  });
  const reconnected = [];
  let listenerState = null;
  let syncWait = null;
  let settled = false;
  let waitOutcome = null;
  adapter.on("reconnected", (e) => reconnected.push(e));
  adapter.on("reconnecting", () => {
    listenerState = { mediaSuspended: adapter.mediaSuspended, recovering: adapter.recovering };
    syncWait = adapter.waitForRecovery({ timeoutMs: 5_000 });
    syncWait.then((res) => {
      settled = true;
      waitOutcome = res;
    });
  });

  emitConnStatus(h.connection, "disconnected");
  assert.deepEqual(listenerState, { mediaSuspended: true, recovering: true });
  assert.ok(syncWait !== null, "reconnecting listener must have invoked waitForRecovery");
  await flushMicrotasks();
  assert.equal(settled, false, "waitForRecovery must not resolve early before Stage 1-3 completes");
  assert.equal(reconnected.length, 0);
  assert.equal(adapter.mediaSuspended, true);
  assert.equal(h.joinCalls.length, 1);

  // Soft grace expires (200ms) -> rejoin backoff (100ms) -> rejoin + Stage-3 re-gate.
  h.clock.advance(200);
  await flushMicrotasks();
  assert.equal(settled, false, "waitForRecovery must still wait during rejoin backoff");
  h.clock.advance(100);
  await flushMicrotasks();
  const outcome = await syncWait;
  assert.equal(settled, true);
  assert.deepEqual(outcome, { ok: true, mode: "rejoin", attempts: 1 });
  assert.deepEqual(waitOutcome, outcome);
  assert.equal(h.joinCalls.length, 2);
  assert.equal(waitDaveCalls, 2, "Stage-3 waitForDaveReady must run before waitForRecovery resolves");
  assert.equal(reconnected.length, 1);
  assert.equal(adapter.mediaSuspended, false);
  assert.equal(adapter.recovering, false);
  await adapter.close();
  assert.equal(h.clock.timers.size, 0);

  // (b) Fail-closed path: Stage-3 DAVE blocker during sync waitForRecovery resolves ok:false and never lifts mediaSuspended.
  const pt = makeHarness();
  const ptNext = makeV4Connection({ stats: { passthroughs: 1 } });
  pt.hooks.joinVoice = (opts) => {
    pt.joinCalls.push(opts);
    return pt.joinCalls.length === 1 ? pt.connection : ptNext.conn;
  };
  const ptAdapter = await open(pt, {
    reconnect: { enabled: true, disconnectGraceMs: 100, maxRejoinAttempts: 2, backoffMs: [50] },
  });
  const ptReconnected = [];
  let ptWait = null;
  let ptSettled = false;
  ptAdapter.on("reconnected", (e) => ptReconnected.push(e));
  ptAdapter.on("reconnecting", () => {
    ptWait = ptAdapter.waitForRecovery({ timeoutMs: 5_000 });
    ptWait.then(() => { ptSettled = true; });
  });

  emitConnStatus(pt.connection, "disconnected");
  await flushMicrotasks();
  assert.equal(ptSettled, false, "waitForRecovery must stay pending until Stage-3 re-gate runs");
  pt.clock.advance(100);
  await flushMicrotasks();
  pt.clock.advance(50);
  await flushMicrotasks();
  const ptOutcome = await ptWait;
  assert.equal(ptOutcome.ok, false);
  assert.equal(ptAdapter.fault?.code, DAVE_DECRYPT_BLOCKED);
  assert.equal(ptAdapter.fault?.reason, "DAVE_PASSTHROUGH_ONLY");
  assert.equal(ptAdapter.mediaSuspended, true);
  assert.equal(ptReconnected.length, 0);
  await ptAdapter.close();
  assert.equal(pt.clock.timers.size, 0);
});
