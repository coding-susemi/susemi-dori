// allow: SIZE_OK - one fake harness drives the whole failure matrix (quota, 429, user text,
// LIVE_UNSAFE, privacy, teardown proof, GPU block) required by this unit's acceptance criteria.
// Failure-path tests for the Korean Realtime V3 call (plan Todo 6): the LIVE_SIN_QUOTA sticky
// local switch, teardown proof, generic-429/user-speech/LIVE_UNSAFE refusal, GPU-blocked zero
// model loads, and a third-party privacy fault with no fallback. All adapters are fakes; nothing
// touches Discord, OpenAI, the body, WMI, or a GPU.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { FRAME_BYTES } from "../src/core/pcm.mjs";
import { createCodexDiscordCall } from "../src/front/codex-discord-call.mjs";

const VOICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BODY = "body-session-1";
const GUILD = "guild-1";
const CHANNEL = "voice-channel-1";
const OWNER = "owner-1";
const CONFIRM = "confirm-channel-1";
const BOT = "bot-1";

function pcmFrame(value) {
  const pcm = Buffer.alloc(FRAME_BYTES);
  for (let index = 0; index < pcm.length; index += 2) pcm.writeInt16LE(value, index);
  return { pcm, sampleRate: 48_000, channels: 2, encoding: "s16le" };
}

function makeVoiceDir(config = null) {
  const dir = mkdtempSync(join(tmpdir(), "codex-live-fallback-"));
  mkdirSync(join(dir, "models"), { recursive: true });
  if (config !== null) {
    writeFileSync(join(dir, "models", "tts-default-engine.json"), `${JSON.stringify(config)}\n`);
  }
  return dir;
}

function onceEvent(call, event, predicate = () => true) {
  return new Promise((resolveEvent) => {
    const off = call.on(event, (value) => {
      if (!predicate(value)) return;
      off();
      resolveEvent(value);
    });
  });
}

function fakeDuplex(order, fault = null) {
  const bus = new EventEmitter();
  const calls = { open: null, stop: [], detach: 0, close: 0 };
  const duplex = {
    session: { id: "discord-session-1" },
    get fault() {
      return fault;
    },
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    writePcm48() {
      return 1;
    },
    stopPlayback(gen) {
      calls.stop.push(gen);
      order.push("duplex.stopPlayback");
      return true;
    },
    detachMedia() {
      calls.detach += 1;
      order.push("duplex.detachMedia");
      return true;
    },
    async close() {
      calls.close += 1;
      order.push("duplex.close");
    },
  };
  return { duplex, calls, emit: (...args) => bus.emit(...args) };
}

function fakeRtc(order, closeMode) {
  const bus = new EventEmitter();
  const calls = { createOffer: 0, setAnswer: [], waitForConnected: 0, flush: [], close: 0, sendEvent: [], sendAudio: [] };
  let closed = false;
  let generation = 1;
  const rtc = {
    ready: Promise.resolve({ sidecar: "ready" }),
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    get generation() {
      return generation;
    },
    get closed() {
      return closed;
    },
    async createOffer() {
      calls.createOffer += 1;
      return { type: "offer", sdp: "offer-sdp" };
    },
    async setAnswer(answer) {
      calls.setAnswer.push(answer);
      return { accepted: true };
    },
    async waitForConnected() {
      calls.waitForConnected += 1;
      return { state: "connected", channel: "open" };
    },
    async flushOutbound({ gen } = {}) {
      calls.flush.push(gen);
      generation = Math.max(generation, gen ?? generation + 1);
      return { gen: generation };
    },
    async sendEvent(event) {
      calls.sendEvent.push(event);
      return { ok: true };
    },
    sendAudio(pcm) {
      calls.sendAudio.push(Buffer.from(pcm));
    },
    async close() {
      calls.close += 1;
      order.push("rtc.close");
      if (closeMode === "hang") return new Promise(() => {});
      if (closeMode === "verified") {
        closed = true;
        return { closed: true, code: "RTC_PEER_CLOSED" };
      }
      return {};
    },
  };
  return { rtc, calls, emit: (...args) => bus.emit(...args) };
}

