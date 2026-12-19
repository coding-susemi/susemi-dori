// allow: SIZE_OK — one offline v4 E2E suite exercising real createCodexDiscordCall,
// createDiscordDuplex (@discordjs/opus), createLiveHandoff, startFakeEndpoint (local pipe),
// and CodexAppServer (fake-codex-app-server.mjs) across all five IS-1..IS-6 contracts.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createClient } from "../src/adapters/body-endpoint/client.mjs";
import { CodexAppServer } from "../src/adapters/codex-live/app-server.mjs";
import { createDiscordDuplex } from "../src/adapters/codex-live/discord-duplex.mjs";
import { analyzeRealtimeSchema } from "../src/adapters/codex-live/preflight.mjs";
import { FRAME_BYTES, FRAME_MS, PCM, rms } from "../src/core/pcm.mjs";
import { createCodexDiscordCall } from "../src/front/codex-discord-call.mjs";
import { KOREAN_INITIAL_ITEMS } from "../src/front/codex-live-prompts.mjs";
import { RECOVERY_STATUS_HEADER } from "../src/front/reconnect-policy.mjs";
import { SECRET_NOTICE } from "../src/front/voice-filter.mjs";
import { connectPlain, feedEvent, startFakeEndpoint, success } from "./support/fake-endpoint.mjs";

const { OpusEncoder } = createRequire(import.meta.url)("@discordjs/opus");
const VOICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CODEX = join(VOICE_ROOT, "test", "support", "fake-codex-app-server.mjs");

const BODY = "body-v4-e2e";
const GUILD = "1471365369813008481";
const CHANNEL = "1471365370723176550";
const CONFIRM = "1471365370723176551";
const OWNER = "682201334220324894";
const BOT = "1471360434035621932";
const OTHER = "999999999999999999";
const TOKEN = "SENTINEL-DISCORD-TOKEN-v4-e2e";
const SECRET_1 = "sk-secret123456789012345678";
const SECRET_2 = "sk-secret999999999999999999";
const FORBIDDEN_V3_KEYS = [
  "turnDetection", "turn_detection", "semantic_vad",
  "noiseReduction", "noise_reduction", "far_field", "speed",
];
const APP_TIMEOUTS = Object.freeze({
  rpcMs: 4_000, sdpMs: 1_500, settlementMs: 500, interruptMs: 2_000, stopMs: 1_000, shutdownMs: 1_000,
});

const CLEANUPS = [];
after(async () => {
  for (const cleanup of CLEANUPS.splice(0).reverse()) await cleanup();
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  CLEANUPS.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l));
}

function makeFakeClock(startMs = 0) {
  let idSeq = 0;
  const clock = {
    t: startMs,
    timers: new Map(),
    now() { return clock.t; },
    setTimeout(fn, ms) {
      const id = ++idSeq;
      clock.timers.set(id, { fn, at: clock.t + Math.max(0, ms) });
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

const microFlush = async (turns = 16) => {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
};

const tick = () => new Promise((resolveDone) => setImmediate(resolveDone));

/** Bounded circuit breaker for local-pipe IPC and child-process events; timing stays on fakeClock. */
async function until(pred, label, { clock = null, stepMs = 0, timeoutMs = 5_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) assert.fail(`condition not reached: ${label}`);
    if (clock && stepMs > 0) clock.advance(stepMs);
    await tick();
  }
}

function toneFrame(freqHz, amplitude, phaseOffset = 0) {
  const pcm = Buffer.alloc(FRAME_BYTES);
  const samples = FRAME_BYTES / 4;
  for (let i = 0; i < samples; i += 1) {
    const value = Math.max(-32768, Math.min(32767, Math.round(
      Math.sin((2 * Math.PI * freqHz * i) / PCM.sampleRate + phaseOffset) * amplitude,
    )));
    pcm.writeInt16LE(value, i * 4);
    pcm.writeInt16LE(value, i * 4 + 2);
  }
  return { pcm, sampleRate: PCM.sampleRate, channels: PCM.channels, encoding: "s16le" };
}

function broadbandRoadNoiseFrame(seedStart, amplitude) {
  const pcm = Buffer.alloc(FRAME_BYTES);
  let state = seedStart >>> 0;
  const samples = FRAME_BYTES / 4;
  for (let i = 0; i < samples; i += 1) {
    state = (1664525 * state + 1013904223) >>> 0;
    const white = (state / 0xffffffff) * 2 - 1;
    const rumble = Math.sin((2 * Math.PI * 240 * i) / PCM.sampleRate);
    const sample = Math.max(-32768, Math.min(32767, Math.round((0.7 * white + 0.3 * rumble) * amplitude)));
    pcm.writeInt16LE(sample, i * 4);
    pcm.writeInt16LE(sample, i * 4 + 2);
  }
  return { pcm, sampleRate: PCM.sampleRate, channels: PCM.channels, encoding: "s16le" };
}

const silenceFrame = () => ({ pcm: Buffer.alloc(FRAME_BYTES), sampleRate: PCM.sampleRate, channels: PCM.channels, encoding: "s16le" });

function makeOpusPacket(freqHz = 440, amplitude = 8000) {
  const encoder = new OpusEncoder(PCM.sampleRate, PCM.channels);
  return Buffer.from(encoder.encode(toneFrame(freqHz, amplitude).pcm, 960));
}

function voiceState(id, channelId, bot = false) {
  return { id, channelId, guild: { id: GUILD }, member: { id, user: { id, bot } } };
}

async function startBodyPipe() {
  const state = { isStreaming: false, turn_epoch: 5, compacting: false, editor_has_draft: false, paused: false };
  const visible = [];
  const byCid = new Map();
  const promptCommands = [];
  let peer = null;
  let seq = 0;

  const endpoint = await startFakeEndpoint({
    get_state: (cmd) => success(cmd, state),
    subscribe: (cmd, socketPeer) => {
      peer = socketPeer;
      return success(cmd, { cursor: seq });
    },
    prompt: (cmd) => {
      const cid = cmd.clientMessageId;
      const message = cmd.message ?? "";
      promptCommands.push({ clientMessageId: cid, message });
      state.isStreaming = true;
      state.turn_epoch += 1;
      byCid.set(cid, { message, turnEpoch: state.turn_epoch });
      visible.push(
        { id: `adm-${cid}`, type: "custom", customType: "rpc_client_message_admission", data: { clientMessageId: cid } },
        { id: `usr-${cid}`, type: "message", message: { role: "user", content: [{ type: "text", text: message }], clientMessageId: cid } },
      );
      return success(cmd, { disposition: "started", replayed: false });
    },
    get_entries: (cmd) => {
      const end = cmd.before === undefined ? visible.length : Math.max(0, visible.findIndex((e) => e.id === cmd.before));
      const start = Math.max(0, end - cmd.tail);
      const page = visible.slice(start, end);
      return success(cmd, { entries: page, hasMore: start > 0, ...(start > 0 ? { next_before: visible[start].id } : {}) });
    },
    get_protocol_info: (cmd) => success(cmd, { protocol_version: 1, build: "v4-e2e" }),
  });
  CLEANUPS.push(() => endpoint.close());

  const connectBody = async () => {
    const socket = await connectPlain(endpoint.path);
    const client = createClient(socket, { timeoutMs: 2_000 });
    return { client, socket, generation: Symbol("body-gen"), close: () => socket.destroy() };
  };

  function finish(clientMessageId, answerText) {
    const rec = byCid.get(clientMessageId);
    assert.ok(rec, `unknown clientMessageId: ${clientMessageId}`);
    visible.push({
      id: `ans-${clientMessageId}`,
      type: "message",
      message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: answerText }] },
    });
    state.isStreaming = false;
    seq += 1;
    peer?.send(feedEvent(seq, "completion", { turn_epoch: rec.turnEpoch }));
  }

  return { endpoint, promptCommands, connectBody, finish };
}

