// allow: SIZE_OK - one offline end-to-end assembly for five cross-layer contracts (backing-thread
// hold, handoff deadlines, Discord/DAVE media, sticky quota fallback, secret masking); they share
// one fake-process/body/Discord/RTC harness, and splitting them would duplicate that assembly.
//
// Plan Todo 7 offline E2E suite. Real adapters run against local fakes only:
//   * the committed fake `codex app-server` child process (test/support)
//   * the real aiortc sidecar over loopback WebRTC (no network)
//   * a fake Discord DAVE session driving the real @discordjs/opus codec
//   * the committed contract-fake body endpoint over a local pipe
//   * a fake GPU guard/model stack that records every load attempt
// No OpenAI, Discord gateway, real body, GPU, or microphone is touched. Fake-clock delays are
// advanced explicitly; real timers are bounded circuit breakers around observable transitions.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AudioPacket } from "@discordjs/voice";
import { createClient } from "../src/adapters/body-endpoint/client.mjs";
import { CodexAppServer } from "../src/adapters/codex-live/app-server.mjs";
import { createDiscordDuplex } from "../src/adapters/codex-live/discord-duplex.mjs";
import { spawnRtcPeer } from "../src/adapters/codex-live/rtc-client.mjs";
import { createLiveHandoff } from "../bridge/live-handoff.mjs";
import { createCodexDiscordCall } from "../src/front/codex-discord-call.mjs";
import { FRAME_BYTES, PCM } from "../src/core/pcm.mjs";
import { runPreflight } from "../src/adapters/codex-live/preflight.mjs";
import { main as cliMain } from "../src/cli/codex-discord.mjs";
import { connectPlain, feedEvent, startFakeEndpoint, success } from "./support/fake-endpoint.mjs";

const { OpusEncoder } = createRequire(import.meta.url)("@discordjs/opus");

const VOICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CODEX = join(VOICE_ROOT, "test", "support", "fake-codex-app-server.mjs");
const PYTHON = process.env.TALK_WEBRTC_PYTHON ?? (process.platform === "win32"
  ? join(VOICE_ROOT, ".venv-webrtc", "Scripts", "python.exe")
  : join(VOICE_ROOT, ".venv-webrtc", "bin", "python"));
const OWNER = "682201334220324894";
const BOT = "1471360434035621932";
const OTHER = "999999999999999999";
const GUILD = "1471365369813008481";
const CHANNEL = "1471365370723176550";
const CONFIRM = "1471365370723176550";
const BODY_SESSION = "body-session-1";
const SENTINEL_AUTH = "SENTINEL-AUTH-TOKEN-7f3a91";
const SENTINEL_REFRESH = "SENTINEL-REFRESH-TOKEN-2b8c44";
const SENTINEL_API = "SENTINEL-OPENAI-API-KEY-5d0e77";
const SENTINEL_ENV_API = "SENTINEL-ENV-API-KEY-91ac33";
const SENTINEL_DISCORD = "SENTINEL-DISCORD-TOKEN-4e6f12";
const SENTINEL_STDERR = "SENTINEL-STDERR-SECRET-8a1d05";
const SENTINELS = [SENTINEL_AUTH, SENTINEL_REFRESH, SENTINEL_API, SENTINEL_ENV_API, SENTINEL_DISCORD, SENTINEL_STDERR];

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
  return readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line));
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

const tick = () => new Promise((done) => setImmediate(done));

