// allow: SIZE_OK - one deterministic offline suite covering the wind high-pass filter, sustained
// speech barge-in guard, echo-tail grace, sequential speech drain queue, and CLI defaults through
// the real call controller, handoff, and fake-clock body endpoint.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { after, describe, it } from "node:test";
import { createClient } from "../src/adapters/body-endpoint/client.mjs";
import { FRAME_BYTES, PCM, rms } from "../src/core/pcm.mjs";
import { createHighPassFilter, NOISE_GUARD_DEFAULTS } from "../src/core/noise-guard.mjs";
import { createCodexDiscordCall } from "../src/front/codex-discord-call.mjs";
import { createSpeechDrainQueue, SPEECH_DRAIN_DEFAULTS } from "../src/front/speech-drain.mjs";
import { parseCodexDiscordArgs, resolveCallNoiseOptions } from "../src/cli/codex-discord.mjs";
import { createLiveHandoff } from "../bridge/live-handoff.mjs";
import { connectPlain, feedEvent, startFakeEndpoint, success } from "./support/fake-endpoint.mjs";

const OWNER = "682201334220324894";
const GUILD = "1471365369813008481";
const CHANNEL = "1471365370723176550";
const BODY_SESSION = "noise-cutoff-body";
const CLEANUPS = [];

after(async () => {
  for (const cleanup of CLEANUPS.splice(0).reverse()) await cleanup();
});