function makeDaveConnection(id, { members = [[OWNER, false], [BOT, true]], decryption, sessionReady = true, protocolVersion = 1, passthroughEnabled = false } = {}) {
  const conn = new EventEmitter();
  const daveState = {
    protocolVersion,
    session: {
      ready: sessionReady,
      getDecryptionStats: (userId) => (userId !== OWNER ? null : {
        ...decryption,
        attempts: decryption.attempts ?? (decryption.successes + decryption.failures),
      }),
      canPassthrough: () => passthroughEnabled,
    },
    pendingTransitions: new Map(),
    reinitializing: false,
    consecutiveFailures: 0,
    failureTolerance: 36,
    downgraded: false,
    lastTransitionId: 1,
  };
  conn.id = id;
  conn.joinConfig = { channelId: CHANNEL, selfId: BOT };
  conn.state = {
    status: "ready",
    networking: {
      state: {
        dave: daveState,
        connectionData: { encryptionMode: "aead_xchacha20_poly1305_rtpsize", connectedClients: new Set(members.map(([m]) => m)) },
      },
    },
  };
  const receiver = {
    subscriptions: new Map(),
    subscribe(userId) {
      const stream = new EventEmitter();
      stream.destroyed = false;
      stream.destroy = () => {
        stream.destroyed = true;
        receiver.subscriptions.delete(userId);
        stream.emit("close");
      };
      receiver.subscriptions.set(userId, stream);
      return stream;
    },
  };
  conn.receiver = receiver;
  conn.subscribe = () => ({ unsubscribe: () => {} });
  conn.destroyCalls = 0;
  conn.destroy = () => { conn.destroyCalls += 1; };
  return { conn, daveState };
}