function fakeAppServer(order, closeMode, startRealtimeImpl) {
  const bus = new EventEmitter();
  const calls = { start: 0, startThread: 0, startRealtime: 0, close: 0, confirmBackingGuard: 0, params: null };
  const app = {
    closed: false,
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    async start() {
      calls.start += 1;
      return { userAgent: "codex/0.160.0" };
    },
    async startThread() {
      calls.startThread += 1;
      return { threadId: "thread-1" };
    },
    async startRealtime(options) {
      calls.startRealtime += 1;
      calls.params = options;
      if (startRealtimeImpl !== undefined) return startRealtimeImpl(options);
      await options.mediaReady("answer-sdp");
      return { answerSdp: "answer-sdp", threadId: "thread-1", realtimeSessionId: "rt-1" };
    },
    async confirmBackingGuard() {
      // Minimal broker settlement stub: each delegation gets a fresh turn id so the quota
      // tests exercise fallback semantics, not the orchestrator's stale-settlement refusal.
      calls.confirmBackingGuard += 1;
      return { threadId: "thread-1", turnId: `turn-fallback-${calls.confirmBackingGuard}`, status: "interrupted", items: 0 };
    },
    async close() {
      calls.close += 1;
      order.push("appServer.close");
      if (closeMode === "verified") app.closed = true;
      bus.emit("closed");
    },
  };
  return { app, calls, emit: (...args) => bus.emit(...args) };
}

function fakeHandoff(order) {
  const calls = { options: null, created: [], close: 0, bargeIn: 0, cancel: 0, settleUnsafe: 0, settleUnsafeArgs: null };
  const held = new Map();
  const factory = (options) => {
    calls.options = options;
    const api = {
      delegationCreated(created, context) {
        calls.created.push({ created, context });
        if (created.delegationItemId === "d-held") {
          let resolveHeld;
          const promise = new Promise((resolvePromise) => {
            resolveHeld = resolvePromise;
          });
          held.set(created.delegationItemId, { promise, resolveHeld, context });
          return promise;
        }
        return Promise.resolve({ disposition: "delivered", clientMessageId: "voice-msg-1" });
      },
      noteOwnerUtterance() {},
      noteBargeIn() {
        calls.bargeIn += 1;
        return { disposition: "barge_in_no_cancel", cancelled: false };
      },
      async steer() {
        return { disposition: "steer_refused" };
      },
      async cancel() {
        calls.cancel += 1;
        return { disposition: "cancel_refused" };
      },
      async settleUnsafe({ code = "HANDOFF_UNSAFE", reason } = {}) {
        calls.settleUnsafe += 1;
        calls.settleUnsafeArgs = { code, ...(reason === undefined ? {} : { reason }) };
        order.push("handoff.settleUnsafe");
        for (const [id, entry] of held) {
          entry.resolveHeld({
            disposition: "closed",
            code,
            ...(reason === undefined ? {} : { reason }),
            callEpoch: entry.context.callEpoch,
            delegationItemId: id,
          });
        }
        held.clear();
      },
      snapshot() {
        return {
          queueDepth: 0,
          activeJob: null,
          statuses: {},
          lastStatus: null,
          settleUnsafe: (input) => api.settleUnsafe(input),
        };
      },
      close() {
        calls.close += 1;
        order.push("handoff.close");
        for (const [id, entry] of held) {
          entry.resolveHeld({
            disposition: "closed",
            callEpoch: entry.context.callEpoch,
            delegationItemId: id,
          });
        }
        held.clear();
      },
    };
    return api;
  };
  return { factory, calls };
}

function fakeStack({ verdict, order }) {
  const calls = { ensure: 0, touchStt: 0, touchTts: 0, transcribe: 0, synthesize: 0, close: 0 };
  const stack = {
    guard: {
      async ensureCanLoad() {
        calls.ensure += 1;
        return verdict;
      },
      markActivity() {},
      getState() {
        return { loaded: false };
      },
    },
    stt: {
      async transcribeWav() {
        calls.transcribe += 1;
        return { text: "테스트 발화" };
      },
      async close() {},
    },
    tts: {
      async synthesize() {
        calls.synthesize += 1;
        return { wavPath: "reply.wav" };
      },
      async close() {},
      getEngineInfo() {
        return { engine: "cosyvoice3", usesGpu: true };
      },
    },
    touchStt() {
      calls.touchStt += 1;
    },
    touchTts() {
      calls.touchTts += 1;
    },
    async close() {
      calls.close += 1;
      order.push("stack.close");
    },
  };
  return { stack, calls };
}