/** Bounded circuit breaker; the condition itself is event-driven, never a sleep. */
async function until(predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not reached: ${label}`);
    await tick();
  }
}

function guarded(promise, ms, label) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`timed out waiting for ${label}`)), ms);
    timer.unref?.();
    promise.then(
      (value) => { clearTimeout(timer); resolvePromise(value); },
      (error) => { clearTimeout(timer); rejectPromise(error); },
    );
  });
}

function onceEvent(emitter, event, predicate = () => true) {
  return new Promise((resolveEvent) => {
    const handler = (value) => {
      if (!predicate(value)) return;
      emitter.off(event, handler);
      resolveEvent(value);
    };
    emitter.on(event, handler);
  });
}

function fakeClock() {
  let now = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const key = Symbol("timer");
      timers.set(key, { fn, at: now + ms });
      return key;
    },
    clearTimeout(key) { timers.delete(key); },
    pending: () => timers.size,
    advance(ms) {
      now += ms;
      for (const [key, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at <= now) {
          timers.delete(key);
          timer.fn();
        }
      }
    },
  };
}

function assertNoSecrets(text, surface) {
  for (const sentinel of SENTINELS) {
    assert.equal(text.includes(sentinel), false, `${surface} leaked ${sentinel}`);
  }
}

// -------------------------------------------------------------------------------------------------
// Fake body endpoint (contract fake over a local pipe).
// -------------------------------------------------------------------------------------------------
function contentText(answer) {
  return { id: `answer-${answer.length}`, type: "message", message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: answer }] } };
}

function deliveryFor(clientMessageId, message, answer) {
  return [
    { id: `admission-${clientMessageId}`, type: "custom", customType: "rpc_client_message_admission", data: { clientMessageId } },
    { id: `user-${clientMessageId}`, type: "message", message: { role: "user", content: [{ type: "text", text: message }], clientMessageId } },
    contentText(answer),
  ];
}

function bodyHistory({ padBefore = 0, padAfter = 0 } = {}) {
  const assistant = (id, text) => ({ id, type: "message", message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text }] } });
  return {
    prefix: Array.from({ length: padBefore }, (_, index) => assistant(`before-${index}`, `이전 ${index}`)),
    suffix: [
      { id: "later-user", type: "message", message: { role: "user", content: [{ type: "text", text: "이후 작업" }], clientMessageId: "voice-other" } },
      ...Array.from({ length: padAfter }, (_, index) => assistant(`after-${index}`, `이후 ${index}`)),
    ],
  };
}

async function startBody(options = {}) {
  const state = { isStreaming: false, turn_epoch: 5, compacting: false, editor_has_draft: false, paused: false };
  const pages = bodyHistory({ padBefore: options.padBefore ?? 0, padAfter: options.padAfter ?? 0 });
  const received = [];
  const answer = options.answer ?? "작업이 끝났어.";
  const completions = options.completions ?? [{ atMs: 1_000, publish: true }];
  const clock = options.clock ?? fakeClock();
  const connections = [];
  let delivery = [];
  let visible = [...pages.prefix, ...pages.suffix];
  let peer = null;
  let seq = 0;
  let promptCount = 0;

  const publish = () => { visible = [...pages.prefix, ...delivery, ...pages.suffix]; };
  const endpoint = await startFakeEndpoint({
    get_state: (command) => success(command, state),
    subscribe: (command, socketPeer) => {
      peer = socketPeer;
      return success(command, { cursor: 0 });
    },
    prompt: (command) => {
      received.push(command);
      promptCount += 1;
      delivery = deliveryFor(command.clientMessageId, command.message, answer);
      if (options.publishAt === "prompt") publish();
      if (options.holdFirstPrompt === true && promptCount === 1) return null;
      state.isStreaming = true;
      state.turn_epoch += 1;
      for (const plan of completions) {
        clock.setTimeout(() => {
          if (plan.publish !== false) publish();
          seq += 1;
          peer?.send(feedEvent(seq, "completion", { turn_epoch: state.turn_epoch }));
        }, plan.atMs);
      }
      return success(command, { disposition: "started" });
    },
    interrupt: (command) => {
      received.push(command);
      return success(command, { interrupted: true, turnId: command.turnId });
    },
    get_entries: (command) => {
      const end = command.before === undefined ? visible.length : Math.max(0, visible.findIndex((entry) => entry.id === command.before));
      const start = Math.max(0, end - command.tail);
      const page = visible.slice(start, end);
      const nextBefore = start > 0 ? visible[start].id : undefined;
      return success(command, { entries: page, hasMore: start > 0, ...(nextBefore === undefined ? {} : { next_before: nextBefore }) });
    },
  });
  CLEANUPS.push(() => endpoint.close());

  async function connectBody() {
    const socket = await connectPlain(endpoint.path);
    const client = createClient(socket, { timeoutMs: options.requestTimeoutMs ?? 2_000 });
    connections.push(client);
    return { client, socket, generation: Symbol("body-generation"), close: () => socket.destroy() };
  }

  return {
    endpoint, state, received, connectBody, clock,
    prompts: () => received.filter((command) => command.type === "prompt"),
    pages: () => endpoint.received.filter((command) => command.type === "get_entries").length,
    connections,
  };
}

// -------------------------------------------------------------------------------------------------
// Fake call adapters (Discord, RTC, app-server, handoff, local stack).
// -------------------------------------------------------------------------------------------------
function fakeDuplex(order = []) {
  const bus = new EventEmitter();
  const calls = { open: null, stop: [], detach: 0, close: 0 };
  const duplex = {
    session: { id: "discord-session-e2e" },
    get fault() { return null; },
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    writePcm48() { return 1; },
    stopPlayback(gen) { calls.stop.push(gen); order.push("duplex.stopPlayback"); return true; },
    detachMedia() { calls.detach += 1; order.push("duplex.detachMedia"); return true; },
    async close() { calls.close += 1; order.push("duplex.close"); },
  };
  return { duplex, calls, emit: (...args) => bus.emit(...args) };
}

function fakeRtc(order = []) {
  const bus = new EventEmitter();
  const calls = { createOffer: 0, setAnswer: [], waitForConnected: 0, flush: [], close: 0, sendEvent: [], sendAudio: [] };
  let closed = false;
  let generation = 1;
  const rtc = {
    ready: Promise.resolve({ sidecar: "ready" }),
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    emit: (...args) => bus.emit(...args),
    get generation() { return generation; },
    get closed() { return closed; },
    async createOffer() { calls.createOffer += 1; return { type: "offer", sdp: "offer-sdp" }; },
    async setAnswer(answer) { calls.setAnswer.push(answer); return { accepted: true }; },
    async waitForConnected() { calls.waitForConnected += 1; return { state: "connected", channel: "open" }; },
    async flushOutbound({ gen } = {}) { calls.flush.push(gen); generation = Math.max(generation, gen ?? generation + 1); return { gen: generation }; },
    async sendEvent(event) { calls.sendEvent.push(event); return { ok: true }; },
    sendAudio(pcm) { calls.sendAudio.push(Buffer.from(pcm)); },
    async close() { calls.close += 1; order.push("rtc.close"); closed = true; return { closed: true, code: "RTC_PEER_CLOSED" }; },
  };
  return { rtc, calls, emit: (...args) => bus.emit(...args) };
}

function fakeAppServer(order = []) {
  const bus = new EventEmitter();
  const calls = { start: 0, startThread: 0, startRealtime: 0, close: 0, confirmBackingGuard: 0, backingGuardState: 0, params: null };
  let guardSequence = 0;
  const app = {
    closed: false,
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    emit: (...args) => bus.emit(...args),
    async start() { calls.start += 1; return { userAgent: "codex-cli/0.160.0" }; },
    async startThread() { calls.startThread += 1; return { threadId: "thread-1" }; },
    async startRealtime(options) {
      calls.startRealtime += 1;
      calls.params = options;
      await options.mediaReady("answer-sdp");
      return { answerSdp: "answer-sdp", threadId: "thread-1", realtimeSessionId: "rt-1" };
    },
    async confirmBackingGuard() {
      // Minimal settlement stub for the call-level E2E; every delegation gets a fresh turn id.
      calls.confirmBackingGuard += 1;
      guardSequence += 1;
      return { threadId: "thread-1", turnId: `turn-e2e-${guardSequence}`, status: "interrupted", items: 0 };
    },
    backingGuardState() {
      // The fake broker reports the same post-settlement view the strict guard returns.
      calls.backingGuardState += 1;
      return { armed: true, unsafe: false, unsettled: false };
    },
    async close() { calls.close += 1; order.push("appServer.close"); app.closed = true; bus.emit("closed"); },
  };
  return { app, calls, emit: (...args) => bus.emit(...args) };
}

function fakeHandoff(order = []) {
  const calls = { options: null, created: [], close: 0 };
  const factory = (options) => {
    calls.options = options;
    return {
      delegationCreated(created, context) {
        calls.created.push({ created, context });
        return Promise.resolve({ disposition: "delivered", clientMessageId: "voice-msg-1" });
      },
      noteOwnerUtterance() {},
      noteBargeIn() { return { disposition: "barge_in_no_cancel", cancelled: false }; },
      async steer() { return { disposition: "steer_refused" }; },
      async cancel() { return { disposition: "cancel_refused" }; },
      close() { calls.close += 1; order.push("handoff.close"); },
    };
  };
  return { factory, calls };
}

function fakeStack({ verdict, order = [] } = {}) {
  const calls = { ensure: 0, touchStt: 0, touchTts: 0, transcribe: 0, synthesize: 0, close: 0 };
  const stack = {
    guard: {
      async ensureCanLoad() { calls.ensure += 1; return verdict ?? { allowed: true }; },
      markActivity() {},
      getState() { return { loaded: false }; },
    },
    stt: {
      async transcribeWav() { calls.transcribe += 1; return { text: "테스트 발화" }; },
      async close() {},
    },
    tts: {
      async synthesize() { calls.synthesize += 1; return { wavPath: "reply.wav" }; },
      async close() {},
      getEngineInfo() { return { engine: "cosyvoice3", usesGpu: true }; },
    },
    touchStt() { calls.touchStt += 1; },
    touchTts() { calls.touchTts += 1; },
    async close() { calls.close += 1; order.push("stack.close"); },
  };
  return { stack, calls };
}

function makeVoiceDir(config = null) {
  const dir = tempDir("codex-live-e2e-voice-");
  mkdirSync(join(dir, "models"), { recursive: true });
  if (config !== null) writeFileSync(join(dir, "models", "tts-default-engine.json"), `${JSON.stringify(config)}\n`);
  return dir;
}

function newCall(overrides = {}) {
  const order = overrides.order ?? [];
  const duplex = overrides.duplex ?? fakeDuplex(order).duplex;
  const rtcHarness = fakeRtc(order);
  const rtc = overrides.rtc ?? rtcHarness.rtc;
  const appServer = overrides.appServer ?? fakeAppServer(order).app;
  const handoff = overrides.handoff ?? fakeHandoff(order);
  const adapters = {
    openDuplex: async (target) => { adapters.openTarget = target; return duplex; },
    createAppServer: () => appServer,
    createRtcClient: () => rtc,
    connectBody: overrides.connectBody ?? (async () => ({ client: {}, socket: {}, generation: Symbol("body") })),
    ...(overrides.clock ? { clock: overrides.clock } : {}),
    ...(overrides.useRealHandoff ? {} : { handoffFactory: handoff.factory }),
    ...(overrides.createStack ? { createStack: overrides.createStack } : {}),
    ...(overrides.runLocalPipeline ? { runLocalPipeline: overrides.runLocalPipeline } : {}),
    ...(overrides.buildLocalDeps ? { buildLocalDeps: overrides.buildLocalDeps } : {}),
    ...(overrides.playTestTone ? { playTestTone: overrides.playTestTone } : {}),
    ...(overrides.postNotice ? { postNotice: overrides.postNotice } : {}),
    ...(overrides.localIo ? { localIo: overrides.localIo } : {}),
    ...(overrides.adapters ?? {}),
  };
  const call = createCodexDiscordCall({
    call: {
      bodySession: BODY_SESSION,
      guildId: GUILD,
      channelId: CHANNEL,
      ownerId: OWNER,
      confirmChannelId: CONFIRM,
      voice: "marin",
      ...(overrides.call ?? {}),
    },
    adapters,
    fallback: { voiceDir: overrides.voiceDir ?? makeVoiceDir(), env: {}, ...(overrides.fallback ?? {}) },
    timeouts: { closeMs: 2_000, stateMs: 6_000, readyMs: 4_000, ...(overrides.timeouts ?? {}) },
  });
  CLEANUPS.push(() => call.stop().catch(() => {})); // no-excuse-ok: catch - teardown boundary
  return { call, duplex, rtc, rtcCalls: rtcHarness.calls, appServer, handoff, order, adapters };
}

// -------------------------------------------------------------------------------------------------
// Fake Discord DAVE session + player (real @discordjs/opus codec, real duplex adapter).
// -------------------------------------------------------------------------------------------------
function makeVoiceModule() {
  return {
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
      return player;
    },
    createAudioResource(stream, options) { return { stream, options }; },
  };
}

function voiceState(id, channelId, bot = false) {
  return { id, channelId, guild: { id: GUILD }, member: { id, user: { id, bot } } };
}

function makeDiscordSession({ members = [[OWNER, false], [BOT, true]], stats = {} } = {}) {
  const voice = makeVoiceModule();
  const decryption = { successes: 0, failures: 0, passthroughs: 0, ...stats };
  const daveState = {
    protocolVersion: 1,
    session: {
      ready: true,
      getDecryptionStats: (userId) => (userId === OWNER ? { ...decryption } : null),
      canPassthrough: () => false,
    },
    pendingTransitions: new Map(),
    reinitializing: false,
    consecutiveFailures: 0,
    failureTolerance: 36,
    downgraded: false,
    lastTransitionId: 1,
  };
  const connection = new EventEmitter();
  connection.state = {
    status: "ready",
    networking: {
      state: {
        dave: daveState,
        connectionData: { encryptionMode: "aead_xchacha20_poly1305_rtpsize", connectedClients: new Set(members.map(([id]) => id)) },
      },
    },
  };
  connection.joinConfig = { channelId: CHANNEL, selfId: BOT };
  const receiver = {
    subscriptions: new Map(),
    subscribe(userId, options) {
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
  connection.receiver = receiver;
  connection.subscribe = () => ({ unsubscribe: () => {} });
  connection.destroy = () => {};
  const channel = {
    id: CHANNEL,
    guild: { id: GUILD, voiceAdapterCreator: () => ({ sendPayload: () => true, destroy() {} }) },
    members: new Map(members.map(([id, bot]) => [id, { id, user: { id, bot } }])),
  };
  const client = new EventEmitter();
  client.user = { id: BOT, bot: true };
  client.channels = { cache: new Map([[CHANNEL, channel]]) };
  client.guilds = { cache: new Map([[GUILD, channel.guild]]) };
  client.destroy = async () => {};
  const session = {
    guildId: GUILD,
    channelId: CHANNEL,
    ownerId: OWNER,
    connection,
    client,
    channel,
    async close() { connection.destroy(); await client.destroy(); },
  };
  return {
    session, voice, connection, client, channel, receiver, decryption, daveState,
    emitJoin(id, bot = false) { client.emit("voiceStateUpdate", voiceState(id, null, bot), voiceState(id, CHANNEL, bot)); },
    emitLeave(id) { client.emit("voiceStateUpdate", voiceState(id, CHANNEL), voiceState(id, null)); },
    stream() { return receiver.subscriptions.get(OWNER); },
  };
}

function openDuplexOn(harness) {
  return createDiscordDuplex({ session: harness.session, ownerId: OWNER, botId: BOT, voice: harness.voice });
}

const testEncoder = new OpusEncoder(PCM.sampleRate, PCM.channels);

function opusPayload(ms, amplitude = 8_000) {
  const samples = Math.round(ms * 48);
  const pcm = Buffer.alloc(samples * 4);
  for (let index = 0; index < samples * 2; index += 1) {
    pcm.writeInt16LE(Math.round(Math.sin(index * 0.13) * amplitude), index * 2);
  }
  return Buffer.from(testEncoder.encode(pcm, samples));
}

function pcm48() {
  const pcm = Buffer.alloc(FRAME_BYTES);
  for (let index = 0; index < FRAME_BYTES / 2; index += 1) {
    pcm.writeInt16LE(Math.round(Math.sin(index * 0.21) * 9_000), index * 2);
  }
  return pcm;
}

const MARKER_PEAK_RATIO = 0.7;
const MARKER_MIN_RMS = 0.05;

function markerPeak(rows) {
  return rows.reduce((peak, frame) => Math.max(peak, frame.rms ?? 0), 0);
}

function isMarker(frame, peak) {
  return peak >= MARKER_MIN_RMS && (frame.rms ?? 0) >= peak * MARKER_PEAK_RATIO;
}

function markerRows(rows) {
  const peak = markerPeak(rows);
  return rows.filter((frame) => isMarker(frame, peak));
}

function lastMarkerPosition(rows) {
  const peak = markerPeak(rows);
  return rows.reduce((last, frame, index) => (isMarker(frame, peak) ? index : last), -1);
}

function markerGateSettled(rows) {
  return markerRows(rows).length >= 5 && rows.length > lastMarkerPosition(rows) + 1;
}

function assertExactlyFiveMarkers(rows) {
  const markers = markerRows(rows);
  assert.equal(markers.length, 5, `exactly five post-baseline marker frames expected, got ${markers.length}: ${JSON.stringify(markers.map((frame) => ({ rms: frame.rms, bytes: frame.bytes })))}`);
  return markers;
}

// -------------------------------------------------------------------------------------------------
// Real codex app-server child against the committed fake protocol process.
// -------------------------------------------------------------------------------------------------
function codexHarness(overrides = {}) {
  const root = tempDir("codex-live-e2e-codex-");
  const codexHome = join(root, "codex-home");
  mkdirSync(codexHome, { recursive: true });
  const logPath = join(root, "fake-codex.jsonl");
  const env = {
    ...process.env,
    TALK_CODEX_BINARY: FAKE_CODEX,
    CODEX_HOME: codexHome,
    FAKE_CODEX_LOG: logPath,
    ...overrides,
  };
  return { root, codexHome, logPath, env };
}

function newApp(env, timeouts = {}) {
  const app = new CodexAppServer({
    env,
    timeouts: { rpcMs: 4_000, sdpMs: 2_000, settlementMs: 600, interruptMs: 2_000, stopMs: 1_000, shutdownMs: 1_000, ...timeouts },
  });
  CLEANUPS.push(() => app.close());
  return app;
}

// -------------------------------------------------------------------------------------------------
// Scenario 1: backing-thread safety and the body hold.
// -------------------------------------------------------------------------------------------------
describe("offline E2E: backing-thread guard", () => {
  it("holds the body write until the backing turn settles interrupted, then releases it once", { timeout: 20_000 }, async () => {
    const fixture = codexHarness({ FAKE_CODEX_BACKING_MODE: "interrupt" });
    const app = newApp(fixture.env);
    const started = await app.start();
    assert.match(started.userAgent, /0\.160\.0/);
    const thread = await app.startThread();
    assert.equal(thread.approvalPolicy, "never");
    assert.deepEqual(thread.sandbox, { type: "readOnly", networkAccess: false });

    const guardPromise = app.confirmBackingGuard({ timeoutMs: 4_000 });
    const clock = fakeClock();
    const body = await startBody({ clock, completions: [{ atMs: 1_000, publish: true }] });
    const appended = [];
    let guardEntered = false;
    const live = createLiveHandoff({
      clock,
      connectBody: body.connectBody,
      appendSpeakable: (event) => { appended.push(event); },
      beforeBodyWrite: async () => {
        guardEntered = true;
        const settlement = await guardPromise;
        assert.equal(settlement.status, "interrupted");
        assert.equal(settlement.items, 0);
        return true;
      },
      settlementProbe: () => ({ unsettledTurn: false }),
    });
    CLEANUPS.push(() => live.close());

    const pending = live.delegationCreated(
      { kind: "delegation.created", delegationItemId: "dlg-hold", text: "배포 상태 알려줘" },
      { callEpoch: 1, bodySession: BODY_SESSION },
    );
    await until(() => guardEntered, "the handoff reaches the pre-write guard");
    assert.equal(body.received.length, 0, "no body command crosses the seam before settlement");

    const opened = await app.startRealtime({ sdp: "v=0\r\no=loopback-offer\r\ns=-\r\n", mediaReady: async () => true });
    assert.equal(opened.threadId, thread.threadId);
    await until(() => body.prompts().length === 1, "the released body write");
    clock.advance(1_000);
    const delivered = await guarded(pending, 5_000, "the held delegation result");
    assert.equal(delivered.disposition, "delivered");
    // Receipt -> running -> completion frame classification; the answer body is lossless.
    const frames = appended.map((event) => ({
      type: event.type,
      channel: event.channel,
      text: event.content?.[0]?.text,
      bytes: Buffer.byteLength(event.content?.[0]?.text ?? "", "utf8"),
    }));
    assert.deepEqual(frames.map((frame) => frame.text), ["알겠어, 맡아둘게.", "이제 시작할게.", "끝났어. 작업이 끝났어."]);
    for (const frame of frames) {
      assert.equal(frame.type, "delegation.context.append");
      assert.equal(frame.channel, "speakable");
      assert.ok(frame.bytes <= 500, `frame exceeds the 500-byte wire ceiling: ${frame.bytes}`);
    }
    assert.match(frames[2].text, /작업이 끝났어/u, "the completion frame carries the answer body");
    assert.equal(body.prompts().length, 1, "one prompt for the single job");

    const log = readJsonl(fixture.logPath);
    const interrupts = log.filter((entry) => entry.type === "turn-interrupt");
    assert.equal(interrupts.length, 1, "exactly one turn/interrupt for the backing turn");
    assert.equal(interrupts[0].params.threadId, thread.threadId);
    assert.equal(interrupts[0].params.turnId, "turn-1");
    assert.equal(log.filter((entry) => entry.type === "server-message" && entry.message?.method === "item/started").length, 0);
    await app.close();
    assert.equal(app.closed, true);
  });

  it("declines every backing approval request and records zero execution items", { timeout: 20_000 }, async () => {
    const fixture = codexHarness({ FAKE_CODEX_BACKING_MODE: "approval-request" });
    const app = newApp(fixture.env);
    await app.start();
    await app.startThread();
    const unsafe = onceEvent(app, "unsafe");
    await app.startRealtime({ sdp: "v=0\r\no=loopback-offer\r\ns=-\r\n", mediaReady: async () => true });
    const violation = await guarded(unsafe, 5_000, "the backing approval violation");
    assert.equal(violation.code, "LIVE_UNSAFE");
    assert.match(violation.message, /requestApproval/u);

    await until(() => readJsonl(fixture.logPath).some((entry) => entry.type === "client-response" && entry.id === 900), "the recorded approval decline");
    const log = readJsonl(fixture.logPath);
    const approvals = log.filter((entry) => entry.type === "server-message" && entry.message?.method === "item/commandExecution/requestApproval");
    const declines = log.filter((entry) => entry.type === "client-response" && entry.id === 900);
    assert.equal(approvals.length, 1);
    assert.equal(declines.length, 1, "the single approval request was answered");
    assert.deepEqual(declines[0].result, { decision: "decline" });
    assert.equal(approvals.length - declines.length, 0, "100% of approval requests rejected");
    const executions = log.filter((entry) => entry.type === "server-message"
      && entry.message?.method === "item/started"
      && entry.message?.params?.item?.type === "commandExecution");
    assert.equal(executions.length, 0, "the backing thread executed no tool item");
    await app.close();
  });
});

// -------------------------------------------------------------------------------------------------
// Scenario 2: handoff deadlines, single wire frame, pagination, UTF-8 split, duplicate delegation.
// -------------------------------------------------------------------------------------------------
function emitDelegation(rtc, id, text) {
  rtc.emit("event", { kind: "delegation.created", delegationItemId: id, text });
}

describe("offline E2E: handoff through the live call", () => {
  it("delivers a 127 s turn through 200+ pages with a soft notice and classified status frames", { timeout: 20_000 }, async () => {
    const clock = fakeClock();
    const body = await startBody({
      clock,
      padAfter: 205,
      completions: [{ atMs: 40_000, publish: false }, { atMs: 127_000, publish: true }],
    });
    const h = newCall({ useRealHandoff: true, clock, connectBody: body.connectBody });
    const notices = [];
    h.call.on("notice", (notice) => notices.push(notice));
    const delivered = onceEvent(h.call, "delegation-result", (result) => result.disposition === "delivered");
    await h.call.start();
    assert.equal(h.call.state, "LIVE");

    emitDelegation(h.rtc, "dlg-127", "배포 상태 알려줘");
    emitDelegation(h.rtc, "dlg-127", "배포 상태 알려줘");
    await until(() => body.prompts().length === 1, "the first body prompt");
    await until(() => clock.pending() >= 4, "the handoff observation timers");
    assert.equal(h.call.snapshot().stats.duplicatesIgnored, 1, "the duplicate delegation was ignored, not written again");
    assert.equal(body.pages(), 0, "the answer is not read before a completion");

    clock.advance(40_000);
    await tick();
    assert.equal(notices.length, 0, "an unrelated completion is not a pending notice");
    clock.advance(80_000);
    await until(() => notices.length === 1, "the 120 s soft notice");
    assert.equal(notices[0].kind, "soft_pending");
    clock.advance(7_000);
    const result = await guarded(delivered, 5_000, "the 127 s delivery");
    assert.equal(result.clientMessageId, body.prompts()[0].clientMessageId);
    assert.ok(body.pages() > 1, `the 200+ entry history was paged (pages=${body.pages()})`);
    // Receipt -> running -> progress -> completion; every frame stays under the wire ceiling.
    const frames = h.rtcCalls.sendEvent;
    assert.deepEqual(frames.map((event) => event.content[0].text), [
      "알겠어, 맡아둘게.",
      "이제 시작할게.",
      "아직 본체가 작업 중이야. 조금만 더 기다려 줘",
      "끝났어. 작업이 끝났어.",
    ]);
    for (const event of frames) {
      assert.equal(event.type, "delegation.context.append");
      assert.equal(event.channel, "speakable");
      assert.ok(Buffer.byteLength(event.content[0].text, "utf8") <= 500, "a status frame crossed the 500-byte ceiling");
    }
    assert.match(frames.at(-1).content[0].text, /작업이 끝났어/u, "the completion frame carries the answer body");
    assert.equal(body.prompts().length, 1, "no resend after the repeated delegation");
    await h.call.stop();
  });

  it("delivers at 599 s and splits a 501-byte Korean answer into 498 + 3 UTF-8 bytes", { timeout: 20_000 }, async () => {
    const clock = fakeClock();
    const answer = "가".repeat(167);
    const body = await startBody({ clock, answer, padAfter: 205, completions: [{ atMs: 599_000, publish: true }] });
    const h = newCall({ useRealHandoff: true, clock, connectBody: body.connectBody });
    const delivered = onceEvent(h.call, "delegation-result", (result) => result.disposition === "delivered");
    await h.call.start();
    emitDelegation(h.rtc, "dlg-599", "배포 상태 알려줘");
    await until(() => body.prompts().length === 1, "the body prompt");
    await until(() => clock.pending() >= 3, "the handoff observation timers");
    clock.advance(120_000);
    await until(() => h.rtcCalls.sendEvent.length === 3, "the receipt, running, and progress frames");
    const beforeCompletion = h.rtcCalls.sendEvent;
    const beforeCompletionCount = beforeCompletion.length;
    assert.deepEqual(beforeCompletion.map((event) => event.content[0].text), [
      "알겠어, 맡아둘게.",
      "이제 시작할게.",
      "아직 본체가 작업 중이야. 조금만 더 기다려 줘",
    ], "only receipt, running, and progress frames precede the completion");
    assert.equal(beforeCompletion.some((event) => event.content[0].text.includes(answer)), false, "the answer body never appears before the completion");
    clock.advance(479_000);
    const result = await guarded(delivered, 5_000, "the 599 s delivery");
    assert.equal(result.disposition, "delivered");
    assert.ok(body.pages() > 1, `the 200+ entry history was paged (pages=${body.pages()})`);
    const appended = h.rtcCalls.sendEvent;
    for (const event of appended) {
      assert.equal(event.type, "delegation.context.append");
      assert.equal(event.channel, "speakable");
      assert.ok(Buffer.byteLength(event.content[0].text, "utf8") <= 500, "a status frame crossed the 500-byte ceiling");
    }
    const completionFrames = appended.slice(beforeCompletionCount);
    assert.equal(completionFrames[0].content[0].text, "끝났어.", "the completion status frame leads the answer");
    const answerFrames = completionFrames.slice(1);
    assert.deepEqual(answerFrames.map((event) => Buffer.byteLength(event.content[0].text, "utf8")), [498, 3]);
    assert.equal(answerFrames.map((event) => event.content[0].text).join(""), answer, "the 501-byte answer body is lossless");
    assert.equal(body.prompts().length, 1);
    await h.call.stop();
  });

  it("reports an unknown outcome at the 601 s hard deadline and never resends", { timeout: 20_000 }, async () => {
    const clock = fakeClock();
    const body = await startBody({ clock, completions: [{ atMs: 700_000, publish: true }] });
    const h = newCall({ useRealHandoff: true, clock, connectBody: body.connectBody });
    const settled = onceEvent(h.call, "delegation-result", (result) => result.disposition === "outcome_unknown");
    await h.call.start();
    emitDelegation(h.rtc, "dlg-601", "배포 상태 알려줘");
    await until(() => body.prompts().length === 1, "the body prompt");
    await until(() => clock.pending() >= 3, "the handoff observation timers");
    clock.advance(120_000);
    clock.advance(481_000);
    const result = await guarded(settled, 5_000, "the hard deadline");
    assert.equal(result.disposition, "outcome_unknown");
    assert.match(result.say, /확인하지 못했어/u);
    clock.advance(100_000);
    await tick();
    assert.equal(body.prompts().length, 1, "zero resends after the hard deadline");
    assert.equal(body.received.filter((command) => command.type === "interrupt").length, 0, "a deadline never cancels");
    await h.call.stop();
  });

  it("reconciles WRITE_OUTCOME_UNKNOWN by reading the delivery record, not by resending", { timeout: 20_000 }, async () => {
    const clock = fakeClock();
    const body = await startBody({ clock, requestTimeoutMs: 60, holdFirstPrompt: true, publishAt: "prompt" });
    const h = newCall({ useRealHandoff: true, clock, connectBody: body.connectBody });
    const delivered = onceEvent(h.call, "delegation-result", (result) => result.disposition === "delivered");
    await h.call.start();
    emitDelegation(h.rtc, "dlg-unknown", "배포 상태 알려줘");
    const result = await guarded(delivered, 5_000, "the reconciled delivery");
    assert.equal(result.disposition, "delivered");
    assert.equal(body.prompts().length, 1, "the uncertain write was confirmed by get_entries");
    await h.call.stop();
  });
});

// -------------------------------------------------------------------------------------------------
// Scenario 3: variable Opus input, SSRC rollover, DAVE downgrade, generation fence, loopback WebRTC.
// -------------------------------------------------------------------------------------------------
describe("offline E2E: Discord DAVE media", () => {
  it("normalizes 2.5/10/20/40/60 ms AudioPacket and Buffer input into 20 ms 48 kHz stereo frames", { timeout: 10_000 }, async () => {
    const harness = makeDiscordSession();
    const adapter = openDuplexOn(harness);
    CLEANUPS.push(() => adapter.close());
    await tick();
    const frames = [];
    adapter.on("frames", (batch) => frames.push(...batch));
    const stream = harness.stream();
    assert.ok(stream, "the owner receive stream is subscribed");

    const durations = [2.5, 10, 20, 40, 60];
    let sequence = 700;
    let timestamp = 90_000;
    for (const [index, ms] of durations.entries()) {
      const payload = opusPayload(ms);
      const packet = index % 2 === 0
        ? new AudioPacket(payload, sequence, timestamp, 41)
        : { payload, sequence, timestamp, ssrc: 41 };
      stream.emit("data", packet);
      sequence += 1;
      timestamp += Math.round(ms * 48);
    }
    await until(() => frames.length === Math.floor(durations.reduce((sum, ms) => sum + ms * 48, 0) / 960), "the reblocked frames");
    for (const frame of frames) {
      assert.equal(frame.pcm.byteLength, FRAME_BYTES);
      assert.equal(frame.sampleRate, 48_000);
      assert.equal(frame.channels, 2);
      assert.equal(frame.encoding, "s16le");
    }
    assert.equal(adapter.stats().fault, null);
    await adapter.close();
  });

  it("faults on SSRC rollover and drops pending audio without emitting more frames", { timeout: 10_000 }, async () => {
    const harness = makeDiscordSession();
    const adapter = openDuplexOn(harness);
    CLEANUPS.push(() => adapter.close());
    await tick();
    const frames = [];
    adapter.on("frames", (batch) => frames.push(...batch));
    const stream = harness.stream();
    stream.emit("data", new AudioPacket(opusPayload(2.5), 1, 0, 41));
    stream.emit("data", new AudioPacket(opusPayload(2.5), 2, 120, 42));
    await until(() => adapter.fault !== null, "the SSRC fault");
    assert.equal(adapter.fault.code, "PRIVACY_GATE_VIOLATION");
    assert.equal(adapter.fault.reason, "SSRC_ROLLOVER");
    const before = adapter.stats().frames;
    stream.emit("data", new AudioPacket(opusPayload(20), 3, 240, 42));
    await tick();
    assert.equal(adapter.stats().frames, before, "pending audio is dropped after the fault");
    assert.equal(frames.length, before);
    assert.equal(adapter.writePcm48({ epoch: 1, gen: 1, pcm: pcm48() }), 0, "output is closed on a privacy fault");
    await adapter.close();
  });

  it("keeps generation 2 alive when a stale generation-1 stop arrives", { timeout: 10_000 }, async () => {
    const harness = makeDiscordSession();
    const adapter = openDuplexOn(harness);
    CLEANUPS.push(() => adapter.close());
    await tick();
    const started = [];
    adapter.on("playbackStarted", (event) => started.push(event.gen));
    assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: pcm48() }), 1);
    assert.equal(adapter.stopPlayback(1), true);
    assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 2, pcm: pcm48() }), 1);
    assert.equal(adapter.stopPlayback(1), false, "a stale stop(1) must not fence generation 2");
    assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 2, pcm: pcm48() }), 1);
    assert.equal(adapter.stats().currentGen, 2);
    assert.deepEqual(started, [1, 2]);
    assert.equal(adapter.stopPlayback(2), true);
    await adapter.close();
  });

  async function startCallWithRealDuplex(harness) {
    const adapter = openDuplexOn(harness);
    const local = { stack: 0, run: 0 };
    const h = newCall({
      duplex: adapter,
      voiceDir: makeVoiceDir(),
      createStack: async () => { local.stack += 1; return fakeStack().stack; },
      runLocalPipeline: async () => { local.run += 1; return { status: "OK" }; },
    });
    await h.call.start();
    assert.equal(h.call.state, "LIVE");
    return { adapter, h, local };
  }

  it("closes immediately with no fallback when a third party joins the owner-only room", { timeout: 15_000 }, async () => {
    const harness = makeDiscordSession();
    const { adapter, h, local } = await startCallWithRealDuplex(harness);
    const closed = h.call.waitForState("CLOSED");
    harness.emitJoin(OTHER, false);
    const summary = await guarded(closed, 6_000, "the privacy close");
    assert.equal(summary.code, "PRIVACY_GATE_VIOLATION");
    assert.match(summary.reason, /ROOM_NOT_EXCLUSIVE/u);
    assert.equal(adapter.fault.code, "PRIVACY_GATE_VIOLATION");
    assert.equal(local.stack, 0, "a privacy fault never creates a local model stack");
    assert.equal(local.run, 0, "a privacy fault never runs the local pipeline");
    assert.equal(adapter.writePcm48({ epoch: "call-1", gen: 1, pcm: pcm48() }), 0);
    await h.call.stop();
    await adapter.close();
  });

  it("closes immediately with no fallback on a fresh DAVE passthrough packet", { timeout: 15_000 }, async () => {
    const harness = makeDiscordSession();
    const { adapter, h, local } = await startCallWithRealDuplex(harness);
    harness.decryption.passthroughs += 1;
    const closed = h.call.waitForState("CLOSED");
    harness.stream().emit("data", new AudioPacket(opusPayload(20), 10, 0, 41));
    const summary = await guarded(closed, 6_000, "the DAVE close");
    assert.equal(summary.code, "DAVE_DECRYPT_BLOCKED");
    assert.equal(adapter.fault.reason, "DAVE_PASSTHROUGH_ONLY");
    assert.equal(local.stack, 0);
    assert.equal(local.run, 0);
    await h.call.stop();
    await adapter.close();
  });

  it("streams 48 kHz audio and oai-events over the real aiortc sidecar on loopback", { timeout: 30_000 }, async () => {
    const answererSource = String.raw`
import asyncio, fractions, json, sys, threading
import av, numpy as np
from aiortc import RTCPeerConnection, RTCConfiguration, RTCSessionDescription, MediaStreamTrack
from aiortc.mediastreams import MediaStreamError

SAMPLE_RATE = 48000
SAMPLES = 960

def emit(message):
    print(json.dumps(message), flush=True)

class ToneTrack(MediaStreamTrack):
    kind = "audio"
    def __init__(self):
        super().__init__()
        self._deadline = None
        self._timestamp = 0
    async def recv(self):
        loop = asyncio.get_running_loop()
        now = loop.time()
        if self._deadline is None:
            self._deadline = now
        if now - self._deadline > 0.1:
            self._deadline = now
        wait = self._deadline - now
        if wait > 0:
            await asyncio.sleep(wait)
        self._deadline += 0.020
        x = (np.sin(2 * np.pi * 440 * np.arange(SAMPLES) / SAMPLE_RATE) * 0.2 * 32767).astype("<i2")
        pcm = np.repeat(x, 2).tobytes()
        frame = av.AudioFrame(format="s16", layout="stereo", samples=SAMPLES)
        frame.planes[0].update(pcm)
        frame.sample_rate = SAMPLE_RATE
        frame.pts = self._timestamp
        frame.time_base = fractions.Fraction(1, SAMPLE_RATE)
        self._timestamp += SAMPLES
        return frame

async def main():
    loop = asyncio.get_running_loop()
    pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    pc.addTrack(ToneTrack())

    @pc.on("datachannel")
    def on_datachannel(channel):
        def opened():
            emit({"type": "channel", "state": "open"})
            channel.send(json.dumps({"type": "output_transcript.added", "item": {"text": "루프백 확인"}}))
        if channel.readyState == "open":
            opened()
        else:
            channel.on("open", opened)

    @pc.on("track")
    def on_track(track):
        async def consume():
            first = True
            try:
                while True:
                    frame = await track.recv()
                    array = frame.to_ndarray()
                    if array.ndim == 2 and array.shape[0] == 2:
                        array = array.T
                    samples = array.astype(np.float64) / 32768.0
                    rms = float(np.sqrt((samples ** 2).mean()))
                    record = {"type": "frame", "bytes": int(array.size * array.itemsize), "samples": int(frame.samples), "rate": int(frame.sample_rate), "rms": round(rms, 4)}
                    emit(record)
                    if first:
                        first = False
                        emit({**record, "type": "media-ready"})
            except MediaStreamError:
                return
            except Exception as error:
                emit({"type": "error", "message": type(error).__name__ + ": " + str(error)})
        asyncio.create_task(consume())

    pc.on("connectionstatechange", lambda: emit({"type": "state", "state": pc.connectionState}))
    emit({"type": "process-ready"})
    commands = asyncio.Queue()
    def read_commands():
        while True:
            line = sys.stdin.buffer.readline()
            if not line:
                break
            try:
                command = json.loads(line.decode("utf-8"))
            except Exception:
                continue
            loop.call_soon_threadsafe(commands.put_nowait, command)
        loop.call_soon_threadsafe(commands.put_nowait, None)
    threading.Thread(target=read_commands, daemon=True).start()
    while True:
        command = await commands.get()
        if command is None:
            break
        name = command.get("cmd")
        try:
            if name == "offer":
                await pc.setRemoteDescription(RTCSessionDescription(sdp=command["sdp"], type="offer"))
                answer = await pc.createAnswer()
                await pc.setLocalDescription(answer)
                deadline = loop.time() + 10
                while pc.iceGatheringState != "complete":
                    if loop.time() > deadline:
                        break
                    await asyncio.sleep(0.02)
                emit({"type": "answer", "sdp": pc.localDescription.sdp})
            elif name == "close":
                break
        except Exception as error:
            emit({"type": "error", "message": type(error).__name__ + ": " + str(error)})
    await pc.close()

asyncio.run(main())
`;

    const dir = tempDir("codex-live-e2e-rtc-");
    const answererPath = join(dir, "answerer.py");
    writeFileSync(answererPath, answererSource);
    const answerer = spawn(PYTHON, ["-u", answererPath], { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const answererLines = [];
    const answererWaiters = new Set();
    let answererBuffer = "";
    let answererError = null;
    let answererExit = null;
    const answererCloseMs = 2_000;
    const answererKillMs = 2_000;
    const answererClosed = new Promise((resolveClose) => {
      answerer.once("close", (code, signal) => {
        answererExit = { code, signal };
        resolveClose(answererExit);
      });
    });
    const answererSpawned = new Promise((resolveSpawn, rejectSpawn) => {
      answerer.once("spawn", resolveSpawn);
      answerer.on("error", (error) => {
        answererError = error;
        rejectSpawn(new Error(`loopback answerer process error: ${error.code ?? error.message}`));
      });
    });
    answererSpawned.catch(() => {}); // a late error must not become an unhandled rejection
    const waitForAnswerer = (predicate, label, timeoutMs = 10_000) => {
      if (predicate(answererLines)) return Promise.resolve(answererLines);
      return new Promise((resolveLine, rejectLine) => {
        const waiter = { predicate, resolve: resolveLine, reject: rejectLine, timer: null };
        waiter.timer = setTimeout(() => {
          answererWaiters.delete(waiter);
          const tail = answererLines.slice(-14).map((line) => ({
            type: line.type, state: line.state, rms: line.rms, bytes: line.bytes, samples: line.samples, rate: line.rate,
          }));
          rejectLine(new Error(`timed out waiting for ${label}; answerer tail: ${JSON.stringify(tail)}`));
        }, timeoutMs);
        waiter.timer.unref?.();
        answererWaiters.add(waiter);
      });
    };
    const boundedAnswererClose = (timeoutMs) => new Promise((resolveClose) => {
      const timer = setTimeout(() => resolveClose(null), timeoutMs);
      timer.unref?.();
      answererClosed.then((info) => {
        clearTimeout(timer);
        resolveClose(info);
      });
    });
    answerer.stdout.setEncoding("utf8");
    answerer.stdout.on("data", (chunk) => {
      answererBuffer += chunk;
      for (let index = answererBuffer.indexOf("\n"); index >= 0; index = answererBuffer.indexOf("\n")) {
        const line = answererBuffer.slice(0, index).trim();
        answererBuffer = answererBuffer.slice(index + 1);
        if (line === "") continue;
        answererLines.push(JSON.parse(line));
        for (const waiter of [...answererWaiters]) {
          if (!waiter.predicate(answererLines)) continue;
          answererWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          waiter.resolve(answererLines);
        }
      }
    });
    answerer.once("exit", (code, signal) => { answererExit ??= { code, signal }; });
    CLEANUPS.push(async () => {
      // The tempDir cleanup was registered before this hook, so it runs only after this close/exit join.
      for (const waiter of answererWaiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(answererLines);
      }
      answererWaiters.clear();
      if (answererExit === null) {
        if (answerer.stdin.writable) answerer.stdin.end();
        answerer.kill();
      }
      const closed = await boundedAnswererClose(answererCloseMs);
      if (closed === null) {
        answerer.kill("SIGKILL");
        const killed = await boundedAnswererClose(answererKillMs);
        if (killed === null) {
          const error = new Error(`answerer pid ${answerer.pid ?? "unknown"} did not close after SIGKILL; close wait ${answererCloseMs}ms + post-kill wait ${answererKillMs}ms`);
          error.name = "TestError";
          throw error;
        }
      }
    });
    await answererSpawned;

    const sidecar = spawnRtcPeer({ python: PYTHON });
    CLEANUPS.push(() => sidecar.close());
    const transcript = onceEvent(sidecar, "event", (event) => event.kind === "output_transcript.added");
    const inboundFrames = [];
    sidecar.on("frame", (frame) => inboundFrames.push(frame));
    const waitForInbound = (predicate, label, timeoutMs = 15_000) => new Promise((resolveInbound, rejectInbound) => {
      if (predicate()) {
        resolveInbound();
        return;
      }
      const handler = () => {
        if (!predicate()) return;
        sidecar.off("frame", handler);
        clearTimeout(timer);
        resolveInbound();
      };
      const timer = setTimeout(() => {
        sidecar.off("frame", handler);
        rejectInbound(new Error(`timed out waiting for ${label}; inbound frames ${inboundFrames.length}`));
      }, timeoutMs);
      timer.unref?.();
      sidecar.on("frame", handler);
    });
    await sidecar.ready;
    await waitForAnswerer((lines) => lines.some((line) => line.type === "process-ready"), "the answerer process ready", 10_000);
    const offer = await sidecar.createOffer({ timeoutMs: 15_000 });
    answerer.stdin.write(`${JSON.stringify({ cmd: "offer", sdp: offer.sdp })}\n`);
    await waitForAnswerer((lines) => lines.some((line) => line.type === "answer" || line.type === "error"), "the loopback answer", 15_000);
    const answer = answererLines.find((line) => line.type === "answer");
    assert.ok(answer, `the loopback peer answered: ${JSON.stringify(answererLines.find((line) => line.type === "error"))}`);
    await sidecar.setAnswer({ sdp: answer.sdp, type: "answer" }, { timeoutMs: 15_000 });
    const connected = await sidecar.waitForConnected({ timeoutMs: 20_000 });
    assert.deepEqual(connected, { state: "connected", channel: "open" });
    await waitForAnswerer((lines) => lines.some((line) => line.type === "channel" && line.state === "open"), "the answerer data channel", 15_000);
    // Bounded protocol retry (explicit contract): fixed max 8 attempts; each attempt sends one
    // DataChannel frame and awaits event-driven two-frame readiness in both directions with a
    // 500 ms failure bound. It terminates on ready=true (real frame events), never on a clock;
    // there is no Date.now polling and no blind send burst.
    const modelFrames = () => answererLines.filter((line) => line.type === "frame");
    let ready = false;
    for (let attempt = 0; attempt < 8 && !ready; attempt += 1) {
      await sidecar.sendEvent({ type: "session.context.append", content: [] }, { timeoutMs: 10_000 });
      const modelReady = () => modelFrames().length >= 2;
      const inboundReady = () => inboundFrames.length >= 2;
      const [modelOk, inboundOk] = await Promise.all([
        modelReady() ? true : waitForAnswerer(modelReady, `model media ${attempt + 1}`, 500).then(() => true, () => false),
        inboundReady() ? true : waitForInbound(inboundReady, `inbound media ${attempt + 1}`, 500).then(() => true, () => false),
      ]);
      ready = modelOk && inboundOk;
    }
    assert.equal(ready, true, "the loop terminated on the ready event, not a clock");
    const mediaReady = answererLines.find((line) => line.type === "media-ready");
    assert.ok(mediaReady, "the answerer emitted its first media frame");
    assert.equal(mediaReady.bytes, FRAME_BYTES);
    assert.equal(mediaReady.samples, 960);
    assert.equal(mediaReady.rate, 48_000);
    const transcriptEvent = await guarded(transcript, 10_000, "the oai-events round trip");
    assert.equal(transcriptEvent.text, "루프백 확인");
    // The baseline is a frame-row cursor (not a mixed-message index); only frames after it can
    // enter the marker filter. The wait also requires one settling frame after the last marker,
    // so a sixth marker frame is visible and fails the exact-count assertion.
    const framesBefore = modelFrames().length;
    for (let index = 0; index < 5; index += 1) sidecar.sendAudio(pcm48(), { gen: 1 });
    const postBaseline = () => modelFrames().slice(framesBefore);
    await waitForAnswerer(
      () => markerGateSettled(postBaseline()),
      "the five post-baseline marker frames and one settling frame",
      15_000,
    );
    const received = assertExactlyFiveMarkers(postBaseline());
    for (const frame of received) {
      assert.equal(frame.bytes, FRAME_BYTES);
      assert.equal(frame.samples, 960);
      assert.equal(frame.rate, 48_000);
      assert.ok(frame.rms > MARKER_MIN_RMS, `marker frame rms ${frame.rms} proves it is the new stimulus`);
    }
    assert.equal(answererError, null, "the answerer process stayed healthy");
    await sidecar.close();
    answerer.stdin.end();
  });

  it("detects a sixth post-baseline marker frame in the marker gate", () => {
    const frame = (rms) => ({ type: "frame", bytes: FRAME_BYTES, samples: 960, rate: 48_000, rms });
    const five = Array.from({ length: 5 }, () => frame(0.8));
    const settling = frame(0);
    assert.equal(markerGateSettled(five), false, "five markers without a settling frame must not settle");
    assert.equal(markerGateSettled([...five, settling]), true);
    assert.equal(assertExactlyFiveMarkers([...five, settling]).length, 5);
    const six = [...five, frame(0.8), settling];
    assert.equal(markerGateSettled(six), true, "six markers plus a settling frame settle so the count fails");
    assert.throws(
      () => assertExactlyFiveMarkers(six),
      (error) => error?.code === "ERR_ASSERTION" && /exactly five post-baseline marker frames expected, got 6/u.test(error.message),
    );
  });
});

// -------------------------------------------------------------------------------------------------
// Scenario 4: LIVE_SIN_QUOTA -> verified teardown -> one sticky local switch, and GPU protection.
// -------------------------------------------------------------------------------------------------
function quotaCallHarness({ verdict, fallback = {}, voiceDir = makeVoiceDir({ engine: "cosyvoice3", confirmedByOwnerAt: "2026-11-26" }) } = {}) {
  const order = [];
  const fixture = codexHarness({ FAKE_CODEX_REALTIME_MODE: "error-after-open", FAKE_CODEX_ERROR_DELAY_MS: 30 });
  const app = newApp(fixture.env, { settlementMs: 600 });
  const duplex = fakeDuplex(order);
  const rtc = fakeRtc(order);
  const stack = fakeStack({ verdict, order });
  const calls = { stack: 0, run: 0, tone: 0, notice: 0, appClosedAtStackCreate: null, stackOptions: null };
  const h = newCall({
    appServer: app,
    duplex: duplex.duplex,
    rtc: rtc.rtc,
    voiceDir,
    fallback,
    order,
    createStack: async ({ options }) => {
      calls.stack += 1;
      calls.stackOptions = options;
      calls.appClosedAtStackCreate = app.closed;
      order.push("stack.create");
      return stack.stack;
    },
    runLocalPipeline: async () => {
      calls.run += 1;
      order.push("local.run");
      return { status: "OK", code: null, playback: { playbackDurationMs: 1_200 } };
    },
    playTestTone: async () => { calls.tone += 1; order.push("playTestTone"); },
    postNotice: async () => { calls.notice += 1; order.push("postNotice"); },
    buildLocalDeps: async () => ({}),
  });
  return { ...h, app, fixture, stack, calls };
}

describe("offline E2E: sticky quota fallback", () => {
  it("tears the live lane down and switches to cosyvoice3 exactly once after a trusted quota", { timeout: 25_000 }, async () => {
    const h = quotaCallHarness();
    const states = [];
    h.call.on("state", (event) => states.push(event.to));
    const local = h.call.waitForState("LOCAL");
    await h.call.start();
    const summary = await guarded(local, 8_000, "the sticky local switch");
    assert.deepEqual(states, ["LIVE_STARTING", "LIVE", "SWITCHING", "LOCAL"]);
    assert.equal(summary.code, "LIVE_SIN_QUOTA");
    assert.equal(h.calls.stack, 1);
    assert.equal(h.calls.run, 1);
    assert.equal(h.calls.appClosedAtStackCreate, true, "the app-server close was verified before any local model");
    assert.equal(h.calls.stackOptions.ttsEngine, "cosyvoice3");
    assert.equal(summary.engine.engine, "cosyvoice3");
    assert.equal(summary.localRunCount, 1);
    assert.ok(h.order.indexOf("rtc.close") < h.order.indexOf("stack.create"));
    assert.ok(h.order.indexOf("appServer.close") < h.order.indexOf("stack.create"));
    assert.ok(h.order.indexOf("duplex.detachMedia") < h.order.indexOf("stack.create"));

    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "late", text: "늦은 작업" });
    h.app.emit("realtime-error", { error: { code: "LIVE_SIN_QUOTA", message: "second quota" } });
    await tick();
    assert.equal(h.call.state, "LOCAL");
    assert.equal(h.calls.stack, 1, "a second quota never creates a second engine");
    assert.equal(h.calls.run, 1, "a second quota never re-runs the local pipeline");
    await h.call.stop();
  });

  it("loads zero GPU/STT models while a game is active, keeping the owner fallback engine", { timeout: 25_000 }, async () => {
    const h = quotaCallHarness({
      verdict: { allowed: false, code: "GPU_BUSY_GAME_ACTIVE", notice: "게임 실행 중이라 로컬 음성 모델을 불러오지 않습니다." },
    });
    const local = h.call.waitForState("LOCAL");
    await h.call.start();
    const summary = await guarded(local, 8_000, "the GPU-blocked local state");
    assert.equal(summary.state, "LOCAL");
    assert.equal(summary.degraded.code, "GPU_BUSY_GAME_ACTIVE");
    assert.equal(summary.engine.engine, "cosyvoice3");
    assert.equal(h.calls.stack, 1);
    assert.equal(h.calls.run, 0, "no local pipeline runs while the GPU guard blocks");
    assert.equal(h.stack.calls.transcribe, 0);
    assert.equal(h.stack.calls.synthesize, 0);
    assert.equal(h.stack.calls.touchStt, 0);
    assert.equal(h.stack.calls.touchTts, 0);
    assert.equal(h.calls.tone, 1, "a CPU test tone announces the block");
    assert.equal(h.calls.notice, 1, "the isolated text channel is notified");
    await h.call.stop();
  });

  it("honors --fallback-tts-engine supertonic3 while still loading nothing during a game", { timeout: 25_000 }, async () => {
    const h = quotaCallHarness({
      fallback: { engine: "supertonic3", style: "F2" },
      voiceDir: makeVoiceDir({ engine: "supertonic3", voiceStyle: "F2", confirmedByOwnerAt: "2026-11-26" }),
      verdict: { allowed: false, code: "GPU_BUSY_GAME_ACTIVE", notice: "게임 실행 중" },
    });
    const local = h.call.waitForState("LOCAL");
    await h.call.start();
    const summary = await guarded(local, 8_000, "the supertonic3 GPU-blocked state");
    assert.equal(summary.state, "LOCAL");
    assert.equal(summary.engine.engine, "supertonic3");
    assert.equal(summary.engine.voiceStyle, "F2");
    assert.equal(h.calls.stackOptions.ttsEngine, "supertonic3");
    assert.equal(h.calls.stackOptions.ttsVoiceStyle, "F2");
    assert.equal(h.calls.run, 0);
    assert.equal(h.stack.calls.transcribe, 0);
    assert.equal(h.stack.calls.synthesize, 0);
    assert.equal(h.calls.tone, 1);
    await h.call.stop();
  });
});

// -------------------------------------------------------------------------------------------------
// Scenario 5: no token, auth.json content, or API key on any assembled surface.
// -------------------------------------------------------------------------------------------------
describe("offline E2E: secret masking", () => {
  it("masks child stderr, quota diagnostics, and strips API/token env from the app-server child", { timeout: 20_000 }, async () => {
    const fixture = codexHarness({
      OPENAI_API_KEY: SENTINEL_ENV_API,
      CODEX_API_KEY: SENTINEL_API,
      SUSEMI_VOICE_DISCORD_TOKEN: SENTINEL_DISCORD,
      FAKE_CODEX_STDERR_SECRET: SENTINEL_STDERR,
      FAKE_CODEX_REALTIME_MODE: "error-after-open",
      FAKE_CODEX_ERROR_DELAY_MS: 30,
      FAKE_CODEX_QUOTA_MESSAGE: `You've hit your usage limit for ChatGPT Pro realtime voice (${SENTINEL_ENV_API})`,
    });
    const app = newApp(fixture.env);
    const liveError = onceEvent(app, "realtime-error");
    await app.start();
    await app.startThread();
    await app.startRealtime({ sdp: "v=0\r\no=loopback-offer\r\ns=-\r\n", mediaReady: async () => true });
    const payload = await guarded(liveError, 5_000, "the masked quota diagnostic");
    assert.equal(payload.error.code, "LIVE_SIN_QUOTA");
    assert.match(payload.error.message, /\[redacted\]/u);
    assertNoSecrets(payload.error.message, "the quota diagnostic");
    await until(() => app.stderrText().includes("[redacted]"), "the masked stderr line");
    assertNoSecrets(app.stderrText(), "the app-server stderr");
    assertNoSecrets(JSON.stringify(app.startInfo), "the app-server start info");

    const boot = readJsonl(fixture.logPath).find((entry) => entry.type === "boot");
    assert.equal(boot.envProbe.openaiApiKey, false);
    assert.equal(boot.envProbe.codexApiKey, false);
    assert.equal(boot.envProbe.discordToken, false);
    await app.close();
  });

  it("writes a token-free preflight report and CLI evidence file from a ChatGPT-Pro fake login", { timeout: 30_000 }, async () => {
    const dir = tempDir("codex-live-e2e-preflight-");
    const codexHome = join(dir, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, "auth.json"), `${JSON.stringify({
      tokens: { access_token: SENTINEL_AUTH, refresh_token: SENTINEL_REFRESH, id_token: SENTINEL_REFRESH },
      OPENAI_API_KEY: SENTINEL_API,
    })}\n`);
    const runner = join(dir, "fake-codex.mjs");
    writeFileSync(runner, FAKE_CODEX_CLI_SOURCE);
    const evidencePath = join(dir, "evidence.json");
    const env = {
      ...process.env,
      TALK_CODEX_BINARY: runner,
      CODEX_HOME: codexHome,
      TALK_WEBRTC_PYTHON: PYTHON,
      OPENAI_API_KEY: SENTINEL_ENV_API,
    };

    const report = await runPreflight(env);
    assert.equal(report.ok, true);
    assert.equal(report.authMode, "chatgpt");
    assert.equal(report.planType, "pro");
    assert.equal(report.realtimeV3Supported, true);
    assert.equal(report.clientManagedHandoffsSupported, true);
    assert.equal(report.aiortcReady, true);
    assert.equal(report.tokensRedacted, true);
    assertNoSecrets(JSON.stringify(report), "the preflight report");

    let stdout = "";
    let stderr = "";
    const io = {
      stdout: { write: (text) => { stdout += text; return true; } },
      stderr: { write: (text) => { stderr += text; return true; } },
      env,
    };
    const code = await cliMain(["--offline-check", "--out", evidencePath], io);
    assert.equal(code, 0);
    assert.ok(existsSync(evidencePath), "the CLI wrote the evidence file");
    assertNoSecrets(stdout, "the CLI stdout");
    assertNoSecrets(stderr, "the CLI stderr");
    const evidence = readJson(evidencePath);
    assert.equal(evidence.tokensRedacted, true);
    assertNoSecrets(JSON.stringify(evidence), "the CLI evidence file");
    assert.equal(JSON.stringify(evidence).includes("access_token"), false);
    assert.equal(JSON.stringify(evidence).includes("refresh_token"), false);
  });
});