function makeRealDuplexHarness(clock, { onRejoin = null, tailPaddingMs = 0, reconnect = undefined, daveOverrides = {} } = {}) {
  const decryption = { successes: 1, failures: 0, passthroughs: 0, ...(daveOverrides.decryption ?? {}) };
  const initial = makeDaveConnection("conn-1", { decryption, ...daveOverrides });
  const players = [];
  const opusChunks = [];
  const voice = {
    VoiceConnectionStatus: { Ready: "ready", Disconnected: "disconnected", Signalling: "signalling", Connecting: "connecting", Destroyed: "destroyed" },
    AudioPlayerStatus: { Idle: "idle", Playing: "playing", Paused: "paused" },
    StreamType: { Opus: "opus" },
    EndBehaviorType: { Manual: 0 },
    createAudioPlayer() {
      const player = new EventEmitter();
      player.state = { status: "idle" };
      player.playCalls = [];
      player.stopCalls = [];
      player.pauseCalls = [];
      player.unpauseCalls = [];
      player.play = (resource) => {
        player.playCalls.push(resource);
        const prev = player.state;
        player.state = { status: "playing", resource };
        resource.stream.on("data", (chunk) => opusChunks.push(Buffer.from(chunk)));
        resource.stream.on("end", () => {
          if (player.state.resource !== resource) return;
          const cur = player.state;
          player.state = { status: "idle" };
          player.emit("stateChange", cur, player.state);
        });
        player.emit("stateChange", prev, player.state);
      };
      player.pause = (interpolate) => {
        player.pauseCalls.push(interpolate);
        const prev = player.state;
        player.state = { ...player.state, status: "paused" };
        player.emit("stateChange", prev, player.state);
        return true;
      };
      player.unpause = () => {
        player.unpauseCalls.push(true);
        const prev = player.state;
        player.state = { ...player.state, status: "playing" };
        player.emit("stateChange", prev, player.state);
        return true;
      };
      player.stop = (force) => {
        player.stopCalls.push(force);
        const prev = player.state;
        player.state = { status: "idle" };
        player.emit("stateChange", prev, player.state);
        return true;
      };
      players.push(player);
      return player;
    },
    createAudioResource: (stream, options) => ({ stream, options }),
  };

  const membersMap = new Map([[OWNER, { id: OWNER, user: { id: OWNER, bot: false } }], [BOT, { id: BOT, user: { id: BOT, bot: true } }]]);
  const channel = { id: CHANNEL, guild: { id: GUILD }, members: membersMap };
  const client = new EventEmitter();
  client.user = { id: BOT, bot: true };
  client.channels = { cache: new Map([[CHANNEL, channel]]) };
  client.guilds = { cache: new Map([[GUILD, channel.guild]]) };

  const rejoinCalls = [];
  let closed = false;
  const session = {
    id: "discord-session-v4-e2e",
    guildId: GUILD,
    channelId: CHANNEL,
    ownerId: OWNER,
    channel,
    client,
    connection: initial.conn,
    async rejoinVoice(opts) {
      rejoinCalls.push(opts);
      const next = onRejoin ? await onRejoin({ decryption, membersMap, opts, count: rejoinCalls.length }) : makeDaveConnection(`conn-${rejoinCalls.length + 1}`, { decryption }).conn;
      session.connection = next;
      return { connection: next };
    },
    async close() { closed = true; },
  };

  const duplex = createDiscordDuplex({
    session,
    ownerId: OWNER,
    botId: BOT,
    voice,
    clock,
    tailPaddingMs,
    reconnect,
    watchdogIntervalMs: 1_000,
    daveReadyTimeoutMs: 2_000,
  });

  return {
    duplex, session, client, initialConn: initial.conn, decryption, players, opusChunks, rejoinCalls,
    get closed() { return closed; },
    emitOwnerLeave() {
      membersMap.delete(OWNER);
      client.emit("voiceStateUpdate", voiceState(OWNER, CHANNEL, false), voiceState(OWNER, null, false));
    },
    emitIntruderJoin(id = OTHER) {
      membersMap.set(id, { id, user: { id, bot: false } });
      client.emit("voiceStateUpdate", voiceState(id, null, false), voiceState(id, CHANNEL, false));
    },
  };
}

function makeFakeAppServer(id) {
  const bus = new EventEmitter();
  const calls = { start: 0, startThread: 0, startRealtime: [], confirmBackingGuard: 0, backingGuardState: 0, close: 0 };
  let closed = false;
  const app = {
    id,
    get closed() { return closed; },
    on: (...a) => bus.on(...a),
    off: (...a) => bus.off(...a),
    listenerCount: (name) => bus.listenerCount(name),
    async start() { calls.start += 1; return { version: "0.172.0", userAgent: "codex-cli/0.172.0" }; },
    async startThread() { calls.startThread += 1; return { threadId: `thread-${id}` }; },
    async startRealtime(params) {
      calls.startRealtime.push(params);
      const ok = await params.mediaReady(`answer-${id}`, () => {});
      if (!ok) throw Object.assign(new Error("mediaReady refused"), { code: "LIVE_START_FAILED" });
      return { threadId: `thread-${id}`, realtimeSessionId: `rt-${id}` };
    },
    async confirmBackingGuard() {
      calls.confirmBackingGuard += 1;
      return { threadId: `thread-${id}`, turnId: `turn-${id}-${calls.confirmBackingGuard}`, status: "interrupted", items: 0 };
    },
    backingGuardState() {
      calls.backingGuardState += 1;
      return { armed: true, unsafe: false, unsettled: false };
    },
    async close() { calls.close += 1; closed = true; },
  };
  return { app, calls, emit: (...a) => bus.emit(...a) };
}

function makeFakeRtc(id) {
  const bus = new EventEmitter();
  const calls = { sendEvent: [], sendAudio: [], flush: [], close: 0 };
  let closed = false;
  const rtc = {
    id,
    ready: Promise.resolve({ sidecar: "ready" }),
    get closed() { return closed; },
    on: (...a) => bus.on(...a),
    off: (...a) => bus.off(...a),
    listenerCount: (name) => bus.listenerCount(name),
    async createOffer() { return { type: "offer", sdp: `v=0\r\no=offer-${id}\r\n` }; },
    async setAnswer() { return { accepted: true }; },
    async waitForConnected() { return { state: "connected", channel: "open" }; },
    async flushOutbound(args) { calls.flush.push(args); return { flushed: true }; },
    sendAudio(pcm) { calls.sendAudio.push(Buffer.from(pcm)); return true; },
    async sendEvent(ev) { calls.sendEvent.push(ev); return { sent: true }; },
    async close() { calls.close += 1; closed = true; return { closed: true }; },
  };
  return { rtc, calls, emit: (...a) => bus.emit(...a) };
}