function harness({
  voiceDir,
  engine = null,
  style = null,
  verdict = { allowed: true },
  closeMode = { rtc: "verified", app: "verified" },
  closeMs = 1_000,
  startRealtimeImpl,
  duplexFault = null,
} = {}) {
  const order = [];
  const duplex = fakeDuplex(order, duplexFault);
  const rtc = fakeRtc(order, closeMode.rtc);
  const app = fakeAppServer(order, closeMode.app, startRealtimeImpl);
  const handoff = fakeHandoff(order);
  const stack = fakeStack({ verdict, order });
  const calls = {
    stack: 0,
    run: 0,
    tone: 0,
    notice: 0,
    stackOptions: null,
    runOptions: null,
    runDeps: null,
    tonePayload: null,
    noticePayload: null,
  };
  const call = createCodexDiscordCall({
    call: {
      bodySession: BODY,
      guildId: GUILD,
      channelId: CHANNEL,
      ownerId: OWNER,
      confirmChannelId: CONFIRM,
      voice: "marin",
      codexAgentModel: "gpt-5.1-codex",
    },
    adapters: {
      openDuplex: async (target) => {
        duplex.calls.open = target;
        return duplex.duplex;
      },
      createAppServer: () => app.app,
      createRtcClient: () => rtc.rtc,
      handoffFactory: handoff.factory,
      connectBody: async () => ({ client: {}, socket: {}, generation: Symbol("body") }),
      createStack: async ({ options }) => {
        calls.stack += 1;
        calls.stackOptions = options;
        order.push("stack.create");
        return stack.stack;
      },
      runLocalPipeline: async ({ options, deps }) => {
        calls.run += 1;
        calls.runOptions = options;
        calls.runDeps = deps;
        order.push("local.run");
        return { status: "OK", code: null, playback: { playbackDurationMs: 1_200 } };
      },
      playTestTone: async (payload) => {
        calls.tone += 1;
        calls.tonePayload = payload;
        order.push("playTestTone");
      },
      postNotice: async (payload) => {
        calls.notice += 1;
        calls.noticePayload = payload;
        order.push("postNotice");
      },
      localIo: {
        botId: BOT,
        captureInput: async () => ({ wavPath: "capture.wav" }),
        postPrompt: async () => ({ posted: true }),
        awaitConfirmation: async () => ({ content: "확인" }),
        sendToBody: async () => ({ answer: "본문 답" }),
        playReply: async () => ({ verified: true, playbackDurationMs: 1_200 }),
      },
      replyWavPath: join(VOICE_ROOT, "e2e", "out", "test-local-reply.wav"),
    },
    fallback: { voiceDir, engine, style, env: {} },
    timeouts: { closeMs, stateMs: 2_000, readyMs: 2_000 },
  });
  return { call, duplex, rtc, app, handoff, stack, calls, order };
}

async function startLive(h) {
  const summary = await h.call.start();
  assert.equal(summary.state, "LIVE");
  return summary;
}

function triggerQuota(h) {
  h.app.emit("realtime-error", {
    error: { code: "LIVE_SIN_QUOTA", message: "usage limit reached for the realtime lane" },
  });
}