function fakeClock(startMs = 1_000) {
  let now = startMs;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const key = Symbol("timer");
      timers.set(key, { fn, at: now + Math.max(0, ms) });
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

const tick = () => new Promise((done) => setImmediate(done));

async function until(predicate, label, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not reached: ${label}`);
    await tick();
  }
}

/** Synthesize continuous-phase 20 ms 48 kHz stereo s16le sine frames. */
function sineFrames(freqHz, amplitude, count, { rightAmplitude = amplitude, dcOffset = 0 } = {}) {
  const samplesPerFrame = FRAME_BYTES / 4;
  const frames = [];
  for (let f = 0; f < count; f += 1) {
    const pcm = Buffer.alloc(FRAME_BYTES);
    for (let s = 0; s < samplesPerFrame; s += 1) {
      const n = f * samplesPerFrame + s;
      const phase = (2 * Math.PI * freqHz * n) / PCM.sampleRate;
      const left = Math.max(-32768, Math.min(32767, Math.round(dcOffset + amplitude * Math.sin(phase))));
      const right = Math.max(-32768, Math.min(32767, Math.round(dcOffset + rightAmplitude * Math.sin(phase))));
      pcm.writeInt16LE(left, s * 4);
      pcm.writeInt16LE(right, s * 4 + 2);
    }
    frames.push({ pcm, sampleRate: PCM.sampleRate, channels: PCM.channels, encoding: "s16le", sequence: f, timestamp: f * 20 });
  }
  return frames;
}

const silentFrame = (seq = 0) => ({
  pcm: Buffer.alloc(FRAME_BYTES),
  sampleRate: PCM.sampleRate,
  channels: PCM.channels,
  encoding: "s16le",
  sequence: seq,
  timestamp: seq * 20,
});

const frameText = (event) => event.content?.[0]?.text ?? "";
const created = (id, text) => ({ kind: "delegation.created", delegationItemId: id, text });

function fakeDuplex() {
  const bus = new EventEmitter();
  const calls = { stop: [], writes: [], close: 0 };
  const duplex = {
    session: { id: "discord-session-noise" },
    fault: null,
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    writePcm48(frame) { calls.writes.push(frame); return 1; },
    stopPlayback(gen) { calls.stop.push(gen); return true; },
    detachMedia() { return true; },
    async close() { calls.close += 1; },
  };
  return { duplex, calls, emit: (...args) => bus.emit(...args) };
}

function fakeRtc() {
  const bus = new EventEmitter();
  const calls = { sendEvent: [], sendAudio: [], flush: [], close: 0 };
  let closed = false;
  let generation = 1;
  const rtc = {
    ready: Promise.resolve({ sidecar: "ready" }),
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    get generation() { return generation; },
    get closed() { return closed; },
    async createOffer() { return { type: "offer", sdp: "offer-sdp" }; },
    async setAnswer() { return { accepted: true }; },
    async waitForConnected() { return { state: "connected", channel: "open" }; },
    async flushOutbound({ gen } = {}) {
      calls.flush.push(gen);
      generation = Math.max(generation, gen ?? generation + 1);
      return { gen: generation };
    },
    async sendEvent(event) { calls.sendEvent.push(event); return { ok: true }; },
    sendAudio(pcm) { calls.sendAudio.push(Buffer.from(pcm)); },
    async close() { calls.close += 1; closed = true; return { closed: true, code: "RTC_PEER_CLOSED" }; },
  };
  return { rtc, calls, emit: (...args) => bus.emit(...args) };
}

function fakeAppServer() {
  const bus = new EventEmitter();
  let turn = 0;
  const app = {
    closed: false,
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    async start() { return { userAgent: "codex-cli/0.172.0" }; },
    async startThread() { return { threadId: "thread-1" }; },
    async startRealtime(options) {
      await options.mediaReady("answer-sdp");
      return { answerSdp: "answer-sdp", threadId: "thread-1", realtimeSessionId: "rt-1" };
    },
    async confirmBackingGuard() {
      turn += 1;
      return { threadId: "thread-1", turnId: `backing-turn-${turn}`, status: "interrupted", items: 0, reused: false };
    },
    backingGuardState() {
      return { armed: true, unsafe: false, unsettled: false };
    },
    async close() { app.closed = true; bus.emit("closed"); },
  };
  return { app, emit: (...args) => bus.emit(...args) };
}

async function createControllableBody() {
  const state = { isStreaming: false, turn_epoch: 1, compacting: false, editor_has_draft: false, paused: false };
  const peers = new Set();
  const connections = [];
  const prompts = [];
  let visible = [];
  let seq = 0;

  const endpoint = await startFakeEndpoint({
    get_state: (command) => success(command, { ...state }),
    subscribe: (command, peer) => {
      peers.add(peer);
      return success(command, { cursor: 0 });
    },
    prompt: (command) => {
      prompts.push(command);
      state.isStreaming = true;
      state.turn_epoch += 1;
      return success(command, { disposition: "started" });
    },
    get_entries: (command) => {
      const end = command.before === undefined ? visible.length : Math.max(0, visible.findIndex((entry) => entry.id === command.before));
      const start = Math.max(0, end - command.tail);
      const page = visible.slice(start, end);
      const nextBefore = start > 0 ? visible[start].id : undefined;
      return success(command, { entries: page, hasMore: start > 0, ...(nextBefore === undefined ? {} : { next_before: nextBefore }) });
    },
  });

  function completeJob(index, answerText) {
    const cmd = prompts[index];
    assert.ok(cmd, `prompt ${index} has not been admitted yet`);
    const epoch = state.turn_epoch;
    state.isStreaming = false;
    visible = [
      { id: `adm-${cmd.clientMessageId}`, type: "custom", customType: "rpc_client_message_admission", data: { clientMessageId: cmd.clientMessageId } },
      { id: `usr-${cmd.clientMessageId}`, type: "message", message: { role: "user", content: [{ type: "text", text: cmd.message }], clientMessageId: cmd.clientMessageId } },
      { id: `ans-${cmd.clientMessageId}`, type: "message", message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: answerText }] } },
    ];
    seq += 1;
    for (const peer of peers) {
      peer.send(feedEvent(seq, "completion", { turn_epoch: epoch }));
    }
  }

  CLEANUPS.push(async () => {
    for (const conn of connections) conn.close();
    await endpoint.close();
  });

  return {
    prompts,
    completeJob,
    async connectBody({ bodySession } = {}) {
      const socket = await connectPlain(endpoint.path);
      const conn = {
        bodySession,
        client: createClient(socket, { timeoutMs: 2_000 }),
        socket,
        generation: Symbol("body-generation"),
        close: () => socket.destroy(),
      };
      connections.push(conn);
      return conn;
    },
  };
}

async function openCall({ clock = fakeClock(), callOptions = {}, timeouts = {}, withBody = false } = {}) {
  const duplex = fakeDuplex();
  const rtc = fakeRtc();
  const app = fakeAppServer();
  const body = withBody ? await createControllableBody() : null;
  let handoffBargeIns = 0;
  let live = null;
  const call = createCodexDiscordCall({
    call: {
      bodySession: BODY_SESSION,
      guildId: GUILD,
      channelId: CHANNEL,
      ownerId: OWNER,
      confirmChannelId: CHANNEL,
      ...callOptions,
    },
    adapters: {
      openDuplex: async () => duplex.duplex,
      createAppServer: () => app.app,
      createRtcClient: () => rtc.rtc,
      connectBody: body ? body.connectBody : async () => ({}),
      clock,
      handoffFactory: withBody
        ? (opts) => { live = createLiveHandoff(opts); return live; }
        : () => ({
          delegationCreated: async () => ({ disposition: "delivered" }),
          noteOwnerUtterance() {},
          noteBargeIn() { handoffBargeIns += 1; return { disposition: "barge_in_no_cancel", cancelled: false }; },
          snapshot() { return { queueDepth: 0, activeJob: null }; },
          close() {},
        }),
    },
    timeouts: { closeMs: 2_000, stateMs: 5_000, readyMs: 4_000, ...timeouts },
  });
  CLEANUPS.push(() => call.stop().catch(() => {}));
  await call.start();
  return { clock, duplex, rtc, app, body, call, live: () => live, handoffBargeIns: () => handoffBargeIns };
}

describe("wind high-pass filter (48 kHz 4th-order Butterworth)", () => {
  it("strongly attenuates sub-160 Hz wind rumble and DC while preserving speech-band frequencies and stereo isolation", () => {
    const cases = [
      { freqHz: 60, maxRatio: 0.03 },
      { freqHz: 80, maxRatio: 0.06 },
      { freqHz: 100, maxRatio: 0.13 },
    ];
    for (const { freqHz, maxRatio } of cases) {
      const hpf = createHighPassFilter({ cutoffHz: NOISE_GUARD_DEFAULTS.highPassCutoffHz });
      const frames = sineFrames(freqHz, 16_000, 15);
      let lastFilteredRms = 0;
      for (const frame of frames) {
        lastFilteredRms = hpf.processFrame(frame.pcm).rms;
      }
      const rawRms = rms(frames.at(-1));
      const ratio = lastFilteredRms / rawRms;
      assert.ok(ratio < maxRatio, `${freqHz} Hz ratio ${ratio.toFixed(4)} must stay below ${maxRatio}`);
    }

    for (const freqHz of [500, 1_000]) {
      const hpf = createHighPassFilter({ cutoffHz: NOISE_GUARD_DEFAULTS.highPassCutoffHz });
      const frames = sineFrames(freqHz, 12_000, 10);
      let lastFilteredRms = 0;
      for (const frame of frames) {
        lastFilteredRms = hpf.processFrame(frame.pcm).rms;
      }
      const rawRms = rms(frames.at(-1));
      const ratio = lastFilteredRms / rawRms;
      assert.ok(ratio > 0.97, `${freqHz} Hz speech band ratio ${ratio.toFixed(4)} must stay above 0.97`);
    }

    // DC rejection and stereo channel independence (Left signal must not bleed into Right).
    const hpfIso = createHighPassFilter({ cutoffHz: 175 });
    const leftOnly = sineFrames(500, 12_000, 8, { rightAmplitude: 0 });
    let lastOut = null;
    for (const frame of leftOnly) {
      lastOut = hpfIso.processFrame(frame.pcm).pcm;
    }
    let rightEnergy = 0;
    for (let offset = 0; offset < FRAME_BYTES; offset += 4) {
      rightEnergy += Math.abs(lastOut.readInt16LE(offset + 2));
    }
    assert.equal(rightEnergy, 0, "left-channel energy must never bleed into right channel");

    const hpfDc = createHighPassFilter({ cutoffHz: 175 });
    const dcFrames = sineFrames(0, 0, 15, { dcOffset: 14_000 });
    let dcOutRms = 1;
    for (const frame of dcFrames) {
      dcOutRms = hpfDc.processFrame(frame.pcm).rms;
    }
    assert.ok(dcOutRms < 0.001, `DC steady-state RMS ${dcOutRms} must converge near 0`);
  });
});

describe("sustained-speech barge-in guard and echo-tail grace", () => {
  it("ignores continuous 80 Hz wind rumble and transient 160 ms impulses, then cuts cleanly on 260 ms sustained speech", async () => {
    const h = await openCall({ callOptions: { noiseGuard: true } });
    h.rtc.emit("event", { kind: "turn.created", turnId: "turn-1" });
    h.rtc.emit("frame", silentFrame(0));
    assert.equal(h.call.snapshot().playback.active, true);

    // 500 ms (25 frames) of loud 80 Hz wind rumble (raw RMS ~0.30, far above raw 0.04).
    const wind = sineFrames(80, 14_000, 25);
    assert.ok(rms(wind.at(-1)) > 0.25, "test wind fixture must exceed raw BARGE_IN_RMS");
    for (const frame of wind) {
      h.duplex.emit("frames", [frame]);
      h.clock.advance(20);
    }
    await tick();
    assert.deepEqual(h.duplex.calls.stop, [], "sub-160 Hz wind rumble must not trigger barge-in");
    assert.equal(h.call.snapshot().stats.bargeIns, 0);

    // Two 160 ms (8-frame) wideband 500 Hz bursts separated by silence (< 260 ms sustained threshold).
    const burst = sineFrames(500, 10_000, 8);
    for (const frame of burst) {
      h.duplex.emit("frames", [frame]);
      h.clock.advance(20);
    }
    h.duplex.emit("frames", [silentFrame(99)]);
    h.clock.advance(20);
    for (const frame of burst) {
      h.duplex.emit("frames", [frame]);
      h.clock.advance(20);
    }
    await tick();
    assert.deepEqual(h.duplex.calls.stop, [], "short transient impulses below 260 ms must not trigger barge-in");

    // Reset with one silent frame, then deliver 12 frames (240 ms) -> still no cut; 13th frame (260 ms) -> cut!
    h.duplex.emit("frames", [silentFrame(100)]);
    h.clock.advance(20);
    const speech = sineFrames(500, 8_000, 13);
    for (let i = 0; i < 12; i += 1) {
      h.duplex.emit("frames", [speech[i]]);
      h.clock.advance(20);
    }
    await tick();
    assert.deepEqual(h.duplex.calls.stop, [], "240 ms speech must not trigger before 260 ms sustained gate");

    const cutEvent = new Promise((resolveCut) => {
      const off = h.call.on("barge-in", (event) => { off(); resolveCut(event); });
    });
    h.duplex.emit("frames", [speech[12]]);
    const cut = await cutEvent;
    assert.equal(cut.cut, true);
    assert.equal(cut.gen, 1);
    assert.deepEqual(h.duplex.calls.stop, [1]);
    assert.deepEqual(h.rtc.calls.flush, [2]);
    assert.equal(h.handoffBargeIns(), 1);
  });

  it("supports optional inbound wind filtering without breaking speech-band barge-in guard", async () => {
    const filteredCall = await openCall({ callOptions: { noiseGuard: { enabled: true, filterInboundAudio: true } } });
    const unfilteredCall = await openCall({ callOptions: { noiseGuard: { enabled: true, filterInboundAudio: false } } });
    const wind = sineFrames(80, 14_000, 15);
    for (const frame of wind) {
      filteredCall.duplex.emit("frames", [frame]);
      unfilteredCall.duplex.emit("frames", [frame]);
    }
    const lastSentFiltered = filteredCall.rtc.calls.sendAudio.at(-1);
    const lastSentRaw = unfilteredCall.rtc.calls.sendAudio.at(-1);
    assert.ok(rms({ pcm: lastSentFiltered }) < 0.025, "inbound wind filter must attenuate 80 Hz rumble before Realtime");
    assert.ok(lastSentRaw.equals(wind.at(-1).pcm), "filterInboundAudio:false must forward exact raw PCM bytes");
  });

  it("suppresses immediate post-playback residual audio for echoTailGraceMs (250 ms) after playbackDrained", async () => {
    const clock = fakeClock(1_000);
    const h = await openCall({ clock, callOptions: { noiseGuard: { enabled: true, echoTailGraceMs: 250, sustainedMs: 260 } } });
    h.rtc.emit("event", { kind: "turn.created", turnId: "turn-1" });
    h.rtc.emit("frame", silentFrame(0));

    // Playback gen 1 finishes draining at t = 1_000 -> echo-tail grace active until t = 1_250.
    h.duplex.emit("playbackDrained", { gen: 1 });
    assert.equal(h.call.snapshot().playback.active, false);

    // Turn 2 starts immediately at t = 1_020 while residual room echo hits the mic.
    clock.advance(20);
    h.rtc.emit("event", { kind: "turn.created", turnId: "turn-2" });
    h.rtc.emit("frame", silentFrame(1));
    assert.equal(h.call.snapshot().playback.activeGen, 2);

    // Stale playbackDrained for gen 1 must not clear active gen 2.
    h.duplex.emit("playbackDrained", { gen: 1 });
    assert.equal(h.call.snapshot().playback.active, true);
    assert.equal(h.call.snapshot().playback.activeGen, 2);

    // Feed 15 loud 500 Hz frames inside [1_020..1_240] (still < 1_250) -> all suppressed by echo-tail grace.
    const echoFrames = sineFrames(500, 10_000, 15);
    for (let i = 0; i < 15; i += 1) {
      h.duplex.emit("frames", [echoFrames[i]]);
      if (i < 11) clock.advance(20); // clock reaches 1_240 (< 1_250)
    }
    await tick();
    assert.deepEqual(h.duplex.calls.stop, [], "echo frames within 250 ms grace must never trigger barge-in");
    assert.equal(h.call.snapshot().noiseGuard.stats.echoGraceSuppressed, 15);

    // Advance past grace to t = 1_260 -> now 13 consecutive speech frames trigger barge-in on gen 2.
    clock.advance(20);
    const realSpeech = sineFrames(500, 10_000, 13);
    const cutEvent = new Promise((resolveCut) => {
      const off = h.call.on("barge-in", (event) => { off(); resolveCut(event); });
    });
    for (const frame of realSpeech) {
      h.duplex.emit("frames", [frame]);
      clock.advance(20);
    }
    const cut = await cutEvent;
    assert.equal(cut.cut, true);
    assert.equal(cut.gen, 2);
    assert.deepEqual(h.duplex.calls.stop, [2]);
  });
});

describe("sequential speech drain queue (prevent queue-advance cutoff)", () => {
  it("holds queued job running speech until prior completed answer playbackDrained without delaying body prompt", async () => {
    const clock = fakeClock(1_000);
    const h = await openCall({
      clock,
      withBody: true,
      callOptions: {
        noiseGuard: true,
        speechDrain: { enabled: true, startGraceMs: 2_000, drainTimeoutMs: 15_000 },
      },
    });
    const results = [];
    h.call.on("delegation-result", (r) => results.push(r));

    h.rtc.emit("event", created("job-1", "첫 번째 작업"));
    await until(() => h.body.prompts.length === 1, "job-1 prompt written");
    await until(() => h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "job-1" && frameText(e) === "이제 시작할게."), "job-1 running spoken");

    // Queue job-2 while job-1 is running.
    h.rtc.emit("event", created("job-2", "두 번째 작업"));
    await until(() => h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "job-2" && frameText(e).includes("끝나면 이어서")), "job-2 queued spoken");

    // Complete job-1 -> completed answer frame sent to Realtime; job-2 body prompt is admitted immediately!
    h.body.completeJob(0, "첫 번째 작업 완료했어.");
    await until(() => h.body.prompts.length === 2, "job-2 body prompt written immediately after job-1 completes");
    await until(() => h.call.snapshot().speechDrain.pendingWaiters === 1, "job-2 entered speech drain wait");

    // Job-2 "이제 시작할게." MUST NOT have been appended yet while waiting for job-1's answer playback.
    assert.equal(
      h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "job-2" && frameText(e) === "이제 시작할게."),
      false,
      "job-2 running speech must wait during start-grace before job-1 answer plays",
    );

    // 500 ms later (within 2_000 ms start-grace), Realtime starts playing job-1's completed answer (gen 1).
    clock.advance(500);
    h.rtc.emit("event", { kind: "turn.created", turnId: "answer-1" });
    h.rtc.emit("frame", silentFrame(0));
    await tick();

    // Advance 4_000 ms (past startGraceMs, still below drainTimeoutMs) while answer-1 is still playing.
    clock.advance(4_000);
    await tick();
    assert.equal(
      h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "job-2" && frameText(e) === "이제 시작할게."),
      false,
      "job-2 running speech must stay held while job-1 answer playback is active",
    );

    // Playback drains -> job-2 running speech is released immediately!
    h.duplex.emit("playbackDrained", { gen: 1 });
    await until(() => h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "job-2" && frameText(e) === "이제 시작할게."), "job-2 running spoken after playbackDrained");

    h.body.completeJob(1, "두 번째 작업 완료했어.");
    await until(() => results.some((r) => r.delegationItemId === "job-2" && r.disposition === "delivered"), "job-2 delivered");

    const texts = h.rtc.calls.sendEvent.map((e) => `${e.delegation_item_id}:${frameText(e)}`);
    const j1CompletedIdx = texts.findIndex((t) => t.startsWith("job-1:끝났어."));
    const j2RunningIdx = texts.findIndex((t) => t === "job-2:이제 시작할게.");
    assert.ok(j1CompletedIdx >= 0 && j2RunningIdx > j1CompletedIdx, "job-2 running speech must follow job-1 completed speech");
    assert.equal(h.call.snapshot().speechDrain.stats.drained, 1);
    assert.equal(h.call.snapshot().speechDrain.pendingWaiters, 0);
  });

  it("falls back cleanly on bounded drainTimeoutMs when playbackDrained never arrives", async () => {
    const clock = fakeClock(1_000);
    const h = await openCall({
      clock,
      withBody: true,
      callOptions: {
        speechDrain: { enabled: true, startGraceMs: 1_000, drainTimeoutMs: 4_000 },
      },
    });
    const results = [];
    h.call.on("delegation-result", (r) => results.push(r));

    h.rtc.emit("event", created("t-1", "작업 1"));
    await until(() => h.body.prompts.length === 1, "t-1 prompt");
    h.rtc.emit("event", created("t-2", "작업 2"));
    await until(() => h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "t-2"), "t-2 queued");

    // Start active playback for t-1 completion, then never emit playbackDrained.
    h.body.completeJob(0, "1번 끝");
    await until(() => h.body.prompts.length === 2, "t-2 prompt");
    await until(() => h.call.snapshot().speechDrain.pendingWaiters === 1, "t-2 entered speech drain wait");
    clock.advance(200);
    h.rtc.emit("event", { kind: "turn.created", turnId: "t-1-ans" });
    h.rtc.emit("frame", silentFrame(0));
    await tick();

    // Just before 4_000 ms total timeout -> still waiting.
    clock.advance(3_799);
    await tick();
    assert.equal(
      h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "t-2" && frameText(e) === "이제 시작할게."),
      false,
    );

    // Cross the bounded 4_000 ms timeout -> releases cleanly without hanging.
    clock.advance(1);
    await until(() => h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "t-2" && frameText(e) === "이제 시작할게."), "t-2 running spoken after bounded timeout");

    h.body.completeJob(1, "2번 끝");
    await until(() => results.some((r) => r.delegationItemId === "t-2" && r.disposition === "delivered"), "t-2 delivered");
    assert.equal(h.call.snapshot().speechDrain.stats.timeouts, 1);
    assert.equal(h.call.snapshot().speechDrain.pendingWaiters, 0);
  });

  it("wakes the drain waiter immediately on sustained user barge-in and closes cleanly without leaking timers", async () => {
    const clock = fakeClock(1_000);
    const h = await openCall({
      clock,
      withBody: true,
      callOptions: {
        noiseGuard: true,
        speechDrain: { enabled: true, startGraceMs: 2_000, drainTimeoutMs: 15_000 },
      },
    });
    h.rtc.emit("event", created("b-1", "작업 A"));
    await until(() => h.body.prompts.length === 1, "b-1 prompt");
    h.rtc.emit("event", created("b-2", "작업 B"));
    await until(() => h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "b-2"), "b-2 queued");

    h.body.completeJob(0, "작업 A 완료");
    await until(() => h.body.prompts.length === 2, "b-2 prompt");
    await until(() => h.call.snapshot().speechDrain.pendingWaiters === 1, "b-2 entered speech drain wait");
    clock.advance(300);
    h.rtc.emit("event", { kind: "turn.created", turnId: "b-1-ans" });
    h.rtc.emit("frame", silentFrame(0));
    await tick();

    // User barges in with sustained 500 Hz speech -> cuts gen 1 and unblocks b-2 immediately.
    const speech = sineFrames(500, 9_000, 13);
    for (const frame of speech) {
      h.duplex.emit("frames", [frame]);
      clock.advance(20);
    }
    await until(() => h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "b-2" && frameText(e) === "이제 시작할게."), "b-2 running released after real barge-in");
    assert.deepEqual(h.duplex.calls.stop, [1]);
    assert.equal(h.call.snapshot().speechDrain.stats.bargeIns, 1);

    // Now test clean close while waiting in drain queue: queue b-3, start playback, then stop() call.
    h.rtc.emit("event", created("b-3", "작업 C"));
    await until(() => h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "b-3"), "b-3 queued");
    h.body.completeJob(1, "작업 B 완료");
    await until(() => h.body.prompts.length === 3, "b-3 prompt");
    await until(() => h.call.snapshot().speechDrain.pendingWaiters === 1, "b-3 entered speech drain wait");

    await h.call.stop({ reason: "owner_stop" });
    assert.equal(h.call.snapshot().speechDrain.pendingWaiters, 0);
    assert.equal(
      h.rtc.calls.sendEvent.some((e) => e.delegation_item_id === "b-3" && frameText(e) === "이제 시작할게."),
      false,
      "closed call must not emit running speech after close",
    );
  });
});

describe("CLI driving noise-guard and speech-drain defaults", () => {
  it("enables wind HPF, sustained barge-in guard, and speech drain by default with explicit overrides", () => {
    const defaults = parseCodexDiscordArgs([]);
    assert.deepEqual(defaults.errors, []);
    assert.equal(defaults.options.noiseGuard, true);
    assert.equal(defaults.options.windFilter, true);
    assert.equal(defaults.options.windCutoffHz, NOISE_GUARD_DEFAULTS.highPassCutoffHz);
    assert.equal(defaults.options.bargeInRms, NOISE_GUARD_DEFAULTS.bargeInRms);
    assert.equal(defaults.options.bargeInSustainedMs, NOISE_GUARD_DEFAULTS.sustainedMs);
    assert.equal(defaults.options.echoTailGraceMs, NOISE_GUARD_DEFAULTS.echoTailGraceMs);
    assert.equal(defaults.options.speechDrain, true);
    assert.equal(defaults.options.playbackDrainTimeoutMs, SPEECH_DRAIN_DEFAULTS.drainTimeoutMs);
    assert.equal(defaults.options.playbackStartGraceMs, SPEECH_DRAIN_DEFAULTS.startGraceMs);

    const mappedDefault = resolveCallNoiseOptions(defaults.options);
    assert.equal(mappedDefault.noiseGuard.enabled, true);
    assert.equal(mappedDefault.noiseGuard.filterInboundAudio, true);
    assert.equal(mappedDefault.speechDrain.enabled, true);

    const custom = parseCodexDiscordArgs([
      "--no-wind-filter",
      "--wind-cutoff-hz", "165",
      "--barge-in-rms", "0.075",
      "--barge-in-sustained-ms", "300",
      "--echo-tail-grace-ms", "280",
      "--playback-drain-timeout-ms", "9000",
      "--playback-start-grace-ms", "1500",
    ]);
    assert.deepEqual(custom.errors, []);
    const mappedCustom = resolveCallNoiseOptions(custom.options);
    assert.deepEqual(mappedCustom.noiseGuard, {
      enabled: true,
      highPassCutoffHz: 165,
      bargeInRms: 0.075,
      sustainedMs: 300,
      echoTailGraceMs: 280,
      filterInboundAudio: false,
    });
    assert.deepEqual(mappedCustom.speechDrain, {
      enabled: true,
      startGraceMs: 1_500,
      drainTimeoutMs: 9_000,
    });

    const disabled = parseCodexDiscordArgs(["--no-noise-guard", "--no-speech-drain"]);
    assert.deepEqual(disabled.errors, []);
    assert.deepEqual(resolveCallNoiseOptions(disabled.options), {
      noiseGuard: { enabled: false },
      speechDrain: { enabled: false },
    });

    const invalid = parseCodexDiscordArgs([
      "--wind-cutoff-hz", "30000",
      "--barge-in-rms", "1.5",
      "--barge-in-sustained-ms", "-10",
      "--playback-drain-timeout-ms", "0",
    ]);
    assert.equal(invalid.errors.length, 4);
    assert.ok(invalid.errors.every((e) => e.code === "CLI_INVALID_VALUE"));
  });
});

describe("speech drain reconnect resetPlayback", () => {
  const makeQueue = () => {
    const clock = fakeClock(1_000);
    const queue = createSpeechDrainQueue({
      clock,
      config: { enabled: true, startGraceMs: 2_000, drainTimeoutMs: 15_000 },
    });
    return { clock, queue };
  };

  it("settles active drain waiters as reconnecting mid-drain and lets a new generation drain", async () => {
    const { clock, queue } = makeQueue();
    queue.notePlaybackStarted(1);
    const pending = queue.waitForDrain();
    assert.equal(queue.snapshot().pendingWaiters, 1);

    queue.resetPlayback();
    assert.deepEqual(await pending, { waited: true, reason: "reconnecting", gen: 1 });
    assert.equal(queue.snapshot().playbackActive, false);
    assert.equal(queue.snapshot().activeGen, null);
    assert.equal(queue.snapshot().pendingWaiters, 0);
    assert.equal(queue.snapshot().stats.reconnectResets, 1);
    assert.equal(clock.pending(), 0, "resetPlayback must clear waiter timers");

    clock.advance(20_000);
    assert.equal(queue.snapshot().stats.timeouts, 0, "cleared timers must never fire");

    queue.notePlaybackStarted(2);
    const next = queue.waitForDrain();
    assert.equal(queue.snapshot().pendingWaiters, 1);
    assert.equal(queue.notePlaybackDrained(2), true);
    assert.deepEqual(await next, { waited: true, reason: "drained", gen: 2 });
    assert.equal(queue.snapshot().stats.drained, 1);
  });

  it("settles start-grace waiters as reconnecting and clears their grace timer", async () => {
    const { clock, queue } = makeQueue();
    const grace = queue.waitForDrain({ expectPlayback: true, completedAt: clock.now() });
    assert.equal(queue.snapshot().pendingWaiters, 1);
    queue.resetPlayback();
    assert.deepEqual(await grace, { waited: true, reason: "reconnecting", gen: null });
    assert.equal(clock.pending(), 0);
    clock.advance(2_500);
    assert.equal(queue.snapshot().stats.noPlaybackStarted, 0, "cleared grace timer must never fire");
    assert.equal(queue.snapshot().stats.reconnectResets, 1);
  });

  it("repeated idle resets are safe and close() still settles waiters as closed", async () => {
    const { clock, queue } = makeQueue();
    queue.resetPlayback();
    queue.resetPlayback();
    assert.equal(queue.snapshot().stats.reconnectResets, 2);
    assert.equal(queue.snapshot().pendingWaiters, 0);

    queue.notePlaybackStarted(3);
    const cut = queue.waitForDrain();
    queue.resetPlayback();
    assert.deepEqual(await cut, { waited: true, reason: "reconnecting", gen: 3 });

    queue.notePlaybackStarted(4);
    const closedWaiter = queue.waitForDrain();
    queue.close();
    assert.deepEqual(await closedWaiter, { waited: true, reason: "closed", gen: null });
    assert.equal(clock.pending(), 0);
    assert.equal(queue.snapshot().stats.closed, 1);
    assert.equal(queue.snapshot().stats.reconnectResets, 3);
  });
});