describe("voice v4 offline E2E regression suite (IS-1..IS-6)", () => {
  it("S1 reconnect+3-way-write: 2-job queue reconciles Job 1 via readOutcome, guards Job 2 on NEW appServer, re-gates DAVE, injects non-executable status context, flushes at 400ms", async () => {
    const clock = makeFakeClock(1_000);
    const body = await startBodyPipe();
    const rejoinRef = { conn: null };
    const dup = makeRealDuplexHarness(clock, {
      reconnect: { enabled: true, disconnectGraceMs: 200, maxRejoinAttempts: 3, backoffMs: [100, 200], davePollIntervalMs: 50 },
      onRejoin: async ({ decryption }) => {
        const next = makeDaveConnection("conn-2-rejoined", { decryption }).conn;
        rejoinRef.conn = next;
        return next;
      },
    });
    const apps = [];
    const rtcs = [];
    const notices = [];
    const flushEvents = [];

    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER, confirmChannelId: CONFIRM,
        agentInstructions: "초기 안내",
        reconnect: { enabled: true, maxAttempts: 3, backoffMs: [100, 200], postRecoveryFlushDelayMs: 400 },
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => { const a = makeFakeAppServer(apps.length + 1); apps.push(a); return a.app; },
        createRtcClient: () => { const r = makeFakeRtc(rtcs.length + 1); rtcs.push(r); return r.rtc; },
        connectBody: body.connectBody,
        resolveAgentInstructions: async () => "갱신된 본체 상태",
        speakNotice: async (notice) => notices.push(notice),
      },
    });
    call.on("recovery-flushed", (e) => flushEvents.push(e));
    CLEANUPS.push(() => call.stop());

    await call.start();
    await microFlush();
    assert.equal(call.state, "LIVE");

    // Enqueue 2 jobs through the REAL createLiveHandoff + fake body pipe.
    rtcs[0].emit("event", { kind: "input_transcript.added", text: "첫 번째 배포 상태 확인해 줘" });
    rtcs[0].emit("event", { kind: "delegation.created", delegationItemId: "del-1", target: "client", text: "첫 번째 배포 상태 확인해 줘" });
    await until(() => body.promptCommands.length === 1, "Job 1 admitted on fake body pipe");
    const job1Cid = body.promptCommands[0].clientMessageId;
    assert.equal(apps[0].calls.confirmBackingGuard, 1);

    rtcs[0].emit("event", { kind: "input_transcript.added", text: "두 번째 로그도 확인해 줘" });
    rtcs[0].emit("event", { kind: "delegation.created", delegationItemId: "del-2", target: "client", text: "두 번째 로그도 확인해 줘" });
    await microFlush();
    assert.equal(body.promptCommands.length, 1, "Job 2 must remain unsubmitted behind Job 1");

    // Simultaneous drop on Discord + RTC + appServer must coalesce into one single-flight reconnect.
    dup.initialConn.emit("stateChange", { status: "ready" }, { status: "disconnected" });
    rtcs[0].emit("closed");
    apps[0].emit("realtime-closed", { reason: "eof" });
    assert.equal(call.state, "RECONNECTING");
    assert.equal(call.snapshot().stats.reconnects, 1);
    assert.equal(dup.duplex.stats().reconnectStarts, 1);

    // Job 1 completes on body with a secret during RECONNECTING -> buffered with 0 deadlock.
    body.finish(job1Cid, `배포 완료 키 ${SECRET_1} 확인됨`);
    await until(() => call.snapshot().reconnect.pendingSpeech === 1, "Job 1 completion buffered during RECONNECTING");

    // Advance Discord grace (200ms) + rejoin backoff (100ms) + Live respawn backoff (100ms).
    await until(() => call.state === "LIVE" && apps.length === 2, "respawn returns to LIVE after DAVE re-gate", { clock, stepMs: 50 });

    assert.equal(dup.rejoinCalls.length, 1);
    assert.equal(dup.duplex.session.connection, rejoinRef.conn);
    assert.equal(dup.duplex.stats().reconnections, 1);
    // Stale-SSRC reset check: fresh stream accepts a packet with a new SSRC after rejoin.
    const postRejoinStream = rejoinRef.conn.receiver.subscriptions.get(OWNER);
    assert.ok(postRejoinStream, "owner receive stream must be re-subscribed after DAVE re-gate");
    dup.decryption.successes += 1;
    postRejoinStream.emit("data", { payload: makeOpusPacket(), sequence: 1, timestamp: 960, ssrc: 0x2222 });
    assert.equal(dup.duplex.fault, null);
    assert.equal(dup.duplex.stats().packets, 1);

    // Old transport closed and detached.
    assert.equal(apps[0].calls.close, 1);
    assert.equal(rtcs[0].calls.close, 1);
    assert.equal(apps[0].app.listenerCount("realtime-closed"), 0);
    assert.equal(rtcs[0].rtc.listenerCount("closed"), 0);

    // Non-executable status context lives ONLY in realtimeStartInstructions, secrets stripped, <=500 B.
    const startParams = apps[1].calls.startRealtime[0];
    assert.deepEqual(startParams.initialItems, KOREAN_INITIAL_ITEMS);
    assert.equal(startParams.initialItems.some((i) => i.text.includes("배포")), false);
    assert.ok(startParams.prompt.includes("갱신된 본체 상태"));
    assert.ok(startParams.realtimeStartInstructions.includes(RECOVERY_STATUS_HEADER));
    assert.equal(startParams.realtimeStartInstructions.includes(SECRET_1), false);
    assert.ok(Buffer.byteLength(call.snapshot().reconnect.lastStatusContext, "utf8") <= 500);

    // Job 1 never re-submitted; Job 2 passes NEW appServer BackingTurnGuard.
    await until(() => body.promptCommands.length === 2, "Job 2 admitted after NEW appServer guard", { clock, stepMs: 25 });
    assert.equal(body.promptCommands.filter((p) => p.clientMessageId === job1Cid).length, 1);
    assert.equal(apps[1].calls.confirmBackingGuard, 1);
    assert.ok(apps[1].calls.backingGuardState >= 1);

    // Job 2 finishes -> routed to read-only notice on 400ms flush.
    body.finish(body.promptCommands[1].clientMessageId, "로그 정상");
    await microFlush(24);
    await until(() => notices.some((n) => n.delegationItemId === "del-2" && n.readOnly === true), "Job 2 read-only notice flushed at 400ms", { clock, stepMs: 50 });
    assert.equal(flushEvents.length, 1);
    assert.equal(flushEvents[0].mode, "respawn");
    assert.equal(call.snapshot().stats.reconnectFlushes, 1);
    assert.equal(rtcs[1].calls.sendEvent.filter((e) => e.delegation_item_id === "del-1").length, 0);

    await call.stop();
    assert.equal(dup.client.listenerCount("voiceStateUpdate"), 0);
    assert.equal(clock.timers.size, 0);
  });

  it("S2 privacy+quota: passthrough:1, LIVE_UNSAFE, OWNER_ABSENT(after===null), ROOM_NOT_EXCLUSIVE cancel RECONNECTING at 0ms with 0 plaintext/fallback; post-rejoin LIVE_SIN_QUOTA falls back on new connection", async () => {
    const cases = [
      {
        name: "unencryptedPassthroughPackets:1",
        code: "DAVE_DECRYPT_BLOCKED",
        trigger: (ctx) => {
          ctx.dup.decryption.passthroughs = 1;
          ctx.dup.duplex.checkGates(false);
        },
      },
      {
        name: "LIVE_UNSAFE",
        code: "LIVE_UNSAFE",
        trigger: (ctx) => {
          ctx.app.emit("unsafe", Object.assign(new Error("tool executed"), { code: "LIVE_UNSAFE" }));
        },
      },
      {
        name: "OWNER_ABSENT",
        code: "PRIVACY_GATE_VIOLATION",
        trigger: (ctx) => {
          ctx.dup.emitOwnerLeave();
        },
      },
      {
        name: "ROOM_NOT_EXCLUSIVE",
        code: "PRIVACY_GATE_VIOLATION",
        trigger: (ctx) => {
          ctx.dup.emitIntruderJoin(OTHER);
        },
      },
    ];

    for (const row of cases) {
      const clock = makeFakeClock(2_000);
      const body = await startBodyPipe();
      const dup = makeRealDuplexHarness(clock, {
        reconnect: { enabled: true, disconnectGraceMs: 5_000, maxRejoinAttempts: 3, backoffMs: [500, 1000] },
      });
      const app = makeFakeAppServer(1);
      const rtc = makeFakeRtc(1);
      const call = createCodexDiscordCall({
        call: {
          bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
          reconnect: { enabled: true, maxAttempts: 3, backoffMs: [500, 1000] },
        },
        adapters: {
          clock,
          openDuplex: async () => dup.duplex,
          createAppServer: () => app.app,
          createRtcClient: () => rtc.rtc,
          connectBody: body.connectBody,
        },
      });
      CLEANUPS.push(() => call.stop());

      await call.start();
      await microFlush();
      dup.initialConn.emit("stateChange", { status: "ready" }, { status: "disconnected" });
      assert.equal(call.state, "RECONNECTING", row.name);
      assert.equal(dup.duplex.recovering, true, row.name);

      // 0ms synchronous cutoff during RECONNECTING.
      row.trigger({ dup, app, rtc, call });
      assert.equal(dup.duplex.writePcm48({ epoch: 1, gen: 1, pcm: toneFrame(440, 8000).pcm }), 0, `${row.name}: 0 plaintext written`);
      assert.equal(dup.duplex.stats().opusPackets, 0, `${row.name}: 0 opus packets emitted`);
      await until(() => call.state === "CLOSED", `${row.name} closes`);
      assert.equal(call.fallbackLatched, false, `${row.name}: 0 fallback`);
      assert.equal(call.snapshot().stopReason?.code, row.code, row.name);
      assert.equal(dup.rejoinCalls.length, 0, `${row.name}: rejoin cancelled before firing`);
      assert.equal(dup.client.listenerCount("voiceStateUpdate"), 0, `${row.name}: voiceStateUpdate detached`);
      assert.equal(clock.timers.size, 0, `${row.name}: 0 leaked timers`);
    }

    // Post-rejoin LIVE_SIN_QUOTA switches to LOCAL on the NEW session.connection.
    const clock = makeFakeClock(3_000);
    const body = await startBodyPipe();
    let newConn = null;
    const dup = makeRealDuplexHarness(clock, {
      reconnect: { enabled: true, disconnectGraceMs: 100, maxRejoinAttempts: 2, backoffMs: [100], davePollIntervalMs: 50 },
      onRejoin: async ({ decryption }) => {
        newConn = makeDaveConnection("conn-2-quota", { decryption }).conn;
        return newConn;
      },
    });
    const app = makeFakeAppServer(1);
    const rtc = makeFakeRtc(1);
    let localConnection = null;
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        reconnect: { enabled: true, postRecoveryFlushDelayMs: 400 },
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => app.app,
        createRtcClient: () => rtc.rtc,
        connectBody: body.connectBody,
        createStack: async () => ({ guard: { ensureCanLoad: async () => ({ allowed: true }) }, close: async () => {} }),
        buildLocalDeps: async ({ duplex }) => { localConnection = duplex.session.connection; return {}; },
        runLocalPipeline: async () => ({ status: "OK", playback: { playbackDurationMs: 200 } }),
      },
    });
    CLEANUPS.push(() => call.stop());

    await call.start();
    await microFlush();
    dup.initialConn.emit("stateChange", { status: "ready" }, { status: "disconnected" });
    await until(() => call.state === "LIVE" && dup.duplex.stats().reconnections === 1, "rejoined to LIVE", { clock, stepMs: 50 });
    assert.equal(dup.duplex.session.connection, newConn);

    app.emit("realtime-error", { error: Object.assign(new Error("quota"), { code: "LIVE_SIN_QUOTA" }) });
    await until(() => call.state === "LOCAL", "post-rejoin quota enters LOCAL");
    assert.equal(call.fallbackLatched, true);
    assert.equal(localConnection, newConn);
    assert.equal(app.calls.close, 1);
    assert.equal(rtc.calls.close, 1);
    assert.equal(dup.duplex.detached, true);
    await call.stop();
    assert.equal(clock.timers.size, 0);
  });

  it("S3 adaptive-echo+pause+tail: outbound rejects echo, 300ms cough pauses/resumes same gen, turn.done emits 13x20ms=260ms silent Opus tail, close-talk cuts with 0 tail", async () => {
    const clock = makeFakeClock(5_000);
    const body = await startBodyPipe();
    const dup = makeRealDuplexHarness(clock, { tailPaddingMs: 250 });
    const app = makeFakeAppServer(1);
    const rtc = makeFakeRtc(1);
    const pauseEvents = [];
    const resumeEvents = [];
    const bargeIns = [];
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        noiseGuard: {
          enabled: true, adaptiveEcho: true, bargeInRms: 0.06, outboundActiveFloor: 0.02,
          echoScale: 0.65, maxBargeInRms: 0.32, pauseFirst: true, pauseTriggerMs: 160,
          resumeSilenceMs: 180, quietRearmMs: 350, echoTailGraceMs: 250,
        },
        tailPaddingMs: 250,
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => app.app,
        createRtcClient: () => rtc.rtc,
        connectBody: body.connectBody,
      },
    });
    call.on("barge-in-paused", (e) => pauseEvents.push(e));
    call.on("barge-in-resumed", (e) => resumeEvents.push(e));
    call.on("barge-in", (e) => bargeIns.push(e));
    CLEANUPS.push(() => call.stop());

    await call.start();
    await microFlush();

    // Turn 1: outbound frame (amp 10000 -> RMS ~0.216) lifts threshold to ~0.200 (>0.06 base).
    rtc.emit("event", { kind: "turn.created" });
    rtc.emit("frame", toneFrame(500, 10_000));
    const player = dup.players[0];
    assert.equal(call.snapshot().playback.active, true);

    // Echo frames (amp 6000 -> RMS ~0.129 > 0.06 base, < 0.200 lifted) are rejected.
    dup.duplex.emit("frames", Array.from({ length: 15 }, () => toneFrame(700, 6_000)));
    assert.equal(pauseEvents.length, 0);
    assert.equal(bargeIns.length, 0);
    assert.equal(player.pauseCalls.length, 0);

    // 300ms cough (15 x 20ms at amp 18000 -> RMS ~0.388 > 0.200) pauses gen 1 without permanent cut.
    dup.duplex.emit("frames", Array.from({ length: 15 }, () => toneFrame(700, 18_000)));
    assert.equal(pauseEvents.length, 1);
    assert.equal(player.pauseCalls.length, 1);
    assert.equal(bargeIns.length, 0);

    // 180ms silence (9 x 20ms) resumes the same gen 1; advancing past 400ms timer fires no stale cut.
    clock.advance(15 * FRAME_MS);
    dup.duplex.emit("frames", Array.from({ length: 9 }, () => silenceFrame()));
    assert.equal(resumeEvents.length, 1);
    assert.equal(resumeEvents[0].reason, "silence");
    assert.equal(player.unpauseCalls.length, 1);
    assert.equal(player.stopCalls.length, 0);
    clock.advance(500);
    assert.equal(bargeIns.length, 0);

    // Clean turn.done appends exactly 13 x 20ms = 260ms silent Opus tail packets.
    const opusBeforeTurnDone = dup.opusChunks.length;
    rtc.emit("event", { kind: "turn.done" });
    await microFlush();
    assert.equal(dup.duplex.stats().tailOpusPackets, 13);
    assert.equal(dup.opusChunks.length - opusBeforeTurnDone, 13);
    const tailDecoder = new OpusEncoder(PCM.sampleRate, PCM.channels);
    const tailRms = dup.opusChunks.slice(-13).map((tailPkt) => {
      const decoded = Buffer.from(tailDecoder.decode(tailPkt));
      assert.equal(decoded.byteLength, FRAME_BYTES);
      return rms({ pcm: decoded });
    });
    assert.ok(tailRms[0] < 0.05, `expected bounded Opus ring-down on first tail packet, got ${tailRms[0]}`);
    assert.ok(tailRms.slice(1).every((value) => value < 0.005), `expected trailing tail packets near silence: ${JSON.stringify(tailRms)}`);
    assert.ok(tailRms.at(-1) < 0.001, `expected final tail packet silence, got ${tailRms.at(-1)}`);

    // Wait for Turn 1 stream to drain to idle and echoTailGraceMs (250ms) to expire, then start Turn 2.
    await until(() => player.state.status === "idle", "Turn 1 stream drains to idle");
    clock.advance(400);
    rtc.emit("event", { kind: "turn.created" });
    rtc.emit("frame", toneFrame(500, 10_000));
    const stopsBeforeCut = player.stopCalls.length;
    dup.duplex.emit("frames", Array.from({ length: 8 }, () => toneFrame(700, 18_000)));
    assert.equal(pauseEvents.length, 2);
    rtc.emit("event", { kind: "input_transcript.added", text: "잠깐 멈추고 다시 봐줘" });
    await until(() => bargeIns.length === 1, "close-talk commits permanent cut");
    assert.equal(player.stopCalls.length - stopsBeforeCut, 1);
    assert.equal(rtc.calls.flush.length, 1);
    assert.equal(dup.duplex.stats().tailOpusPackets, 13, "close-talk cut must add 0 tail packets");

    await call.stop();
    assert.equal(clock.timers.size, 0);
  });

  it("S4 neural-vad+0.172.0: Silero blocks road noise, crash degrades to neuralSpeaking:undefined HPF-only, and 0.172.0 wire carries 0 extra V3 keys", async () => {
    const root = tempDir("codex-live-v4-e2e-s4-");
    const codexHome = join(root, "codex-home");
    mkdirSync(codexHome);
    const logPath = join(root, "fake-codex.jsonl");
    const appEnv = {
      ...process.env,
      TALK_CODEX_BINARY: FAKE_CODEX,
      CODEX_HOME: codexHome,
      FAKE_CODEX_LOG: logPath,
      FAKE_CODEX_USER_AGENT: "codex-cli/0.172.0",
      FAKE_CODEX_BACKING_MODE: "interrupt",
    };

    const clock = makeFakeClock(6_000);
    const body = await startBodyPipe();
    const dup = makeRealDuplexHarness(clock);
    const rtc = makeFakeRtc(1);
    const appRef = { instance: null };
    let prob = 0.08;
    let shouldCrash = false;
    let scorerCloses = 0;
    const vadModes = [];
    const bargeIns = [];
    const caps0172 = analyzeRealtimeSchema({
      definitions: {
        RealtimeConversationVersion: { enum: ["v3"], type: "string" },
        ThreadRealtimeStartTransport: { oneOf: [{ properties: { type: { enum: ["webrtc"] }, sdp: { type: "string" } }, required: ["type", "sdp"] }] },
      },
      properties: {
        threadId: { type: "string" }, outputModality: { type: "string" },
        transport: { type: "object" }, clientManagedHandoffs: { type: "boolean" }, delegationAckFiller: { type: "boolean" },
      },
      required: ["threadId", "outputModality"],
    });

    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        noiseGuard: { enabled: true, bargeInRms: 0.06, sustainedMs: 120 },
        neuralVad: { enabled: true, softGateEnabled: true, softGateGain: 0.125, softGateHangoverMs: 60 },
        schemaCapabilities: caps0172,
        audioPreferences: { turnDetection: { type: "semantic_vad" }, noiseReduction: { type: "far_field" }, speed: 1.2 },
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => {
          const server = new CodexAppServer({ env: appEnv, timeouts: APP_TIMEOUTS });
          appRef.instance = server;
          return server;
        },
        createRtcClient: () => rtc.rtc,
        connectBody: body.connectBody,
        createVadScorer: async () => ({
          ready: true,
          score: () => {
            if (shouldCrash) throw new Error("onnx crash");
            return prob;
          },
          reset: () => true,
          close: async () => { scorerCloses += 1; },
        }),
      },
    });
    call.on("vad-mode", (e) => vadModes.push(e));
    call.on("barge-in", (e) => bargeIns.push(e));
    CLEANUPS.push(() => call.stop());

    await call.start();
    await microFlush();
    assert.equal(call.state, "LIVE");
    assert.equal(vadModes.at(-1)?.mode, "neural_vad");

    // Verify 0.172.0 wire payload sent over stdio to fake-codex-app-server.mjs has 0 extra V3 keys.
    const startLog = readJsonl(logPath).find((row) => row.type === "realtime-start-params");
    assert.ok(startLog, "fake-codex-app-server must record thread/realtime/start params");
    assert.equal(startLog.params.outputModality, "audio");
    assert.equal(startLog.params.clientManagedHandoffs, true);
    assert.equal(startLog.params.delegationAckFiller, false);
    const wireText = JSON.stringify(startLog.params);
    for (const forbidden of FORBIDDEN_V3_KEYS) {
      assert.equal(Object.hasOwn(startLog.params, forbidden), false, `unexpected V3 key ${forbidden}`);
      assert.equal(wireText.includes(forbidden), false, `unexpected V3 token ${forbidden} on wire`);
    }

    // Loud broadband road noise with Silero prob 0.08 -> blocked + soft-gated.
    rtc.emit("event", { kind: "turn.created" });
    rtc.emit("frame", toneFrame(500, 4_000));
    const roadFrame = broadbandRoadNoiseFrame(1337, 22_000);
    const roadRms = rms(roadFrame);
    for (let i = 0; i < 10; i += 1) {
      clock.advance(FRAME_MS);
      dup.duplex.emit("frames", [roadFrame]);
    }
    assert.equal(bargeIns.length, 0);
    assert.ok(rms({ pcm: rtc.calls.sendAudio.at(-1) }) < roadRms * 0.3, "soft-gate must attenuate road noise");

    // Scorer crashes -> degrades fail-open to hpf_only (neuralSpeaking: undefined), so HPF triggers barge-in.
    shouldCrash = true;
    const speechFrame = toneFrame(700, 20_000);
    for (let i = 0; i < 12 && bargeIns.length === 0; i += 1) {
      clock.advance(FRAME_MS);
      dup.duplex.emit("frames", [speechFrame]);
    }
    await until(() => bargeIns.length === 1, "HPF-only barge-in fires after scorer crash");
    assert.equal(vadModes.at(-1)?.mode, "hpf_only");
    assert.equal(vadModes.at(-1)?.code, "VAD_FALLBACK_HPF");
    assert.equal(call.snapshot().vad.mode, "hpf_only");

    await call.stop();
    assert.equal(scorerCloses, 1);
    assert.equal(appRef.instance?.closed, true);
    assert.equal(clock.timers.size, 0);
  });

  it("S5 filter+typing-mute: 3 lane updates coalesce <=500 B, 🔊+secret strips secret, scoped typing holds/unmutes on 160ms speech and 90s TTL", async () => {
    const clock = makeFakeClock(10_000);
    const body = await startBodyPipe();
    const dup = makeRealDuplexHarness(clock);
    const app = makeFakeAppServer(1);
    const rtc = makeFakeRtc(1);
    const notices = [];
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER, confirmChannelId: CONFIRM,
        noiseGuard: { enabled: true, bargeInRms: 0.06, idleOnsetMs: 160 },
        voiceFilter: { enabled: true, coalesceWindowMs: 2_500, coalesceMaxDelayMs: 5_000, maxBytes: 500 },
        typingMute: { enabled: true, quietWindowMs: 90_000, holdTtlMs: 30_000, maxHeld: 8, guildScope: false },
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => app.app,
        createRtcClient: () => rtc.rtc,
        connectBody: body.connectBody,
        speakNotice: async (n) => notices.push(n),
      },
    });
    CLEANUPS.push(() => call.stop());

    await call.start();
    await microFlush();

    // 3 verbose lane updates coalesce into 1 notice <=500 bytes with tool/trace noise stripped.
    call.reportLaneProgress({ id: "l-1", kind: "progress", text: "🔧 tool_call readFile\n빌드 레인 시작됨" });
    call.reportLaneProgress({ id: "l-2", kind: "progress", text: "[debug] trace line\n테스트 레인 통과" });
    call.reportLaneProgress({ id: "l-3", kind: "progress", text: "diff --git a/x b/x\n패키지 레인 준비됨" });
    clock.advance(2_500);
    await microFlush();
    assert.equal(notices.length, 1);
    assert.ok(Buffer.byteLength(notices[0].text, "utf8") <= 500);
    assert.equal(notices[0].text.includes("tool_call"), false);
    assert.equal(notices[0].text.includes("diff --git"), false);
    assert.ok(notices[0].text.includes("빌드 레인 시작됨"));
    assert.ok(notices[0].text.includes("테스트 레인 통과"));
    assert.ok(notices[0].text.includes("패키지 레인 준비됨"));

    // Out-of-scope typing events must be ignored.
    dup.client.emit("typingStart", { user: { id: OTHER }, guild: { id: GUILD }, channel: { id: CONFIRM } });
    dup.client.emit("typingStart", { user: { id: OWNER }, guild: { id: "wrong-guild" }, channel: { id: CONFIRM } });
    dup.client.emit("typingStart", { user: { id: OWNER }, guild: { id: GUILD }, channel: { id: CHANNEL } });
    dup.client.emit("messageCreate", { author: { id: OWNER, bot: true }, guild: { id: GUILD }, channel: { id: CONFIRM } });
    assert.equal(call.snapshot().typingMute.typingActive, false);

    // Scoped owner typing activates 90s mute.
    dup.client.emit("typingStart", { user: { id: OWNER }, guild: { id: GUILD }, channel: { id: CONFIRM } });
    assert.equal(call.snapshot().typingMute.typingActive, true);
    assert.equal(call.snapshot().typingMute.mutedUntil, clock.now() + 90_000);

    // 🔊 + secret bypasses typing mute, retains non-secret remainder, strips secret & REDACTED.
    call.reportLaneProgress({ id: "sec-1", kind: "progress", text: `🔊 배포 승인 필요 ${SECRET_1}` });
    await microFlush();
    assert.equal(notices.length, 2);
    assert.ok(notices[1].text.includes("배포 승인 필요"));
    assert.equal(notices[1].text.includes(SECRET_1), false);
    assert.equal(notices[1].text.includes("REDACTED"), false);

    // Secret-only 🔊 drops bypass and returns canned SECRET_NOTICE (dropped while muted, 0 secret leaked).
    const secretOnly = call.reportLaneProgress({ id: "sec-2", kind: "progress", text: `🔊 ${SECRET_2}` });
    assert.equal(secretOnly.payload?.bypassTypingMute, false);
    assert.equal(secretOnly.payload?.text, SECRET_NOTICE);
    clock.advance(2_500);
    await microFlush();
    assert.equal(notices.length, 2);
    assert.equal(notices.some((n) => n.text.includes(SECRET_2)), false);

    // Real handoff completion while muted is held, ignores 20ms click, flushes single 끝났어. on 160ms speech.
    rtc.emit("event", { kind: "delegation.created", delegationItemId: "del-hold", target: "client", text: "빌드 돌려줘" });
    await until(() => body.promptCommands.length === 1, "handoff job admitted on pipe");
    body.finish(body.promptCommands[0].clientMessageId, "끝났어. 빌드 통과");
    await until(() => call.snapshot().typingMute.heldCount === 1, "handoff completion held while typing-muted");
    assert.equal(rtc.calls.sendEvent.filter((e) => e.type === "delegation.context.append").length, 0);

    clock.advance(FRAME_MS);
    dup.duplex.emit("frames", [toneFrame(700, 18_000)]);
    assert.equal(call.snapshot().typingMute.typingActive, true, "20ms click must not unmute");

    for (let i = 0; i < 8; i += 1) {
      clock.advance(FRAME_MS);
      dup.duplex.emit("frames", [toneFrame(700, 18_000)]);
    }
    await microFlush(24);
    assert.equal(call.snapshot().typingMute.typingActive, false, "160ms speech must unmute");
    assert.equal(call.snapshot().typingMute.heldCount, 0);
    const flushed = rtc.calls.sendEvent.filter((e) => e.type === "delegation.context.append");
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0].content[0].text, "끝났어. 빌드 통과");

    // Re-mute and verify exact 90s TTL expiration.
    dup.client.emit("typingStart", { user: { id: OWNER }, guild: { id: GUILD }, channel: { id: CONFIRM } });
    const muteAt = clock.now();
    assert.equal(call.snapshot().typingMute.mutedUntil, muteAt + 90_000);
    clock.advance(89_999);
    assert.equal(call.snapshot().typingMute.typingActive, true);
    clock.advance(1);
    assert.equal(call.snapshot().typingMute.typingActive, false);
    // Routine progress after TTL expiration delivers instead of being dropped.
    call.reportLaneProgress({ id: "after-ttl", kind: "progress", text: "TTL 이후 안내" });
    clock.advance(2_500);
    await microFlush();
    assert.ok(notices.some((n) => n.text.includes("TTL 이후 안내")));

    await call.stop();
    assert.equal(dup.client.listenerCount("typingStart"), 0);
    assert.equal(dup.client.listenerCount("messageCreate"), 0);
    assert.equal(dup.client.listenerCount("voiceStateUpdate"), 0);
    assert.equal(clock.timers.size, 0);
  });
});