describe("sticky local fallback", () => {
  it("switches once after a trusted LIVE_SIN_QUOTA, only after verified teardown", async () => {
    const voiceDir = makeVoiceDir({ engine: "supertonic3", voiceStyle: "F3", confirmedByOwnerAt: "2026-11-25" });
    try {
      const h = harness({ voiceDir });
      const states = [];
      h.call.on("state", (event) => states.push(event.to));
      await startLive(h);
      h.rtc.emit("event", { kind: "turn.created", turnId: "turn-1" });
      h.rtc.emit("frame", pcmFrame(0));
      const activeGen = h.call.snapshot().playback.activeGen;

      const delivered = onceEvent(h.call, "delegation-result", (result) => result.disposition === "delivered");
      h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "d-delivered", text: "상태 확인" });
      assert.equal((await delivered).clientMessageId, "voice-msg-1");
      const closedSettlement = onceEvent(h.call, "delegation-result", (result) => result.disposition === "closed");
      h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "d-held", text: "오래 걸리는 작업" });
      await new Promise(setImmediate);
      assert.equal(h.handoff.calls.created.length, 2);

      const local = h.call.waitForState("LOCAL");
      triggerQuota(h);
      const summary = await local;
      const settlement = await closedSettlement;

      assert.equal(summary.state, "LOCAL");
      assert.deepEqual(states, ["LIVE_STARTING", "LIVE", "SWITCHING", "LOCAL"]);
      assert.equal(settlement.disposition, "closed");
      assert.equal(settlement.delegationItemId, "d-held");
      assert.ok(h.duplex.calls.stop.includes(activeGen));
      assert.equal(h.duplex.calls.detach, 1);
      assert.equal(h.duplex.calls.close, 0);
      assert.equal(h.stack.calls.ensure, 1);
      assert.equal(h.calls.stackOptions.ttsEngine, "supertonic3");
      assert.equal(h.calls.stackOptions.ttsVoiceStyle, "F3");
      assert.equal(h.calls.run, 1);
      assert.equal(h.calls.runOptions.ttsEngine, "supertonic3");
      assert.equal(typeof h.calls.runDeps.ensureGpu, "function");
      assert.equal(typeof h.calls.runDeps.transcribe, "function");
      assert.equal(summary.engine.engine, "supertonic3");
      assert.equal(summary.engine.voiceStyle, "F3");
      assert.equal(summary.localRunCount, 1);

      const order = h.order;
      assert.ok(order.indexOf("duplex.stopPlayback") < order.indexOf("rtc.close"));
      assert.ok(order.indexOf("handoff.close") < order.indexOf("rtc.close"));
      assert.ok(order.indexOf("rtc.close") < order.indexOf("appServer.close"));
      assert.ok(order.indexOf("appServer.close") < order.indexOf("duplex.detachMedia"));
      assert.ok(order.indexOf("duplex.detachMedia") < order.indexOf("stack.create"));
      assert.ok(order.indexOf("stack.create") < order.indexOf("local.run"));

      const settled = h.call.snapshot();
      assert.deepEqual(settled.stats.submittedClientMessageIds, ["voice-msg-1"]);
      assert.equal(settled.stats.resubmissions, 0);

      // A late SDP, a late duplicate delegation, and a second quota cannot re-open or re-run.
      h.app.emit("realtime-open", { threadId: "late-thread", realtimeSessionId: "late-rt" });
      h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "d-delivered", text: "상태 확인" });
      triggerQuota(h);
      await new Promise(setImmediate);
      assert.equal(h.call.state, "LOCAL");
      assert.equal(h.calls.run, 1);
      assert.equal(h.calls.stack, 1);
      assert.equal(h.handoff.calls.created.length, 2);
      assert.equal(h.handoff.calls.close, 1);
      assert.equal(h.call.snapshot().stats.resubmissions, 0);

      await h.call.stop();
      assert.equal(h.duplex.calls.close, 1);
      assert.equal(h.stack.calls.close, 1);
    } finally {
      rmSync(voiceDir, { recursive: true, force: true });
    }
  });

  it("ignores a startRealtime rejection and a late LIVE_UNSAFE after the local switch", async () => {
    const voiceDir = makeVoiceDir();
    try {
      let rejectStart;
      const pending = new Promise((_resolve, reject) => {
        rejectStart = reject;
      });
      const h = harness({ voiceDir, startRealtimeImpl: async () => pending });
      const startPromise = h.call.start();
      await new Promise(setImmediate);
      const local = h.call.waitForState("LOCAL");
      triggerQuota(h);
      await local;
      rejectStart(Object.assign(new Error("late realtime start failure"), { code: "LIVE_START_FAILED" }));
      const summary = await startPromise;
      assert.equal(summary.state, "LOCAL");
      assert.equal(h.calls.run, 1);
      assert.equal(h.calls.stack, 1);
      h.app.emit("unsafe", { code: "LIVE_UNSAFE", message: "late backing-thread fault" });
      h.app.emit("realtime-error", { error: { code: "LIVE_UNSAFE", message: "late realtime fault" } });
      await new Promise(setImmediate);
      assert.equal(h.call.state, "LOCAL");
      await h.call.stop();
    } finally {
      rmSync(voiceDir, { recursive: true, force: true });
    }
  });

  it("falls back when the rtc lane closes unexpectedly", async () => {
    const voiceDir = makeVoiceDir();
    try {
      const h = harness({ voiceDir });
      await startLive(h);
      const local = h.call.waitForState("LOCAL");
      h.rtc.emit("closed");
      const summary = await local;
      assert.equal(summary.state, "LOCAL");
      assert.equal(h.calls.run, 1);
      assert.equal(h.calls.stack, 1);
      await h.call.stop();
    } finally {
      rmSync(voiceDir, { recursive: true, force: true });
    }
  });

  it("keeps an explicit fallback engine override over the owner-confirmed default", async () => {
    const voiceDir = makeVoiceDir({ engine: "supertonic3", voiceStyle: "F3" });
    try {
      const h = harness({ voiceDir, engine: "cosyvoice3", style: "F1" });
      await startLive(h);
      const local = h.call.waitForState("LOCAL");
      triggerQuota(h);
      const summary = await local;
      assert.equal(summary.engine.engine, "cosyvoice3");
      assert.equal(summary.engine.voiceStyle, "F1");
      assert.equal(h.calls.stackOptions.ttsEngine, "cosyvoice3");
      assert.equal(h.calls.stackOptions.ttsVoiceStyle, "F1");
      await h.call.stop();
    } finally {
      rmSync(voiceDir, { recursive: true, force: true });
    }
  });
});