const FAKE_CODEX_CLI_SOURCE = String.raw`
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);

function respond(id, result) {
  process.stdout.write(JSON.stringify({ id, result }) + "\n");
}

if (args.includes("--version")) {
  process.stdout.write("codex-cli 0.160.0\n");
} else if (args[0] === "login" && args[1] === "status") {
  process.stdout.write("Logged in using ChatGPT\n");
} else if (args[0] === "features" && args[1] === "list") {
  process.stdout.write("realtime_conversation stable true\n");
} else if (args[0] === "app-server" && args[1] === "generate-json-schema") {
  const outIndex = args.indexOf("--out");
  const out = args[outIndex + 1];
  mkdirSync(join(out, "v2"), { recursive: true });
  writeFileSync(join(out, "v2", "ThreadRealtimeStartParams.json"), JSON.stringify({
    type: "object",
    required: ["threadId", "outputModality", "transport", "version"],
    properties: {
      threadId: { type: "string" },
      outputModality: { type: "string" },
      version: { type: "string" },
      clientManagedHandoffs: { type: "boolean" },
      delegationAckFiller: { type: "boolean" },
      transport: { type: "object" },
    },
    definitions: {
      RealtimeConversationVersion: { enum: ["v1", "v2", "v3"] },
      ThreadRealtimeStartTransport: {
        oneOf: [
          { properties: { type: { enum: ["webrtc"] }, sdp: { type: "string" } }, required: ["type", "sdp"] },
          { properties: { type: { enum: ["websocket"] }, url: { type: "string" } }, required: ["type", "url"] },
        ],
      },
    },
  }));
} else if (args[0] === "app-server" && args[1] === "--listen") {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method === "initialize") {
      respond(message.id, { codexHome: process.env.CODEX_HOME ?? "", platformFamily: "windows", platformOs: "windows", userAgent: "codex-cli/0.160.0" });
    } else if (message.method === "account/read") {
      respond(message.id, { account: { type: "chatgpt", planType: "pro" } });
    } else {
      process.stdout.write(JSON.stringify({ id: message.id, error: { code: -32000, message: "unsupported" } }) + "\n");
    }
  });
  lines.on("close", () => process.exit(0));
} else {
  process.stderr.write("unsupported fake codex invocation\n");
  process.exit(1);
}
`;