describe("no-fallback guards", () => {
  it("does not fall back on a generic HTTP 429", async () => {
    let h;
    h = harness({
      startRealtimeImpl: async () => {
        // Production ordering: aborting a failed realtime start exits the app-server and can
        // close the rtc lane before the 429 rejection reaches the orchestrator.
        h.app.emit("realtime-closed", { reason: "realtime start failed" });
        h.app.emit("exit", { error: { code: "LIVE_UNAVAILABLE", message: "codex app-server exited" } });
        h.rtc.emit("closed");
        const error = new Error("thread/realtime/start failed: HTTP 429");
        error.code = "LIVE_START_FAILED";
        throw error;
      },
    });
    const summary = await h.call.start();
    assert.equal(summary.state, "CLOSED");
    assert.equal(summary.code, "LIVE_START_FAILED");
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
    assert.equal(h.duplex.calls.detach, 0);
    assert.equal(h.duplex.calls.close, 1);
    assert.equal(h.rtc.calls.close, 1);
    assert.equal(h.app.calls.close, 1);
  });

  it("does not treat the owner saying SIN quota as a quota diagnostic", async () => {
    const h = harness();
    await startLive(h);
    h.rtc.emit("event", { kind: "input_transcript.added", text: "SIN quota" });
    await new Promise(setImmediate);
    assert.equal(h.call.state, "LIVE");
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
    assert.equal(h.handoff.calls.close, 0);
  });

  it("closes on a DAVE fault discovered while opening the voice room", async () => {
    const h = harness({ duplexFault: { code: "DAVE_DECRYPT_BLOCKED", reason: "DAVE_SESSION_NOT_READY" } });
    const summary = await h.call.start();
    assert.equal(summary.state, "CLOSED");
    assert.equal(summary.code, "DAVE_DECRYPT_BLOCKED");
    assert.equal(h.app.calls.start, 0);
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
    assert.equal(h.duplex.calls.close, 1);
  });

  it("closes immediately on LIVE_UNSAFE with no local fallback", async () => {
    const h = harness();
    await startLive(h);
    const settled = onceEvent(h.call, "delegation-result", (result) => result.disposition === "closed");
    h.rtc.emit("event", { kind: "delegation.created", delegationItemId: "d-held", text: "오래 걸리는 작업" });
    await new Promise(setImmediate);
    assert.equal(h.handoff.calls.created.length, 1);
    const closed = h.call.waitForState("CLOSED");
    h.app.emit("unsafe", { code: "LIVE_UNSAFE", message: "backing thread requested commandExecution" });
    const summary = await closed;
    const closedResult = await settled;
    assert.equal(summary.code, "LIVE_UNSAFE");
    assert.equal(summary.state, "CLOSED");
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
    assert.equal(h.duplex.calls.detach, 0);
    assert.equal(h.handoff.calls.settleUnsafe, 1, "the unsafe handler skipped settleUnsafe");
    assert.deepEqual(h.handoff.calls.settleUnsafeArgs, { code: "LIVE_UNSAFE", reason: "backing thread requested commandExecution" });
    assert.ok(
      h.order.indexOf("handoff.settleUnsafe") < h.order.indexOf("handoff.close"),
      "handoff.close ran before settleUnsafe",
    );
    assert.equal(closedResult.disposition, "closed");
  });

  it("closes immediately when a third party occupies the voice room", async () => {
    const h = harness();
    await startLive(h);
    const closed = h.call.waitForState("CLOSED");
    h.duplex.emit("fault", {
      code: "PRIVACY_GATE_VIOLATION",
      reason: "ROOM_NOT_EXCLUSIVE",
      detail: { memberId: "third-party" },
    });
    const summary = await closed;
    assert.equal(summary.state, "CLOSED");
    assert.equal(summary.code, "PRIVACY_GATE_VIOLATION");
    assert.equal(summary.reason, "ROOM_NOT_EXCLUSIVE");
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
    assert.equal(h.duplex.calls.detach, 0);
    assert.equal(h.call.fallbackLatched, false);
  });
});

describe("teardown proof and GPU protection", () => {
  it("refuses the local switch when an unverified rtc close reports success", async () => {
    const h = harness({ closeMode: { rtc: "unverified", app: "verified" } });
    await startLive(h);
    const closed = h.call.waitForState("CLOSED");
    triggerQuota(h);
    const summary = await closed;
    assert.equal(summary.state, "CLOSED");
    assert.equal(summary.code, "CALL_TEARDOWN_UNVERIFIED");
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
    assert.equal(h.duplex.calls.detach, 0);
  });

  it("refuses the local switch when the app-server close is only a misleading success", async () => {
    const h = harness({ closeMode: { rtc: "verified", app: "unverified" } });
    await startLive(h);
    const closed = h.call.waitForState("CLOSED");
    triggerQuota(h);
    const summary = await closed;
    assert.equal(summary.code, "CALL_TEARDOWN_UNVERIFIED");
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
  });

  it("refuses the local switch when rtcClient.close() hangs", async () => {
    const h = harness({ closeMode: { rtc: "hang", app: "verified" }, closeMs: 50 });
    await startLive(h);
    const closed = h.call.waitForState("CLOSED");
    triggerQuota(h);
    const summary = await closed;
    assert.equal(summary.code, "CALL_TEARDOWN_UNVERIFIED");
    assert.equal(h.calls.stack, 0);
    assert.equal(h.calls.run, 0);
  });

  it("loads no STT/TTS model when the GPU guard reports GPU_BUSY_GAME_ACTIVE", async () => {
    const voiceDir = makeVoiceDir({ engine: "supertonic3", voiceStyle: "F3" });
    try {
      const h = harness({
        voiceDir,
        verdict: { allowed: false, code: "GPU_BUSY_GAME_ACTIVE", notice: "게임 실행 중 GPU 절전" },
      });
      await startLive(h);
      const local = h.call.waitForState("LOCAL");
      triggerQuota(h);
      const summary = await local;
      assert.equal(summary.state, "LOCAL");
      assert.equal(summary.degraded.code, "GPU_BUSY_GAME_ACTIVE");
      assert.equal(h.stack.calls.ensure, 1);
      assert.equal(h.stack.calls.touchStt, 0);
      assert.equal(h.stack.calls.touchTts, 0);
      assert.equal(h.stack.calls.transcribe, 0);
      assert.equal(h.stack.calls.synthesize, 0);
      assert.equal(h.calls.run, 0);
      assert.equal(h.calls.tone, 1);
      assert.equal(h.calls.notice, 1);
      assert.equal(h.calls.tonePayload.code, "GPU_BUSY_GAME_ACTIVE");
      assert.equal(h.calls.noticePayload.code, "GPU_BUSY_GAME_ACTIVE");
      assert.equal(h.calls.noticePayload.channelId, CONFIRM);
      assert.equal(h.calls.stackOptions.ttsEngine, "supertonic3");
      await h.call.stop();
    } finally {
      rmSync(voiceDir, { recursive: true, force: true });
    }
  });
});
