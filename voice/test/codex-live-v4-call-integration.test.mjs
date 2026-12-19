// allow: SIZE_OK — offline integration suite for Todo 11 covering P3 neural VAD/soft-gate/schema
// wiring and P4 beforeSpeak/voice-filter/typing-mute/reportLaneProgress plus teardown invariants.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { FRAME_BYTES, FRAME_MS, rms } from "../src/core/pcm.mjs";
import { analyzeRealtimeSchema } from "../src/adapters/codex-live/preflight.mjs";
import { createLiveHandoff } from "../bridge/live-handoff.mjs";
import { createCodexDiscordCall } from "../src/front/codex-discord-call.mjs";
import { SECRET_NOTICE } from "../src/front/voice-filter.mjs";

const BODY = "body-v4-int";
const GUILD = "guild-v4";
const CHANNEL = "voice-ch-v4";
const OWNER = "owner-v4";
const CONFIRM = "confirm-ch-v4";
const OTHER_USER = "other-user-v4";
const OTHER_CH = "other-ch-v4";

function toneFrame(freqHz, amplitude) {
  const pcm = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES / 4; i += 1) {
    const s = Math.round(Math.sin((2 * Math.PI * freqHz * i) / 48_000) * amplitude);
    pcm.writeInt16LE(s, i * 4);
    pcm.writeInt16LE(s, i * 4 + 2);
  }
  return { pcm, sampleRate: 48_000, channels: 2, encoding: "s16le" };
}

function makeFakeClock() {
  let idSeq = 0;
  const clock = {
    t: 0,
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

async function flush(turns = 12) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

async function waitUntil(pred, label, { clock = null, stepMs = 0, limit = 80 } = {}) {
  for (let i = 0; i < limit; i += 1) {
    if (pred()) return;
    await flush(4);
    if (pred()) return;
    if (clock && stepMs > 0) clock.advance(stepMs);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function makeFakeBody() {
  const prompts = [];
  const entries = [];
  const listeners = new Set();
  const byCid = new Map();
  let streaming = false;
  let turnEpoch = 0;
  let seq = 0;
  const client = {
    async request(type, params = {}) {
      if (type === "get_state") {
        return { isStreaming: streaming, turn_epoch: turnEpoch, compacting: false, editor_has_draft: false, paused: false };
      }
      if (type === "subscribe") return { cursor: seq };
      if (type === "prompt") {
        const cid = params.clientMessageId;
        prompts.push({ text: params.message ?? "", clientMessageId: cid });
        streaming = true;
        turnEpoch += 1;
        byCid.set(cid, { turnEpoch });
        entries.push(
          { id: `adm-${cid}`, type: "custom", customType: "rpc_client_message_admission", data: { clientMessageId: cid } },
          { id: `usr-${cid}`, type: "message", message: { role: "user", content: [{ type: "text", text: params.message ?? "" }], clientMessageId: cid } },
        );
        return { disposition: "started", replayed: false };
      }
      if (type === "get_entries") return { entries: entries.slice(-(params.tail ?? entries.length)), hasMore: false };
      return { ok: true };
    },
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    close() { listeners.clear(); },
  };
  return {
    prompts,
    finish(cid, text) {
      entries.push({ id: `ans-${cid}`, type: "message", message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text }] } });
      streaming = false;
      seq += 1;
      for (const fn of [...listeners]) {
        fn({ type: "session_control_event", seq, kind: "completion", data: { turn_epoch: byCid.get(cid).turnEpoch } });
      }
    },
    connectBody: async () => ({ client, close: () => client.close() }),
  };
}

function makeDuplex({ waitForRecovery } = {}) {
  const bus = new EventEmitter();
  const discordClient = new EventEmitter();
  const calls = { stop: [], close: 0, detach: 0 };
  const duplex = {
    session: { id: "ds-v4", connection: { id: "conn-1" }, client: discordClient },
    get fault() { return null; },
    on: (...a) => bus.on(...a),
    off: (...a) => bus.off(...a),
    checkGates: () => null,
    writePcm48: () => 1,
    stopPlayback: (g) => { calls.stop.push(g); return true; },
    finishPlayback: () => true,
    waitForRecovery: (o) => (waitForRecovery ? waitForRecovery(o) : Promise.resolve({ ok: true })),
    detachMedia: () => { calls.detach += 1; return true; },
    close: async () => { calls.close += 1; },
  };
  return { duplex, discordClient, calls, emit: (...a) => bus.emit(...a) };
}

function makeAppServer() {
  const bus = new EventEmitter();
  const calls = { startRealtimeParams: [], close: 0, confirmBackingGuard: 0 };
  let closed = false;
  const app = {
    get closed() { return closed; },
    on: (...a) => bus.on(...a),
    off: (...a) => bus.off(...a),
    start: async () => ({ version: "0.172.0" }),
    startThread: async () => ({ threadId: "t-v4" }),
    startRealtime: async (params) => {
      calls.startRealtimeParams.push(params);
      const ok = await params.mediaReady("ans-v4", () => {});
      if (!ok) throw Object.assign(new Error("refused"), { code: "LIVE_START_FAILED" });
      return { threadId: "t-v4", realtimeSessionId: "rt-v4" };
    },
    confirmBackingGuard: async () => {
      calls.confirmBackingGuard += 1;
      return { threadId: "t-v4", turnId: `turn-${calls.confirmBackingGuard}`, status: "interrupted", items: 0 };
    },
    backingGuardState: () => ({ armed: true, unsafe: false, unsettled: false }),
    close: async () => { calls.close += 1; closed = true; },
  };
  return { app, calls, emit: (...a) => bus.emit(...a) };
}

function makeRtc() {
  const bus = new EventEmitter();
  const calls = { sendAudio: [], sendEvent: [], flush: [], close: 0 };
  let closed = false;
  const rtc = {
    ready: Promise.resolve({ sidecar: "ready" }),
    get closed() { return closed; },
    on: (...a) => bus.on(...a),
    off: (...a) => bus.off(...a),
    createOffer: async () => ({ type: "offer", sdp: "off-v4" }),
    setAnswer: async () => ({ accepted: true }),
    waitForConnected: async () => ({ state: "connected", channel: "open" }),
    flushOutbound: async (a) => { calls.flush.push(a); return { flushed: true }; },
    sendAudio: (pcm) => { calls.sendAudio.push(Buffer.from(pcm)); return true; },
    sendEvent: async (ev) => { calls.sendEvent.push(ev); return { sent: true }; },
    close: async () => { calls.close += 1; closed = true; return { closed: true }; },
  };
  return { rtc, calls, emit: (...a) => bus.emit(...a) };
}

describe("Todo 11 live-handoff beforeSpeak & non-retryable speech errors", () => {
  it("applies beforeSpeak once without double 끝났어. prefix, supports suppress/hold, and skips retry on CALL_STATE/RECONNECT_ABORTED", async () => {
    const clock = makeFakeClock();
    const body = makeFakeBody();
    const spoken = [];
    const beforeCalls = [];
    const handoff = createLiveHandoff({
      connectBody: body.connectBody,
      appendSpeakable: async (frame) => { spoken.push(frame); },
      beforeBodyWrite: async () => true,
      settlementProbe: () => ({ unsettledTurn: false }),
      beforeSpeak: ({ delegationItemId, disposition, summary, reason }) => {
        beforeCalls.push({ delegationItemId, disposition, summary, reason });
        if (disposition === "accepted") return { action: "suppress" };
        if (disposition === "running") return { action: "hold" };
        if (disposition === "completed") return { action: "speak", summary: `끝났어. ${summary}` };
        return { action: "speak" };
      },
      clock,
    });
    const p = handoff.delegationCreated({ kind: "delegation.created", delegationItemId: "d-single", target: "client", text: "확인해줘" }, { callEpoch: 1, bodySession: BODY });
    await waitUntil(() => body.prompts.length === 1, "prompt admitted");
    body.finish(body.prompts[0].clientMessageId, "배포 성공");
    const res = await p;
    assert.equal(res.disposition, "delivered");
    assert.equal(spoken.length, 1, "accepted suppressed and running held; only completed spoken");
    const completedWireText = spoken[0].content[0].text;
    assert.equal(completedWireText, "끝났어. 배포 성공", "must never double 끝났어. prefix");
    assert.equal(beforeCalls.some((c) => c.disposition === "completed"), true);
    handoff.close();

    // Non-retryable CALL_STATE and RECONNECT_ABORTED errors must NOT retry sink.speak.
    for (const errCode of ["CALL_STATE", "RECONNECT_ABORTED"]) {
      let attempts = 0;
      const body2 = makeFakeBody();
      const h2 = createLiveHandoff({
        connectBody: body2.connectBody,
        appendSpeakable: async () => {
          attempts += 1;
          throw Object.assign(new Error("aborted"), { code: errCode });
        },
        beforeBodyWrite: async () => true,
        settlementProbe: () => ({ unsettledTurn: false }),
        clock,
      });
      const p2 = h2.delegationCreated({ kind: "delegation.created", delegationItemId: `d-${errCode}`, target: "client", text: "확인" }, { callEpoch: 1, bodySession: BODY });
      await waitUntil(() => body2.prompts.length === 1, `${errCode} prompt admitted`);
      const attemptsAtPrompt = attempts;
      body2.finish(body2.prompts[0].clientMessageId, "완료");
      await p2;
      // accepted (1) + running (1) + completed (1) = 3 calls, NEVER 6 (no retries!).
      assert.equal(attemptsAtPrompt <= 2, true);
      assert.equal(attempts, 3, `${errCode} must skip speech-error retry`);
      h2.close();
    }
  });
});

describe("Todo 11 P3 neural VAD, soft-gate ordering, schema forwarding, and scorer teardown", () => {
  it("gates barge-in with Silero prob (0.1 blocks, 0.8 triggers), applies soft-gate strictly AFTER VAD/bargeInGuard, and closes scorer on stop()", async () => {
    const clock = makeFakeClock();
    const dup = makeDuplex();
    const app = makeAppServer();
    const rtc = makeRtc();
    let prob = 0.1;
    let scorerCloses = 0;
    const scorer = {
      ready: true,
      score: () => prob,
      reset: () => true,
      close: async () => { scorerCloses += 1; },
    };
    const vadModes = [];
    const bargeIns = [];
    const caps0172 = analyzeRealtimeSchema({
      definitions: {
        RealtimeConversationVersion: { enum: ["v3"], type: "string" },
        ThreadRealtimeStartTransport: { oneOf: [{ properties: { type: { enum: ["webrtc"] }, sdp: { type: "string" } }, required: ["type", "sdp"] }] },
      },
      properties: { threadId: { type: "string" }, outputModality: { type: "string" }, transport: { type: "object" }, clientManagedHandoffs: { type: "boolean" }, delegationAckFiller: { type: "boolean" } },
      required: ["threadId", "outputModality"],
    });
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER, confirmChannelId: CONFIRM,
        noiseGuard: { enabled: true, bargeInRms: 0.06, sustainedMs: 120 },
        neuralVad: { enabled: true, softGateEnabled: true, softGateGain: 0.125, softGateHangoverMs: 60 },
        schemaCapabilities: caps0172,
        audioPreferences: { turnDetection: { type: "semantic_vad" }, noiseReduction: { type: "far_field" }, speed: 1.1 },
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => app.app,
        createRtcClient: () => rtc.rtc,
        connectBody: makeFakeBody().connectBody,
        createVadScorer: async () => scorer,
      },
    });
    call.on("vad-mode", (e) => vadModes.push(e));
    call.on("barge-in", (e) => bargeIns.push(e));
    await call.start();

    assert.equal(vadModes.at(-1)?.mode, "neural_vad");
    assert.equal(call.snapshot().vad.mode, "neural_vad");
    assert.equal(call.snapshot().vad.available, true);
    // Schema capabilities forwarded to startRealtime; 0.172.0 optionalAudio is all off.
    assert.equal(app.calls.startRealtimeParams[0].schemaCapabilities, caps0172);
    assert.equal(app.calls.startRealtimeParams[0].schemaCapabilities.optionalAudio.semanticVadSupported, false);

    // Start playback; feed loud 700Hz frames with Silero prob 0.1 -> BLOCKED (0 barge-in), soft-gate attenuates outbound PCM!
    rtc.emit("event", { kind: "turn.created" });
    rtc.emit("frame", toneFrame(500, 4000));
    const loud = toneFrame(700, 20000);
    const loudRms = rms(loud);
    for (let i = 0; i < 10; i += 1) {
      clock.advance(FRAME_MS);
      dup.emit("frames", [loud]);
    }
    assert.equal(bargeIns.length, 0, "RMS + Silero 0.1 must block barge-in");
    // Soft-gate attenuated the sent PCM below original loud RMS (ran after VAD/bargeInGuard, before rtc.sendAudio).
    const gatedRms = rms({ pcm: rtc.calls.sendAudio.at(-1) });
    assert.ok(gatedRms < loudRms * 0.3, `expected soft-gated outbound RMS < 0.3x (${gatedRms} vs ${loudRms})`);

    // Flip Silero prob to 0.8 -> triggers barge-in cleanly!
    prob = 0.8;
    for (let i = 0; i < 10 && bargeIns.length === 0; i += 1) {
      clock.advance(FRAME_MS);
      dup.emit("frames", [loud]);
    }
    await flush();
    assert.equal(bargeIns.length, 1, "RMS + Silero 0.8 must trigger barge-in");
    // During speech, soft-gate restores gain to 1.0.
    const speechRms = rms({ pcm: rtc.calls.sendAudio.at(-1) });
    assert.ok(speechRms > loudRms * 0.7, `expected full-gain speech PCM (${speechRms} vs ${loudRms})`);

    await call.stop();
    assert.equal(scorerCloses, 1, "stop() must close VAD scorer");
    assert.equal(clock.timers.size, 0);
  });

  it("degrades fail-open to hpf_only (neuralSpeaking:undefined) on unavailable/throwing/stale scorer and closes scorer on switchToLocal", async () => {
    // (a) Throwing scorer -> fail-open to hpf_only, HPF barge-in still triggers.
    const clock = makeFakeClock();
    const dup = makeDuplex();
    const app = makeAppServer();
    const rtc = makeRtc();
    const vadModes = [];
    const bargeIns = [];
    let scoreCalls = 0;
    let scorerCloses = 0;
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        noiseGuard: { enabled: true, bargeInRms: 0.06, sustainedMs: 120 },
        neuralVad: { enabled: true, softGateEnabled: true },
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => app.app,
        createRtcClient: () => rtc.rtc,
        connectBody: makeFakeBody().connectBody,
        createStack: async () => ({
          guard: { ensureCanLoad: async () => ({ allowed: false, code: "GPU_BUSY_GAME_ACTIVE", notice: "GPU busy" }) },
          close: async () => {},
        }),
        createVadScorer: async () => ({
          ready: true,
          score: () => { scoreCalls += 1; throw new Error("onnx boom"); },
          close: async () => { scorerCloses += 1; },
        }),
      },
    });
    call.on("vad-mode", (e) => vadModes.push(e));
    call.on("barge-in", (e) => bargeIns.push(e));
    await call.start();
    rtc.emit("event", { kind: "turn.created" });
    rtc.emit("frame", toneFrame(500, 4000));
    const loud = toneFrame(700, 20000);
    for (let i = 0; i < 12 && bargeIns.length === 0; i += 1) {
      clock.advance(FRAME_MS);
      dup.emit("frames", [loud]);
    }
    await flush();
    assert.ok(scoreCalls >= 1);
    assert.equal(vadModes.at(-1)?.mode, "hpf_only");
    assert.equal(vadModes.at(-1)?.code, "VAD_FALLBACK_HPF");
    assert.equal(call.snapshot().vad.mode, "hpf_only");
    assert.equal(bargeIns.length, 1, "degraded VAD must pass neuralSpeaking:undefined so HPF-only triggers");
    // Switch to LOCAL on LIVE_SIN_QUOTA -> closes scorer!
    app.emit("realtime-error", { error: Object.assign(new Error("quota"), { code: "LIVE_SIN_QUOTA" }) });
    await waitUntil(() => call.state === "LOCAL", "switched to LOCAL");
    assert.equal(scorerCloses, 1, "switchToLocal must close VAD scorer");
    await call.stop();

    // (c) stop() while createVadScorer() is pending closes the late-resolved scorer cleanly.
    let resolveLateScorer;
    let lateScorerCloses = 0;
    const dupLate = makeDuplex();
    const callLate = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        neuralVad: { enabled: true },
      },
      adapters: {
        clock,
        openDuplex: async () => dupLate.duplex,
        createAppServer: () => makeAppServer().app,
        createRtcClient: () => makeRtc().rtc,
        connectBody: makeFakeBody().connectBody,
        createVadScorer: () => new Promise((r) => { resolveLateScorer = r; }),
      },
    });
    const startLate = callLate.start();
    await flush();
    await callLate.stop();
    resolveLateScorer({ ready: true, score: () => 0.1, close: async () => { lateScorerCloses += 1; } });
    await startLate;
    assert.equal(callLate.state, "CLOSED");
    assert.equal(lateScorerCloses, 1, "late-resolved scorer after stop() must be closed immediately");

    // (b) Stale scorer (>150ms pending) -> neuralSpeaking:undefined -> HPF-only triggers, soft-gate skipped.
    const clock2 = makeFakeClock();
    const dup2 = makeDuplex();
    const app2 = makeAppServer();
    const rtc2 = makeRtc();
    const cuts2 = [];
    const call2 = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        noiseGuard: { enabled: true, bargeInRms: 0.06, sustainedMs: 120 },
        neuralVad: { enabled: true, staleMs: 150, softGateEnabled: true },
      },
      adapters: {
        clock: clock2,
        openDuplex: async () => dup2.duplex,
        createAppServer: () => app2.app,
        createRtcClient: () => rtc2.rtc,
        connectBody: makeFakeBody().connectBody,
        createVadScorer: async () => ({
          ready: true,
          score: () => new Promise(() => {}), // hangs -> becomes stale after 150ms
          close: async () => {},
        }),
      },
    });
    call2.on("barge-in", (e) => cuts2.push(e));
    await call2.start();
    rtc2.emit("event", { kind: "turn.created" });
    rtc2.emit("frame", toneFrame(500, 4000));
    // Push 2 frames to enqueue first chunk at t=40ms, then jump +200ms so scorer is stale (>150ms).
    clock2.advance(20); dup2.emit("frames", [toneFrame(700, 1000)]);
    clock2.advance(20); dup2.emit("frames", [toneFrame(700, 1000)]);
    clock2.advance(200);
    for (let i = 0; i < 8 && cuts2.length === 0; i += 1) {
      clock2.advance(FRAME_MS);
      dup2.emit("frames", [loud]);
    }
    await flush();
    assert.equal(cuts2.length, 1, "stale VAD (>150ms) must pass neuralSpeaking:undefined and allow HPF barge-in");
    await call2.stop();
  });
});

describe("Todo 11 P4 voice filter, scoped typing auto-mute, reportLaneProgress, and cleanup", () => {
  it("scopes typingStart/messageCreate, drops progress, holds completed, passes confirm/🔊 (with secret redaction), unmutes ONLY on >=160ms idleSpeechOnset or input_transcript, buffers in RECONNECTING, and detaches on stop()", async () => {
    const clock = makeFakeClock();
    const dup = makeDuplex();
    const app = makeAppServer();
    const rtc = makeRtc();
    const body = makeFakeBody();
    const notices = [];
    const appendedTexts = [];
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER, confirmChannelId: CONFIRM,
        noiseGuard: { enabled: true, bargeInRms: 0.06, idleOnsetMs: 160 },
        voiceFilter: { enabled: true, coalesceWindowMs: 2_500, coalesceMaxDelayMs: 5_000 },
        typingMute: { enabled: true, quietWindowMs: 90_000, holdTtlMs: 30_000, maxHeld: 4, guildScope: false },
        reconnect: { enabled: true, postRecoveryFlushDelayMs: 400 },
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => app.app,
        createRtcClient: () => rtc.rtc,
        connectBody: body.connectBody,
        speakNotice: async (n) => notices.push(n),
        appendText: async (t) => appendedTexts.push(t),
      },
    });
    await call.start();
    assert.equal(dup.discordClient.listenerCount("typingStart"), 1);
    assert.equal(dup.discordClient.listenerCount("messageCreate"), 1);

    // Wrong user, bot author, wrong guild, wrong channel, and malformed events must be ignored.
    dup.discordClient.emit("typingStart", null);
    dup.discordClient.emit("typingStart", { user: { id: OTHER_USER }, guild: { id: GUILD }, channel: { id: CONFIRM } });
    dup.discordClient.emit("typingStart", { user: { id: OWNER }, guild: { id: "wrong-guild" }, channel: { id: CONFIRM } });
    dup.discordClient.emit("typingStart", { user: { id: OWNER }, guild: { id: GUILD }, channel: { id: OTHER_CH } });
    dup.discordClient.emit("messageCreate", { author: { id: OWNER, bot: true }, guild: { id: GUILD }, channel: { id: CONFIRM } });
    assert.equal(call.snapshot().typingMute.typingActive, false);

    // Scoped owner typingStart activates mute; messageCreate refreshes TTL.
    dup.discordClient.emit("typingStart", { user: { id: OWNER }, guild: { id: GUILD }, channel: { id: CONFIRM } });
    assert.equal(call.snapshot().typingMute.typingActive, true);
    clock.advance(40_000);
    dup.discordClient.emit("messageCreate", { author: { id: OWNER, bot: false }, guild: { id: GUILD }, channel: { id: CONFIRM } });
    assert.equal(call.snapshot().typingMute.mutedUntil, 40_000 + 90_000);

    // While muted: routine progress dropped, wall suppressed, completed held, 🔊+secret redacted & bypasses, secret-only canned & held/dropped per filter.
    call.reportLaneProgress({ id: "p-1", kind: "progress", text: "빌드 진행 중" });
    call.reportLaneProgress({ id: "w-1", kind: "progress", text: "줄1\n줄2\n줄3\n줄4\n줄5" });
    call.reportLaneProgress({ id: "c-1", kind: "completed", text: "단위 테스트 통과" });
    clock.advance(2_500);
    await flush();
    assert.equal(notices.length, 0, "progress dropped and completed held while typing muted");
    assert.equal(call.snapshot().typingMute.heldCount, 1);

    // 🔊 + secret: redacts secret, speaks remainder with bypassTypingMute:true!
    call.reportLaneProgress({ id: "s-1", kind: "progress", text: "🔊 배포 완료 sk-secret123456789012345678" });
    await flush();
    assert.equal(notices.length, 1);
    assert.equal(notices[0].text.includes("배포 완료"), true);
    assert.equal(notices[0].text.includes("sk-secret"), false);
    assert.equal(notices[0].text.includes("REDACTED"), false);
    assert.equal(appendedTexts.length, 1);

    // Secret-only 🔊 sk-... -> canned SECRET_NOTICE with bypassTypingMute:false (dropped by typing mute, 0 secret leaked).
    const secretOnly = call.reportLaneProgress({ id: "s-2", kind: "progress", text: "🔊 sk-secret999999999999999999" });
    assert.equal(secretOnly.payload?.bypassTypingMute, false, "secret-only loses bypassTypingMute");
    assert.equal(secretOnly.payload?.text, SECRET_NOTICE, "secret-only becomes canned SECRET_NOTICE");
    clock.advance(2_500);
    await flush();
    assert.equal(notices.length, 1, "secret-only progress without bypass must be dropped while typing muted");
    assert.equal(notices.some((n) => String(n.text).includes("sk-secret")), false);

    // confirm notice bypasses routine progress throttle & typing mute even without critical keywords!
    call.reportLaneProgress({ id: "cfm-1", kind: "confirm", text: "배포 승인할까?" });
    await flush();
    assert.equal(notices.length, 2, "confirm must bypass typing mute");
    assert.equal(notices[1].text.includes("배포 승인"), true);

    // Handoff completed while typing-muted is held, then flushed with single 끝났어. prefix on unmute.
    rtc.emit("event", { kind: "delegation.created", delegationItemId: "d-held", target: "client", text: "작업해줘" });
    await waitUntil(() => body.prompts.length === 1, "handoff prompt admitted");
    body.finish(body.prompts[0].clientMessageId, "끝났어. 리팩터링 완료");
    await waitUntil(() => call.snapshot().typingMute.heldCount === 2, "handoff completed held while muted");
    assert.equal(rtc.calls.sendEvent.filter((e) => e.type === "delegation.context.append").length, 0);

    // 20ms click does NOT unmute!
    clock.advance(FRAME_MS);
    dup.emit("frames", [toneFrame(700, 20000)]);
    assert.equal(call.snapshot().typingMute.typingActive, true, "20ms click must not unmute");
    assert.equal(call.snapshot().typingMute.heldCount, 2);

    // >= 160ms idle speech onset (8 frames x 20ms) unmutes & flushes held completions!
    for (let i = 0; i < 8; i += 1) {
      clock.advance(FRAME_MS);
      dup.emit("frames", [toneFrame(700, 20000)]);
    }
    await flush(16);
    assert.equal(call.snapshot().typingMute.typingActive, false, "idleSpeechOnset >=160ms must unmute");
    assert.equal(call.snapshot().typingMute.heldCount, 0);
    assert.ok(notices.some((n) => n.text.includes("단위 테스트 통과")), "held lane completion flushed on idleSpeechOnset");
    const flushedHandoff = rtc.calls.sendEvent.filter((e) => e.type === "delegation.context.append");
    assert.equal(flushedHandoff.length, 1, "held handoff completion flushed on unmute");
    assert.equal(flushedHandoff[0].content[0].text, "끝났어. 리팩터링 완료", "flushed handoff keeps single 끝났어. prefix");

    // Re-mute via typingStart, hold another completion, unmute via input_transcript.added!
    dup.discordClient.emit("typingStart", { user: { id: OWNER }, guild: { id: GUILD }, channel: { id: CONFIRM } });
    call.reportLaneProgress({ id: "c-2", kind: "completed", text: "문서 갱신 완료" });
    clock.advance(2_500);
    await flush();
    assert.equal(call.snapshot().typingMute.heldCount, 1);
    rtc.emit("event", { kind: "input_transcript.added", text: "다음 거 알려줘" });
    await flush(16);
    assert.equal(call.snapshot().typingMute.typingActive, false);
    assert.ok(notices.some((n) => n.text.includes("문서 갱신 완료")));

    // Lane progress during RECONNECTING buffers and flushes after recovery!
    let releaseRec;
    const dupRec = makeDuplex({ waitForRecovery: () => new Promise((r) => { releaseRec = r; }) });
    const appRec = makeAppServer();
    const rtcRec = makeRtc();
    const recNotices = [];
    const callRec = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER, confirmChannelId: CONFIRM,
        voiceFilter: { enabled: true, coalesceWindowMs: 100 },
        reconnect: { enabled: true, postRecoveryFlushDelayMs: 400 },
      },
      adapters: {
        clock,
        openDuplex: async () => dupRec.duplex,
        createAppServer: () => appRec.app,
        createRtcClient: () => rtcRec.rtc,
        connectBody: makeFakeBody().connectBody,
        speakNotice: async (n) => recNotices.push(n),
      },
    });
    await callRec.start();
    dupRec.emit("reconnecting", { reason: "DISCONNECTED" });
    assert.equal(callRec.state, "RECONNECTING");
    callRec.reportLaneProgress({ id: "rc-1", kind: "completed", text: "재연결 중 완료" });
    clock.advance(100);
    await flush();
    assert.equal(recNotices.length, 0, "must buffer during RECONNECTING");
    releaseRec({ ok: true, mode: "soft", attempts: 0 });
    await waitUntil(() => callRec.state === "LIVE", "reconnected");
    clock.advance(400);
    await flush(16);
    assert.ok(recNotices.some((n) => n.text.includes("재연결 중 완료")), "buffered lane progress flushed post-recovery");

    // stop() while a terminal lane completion is buffered during RECONNECTING must not leak unhandled rejections.
    dupRec.emit("reconnecting", { reason: "DISCONNECTED" });
    callRec.reportLaneProgress({ id: "rc-2", kind: "completed", text: "중단될 완료" });
    clock.advance(100);
    await flush();
    await callRec.stop();
    await flush();

    // Defaults remain off when v4 options are omitted.
    const dupDef = makeDuplex();
    const callDef = createCodexDiscordCall({
      call: { bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER },
      adapters: {
        clock,
        openDuplex: async () => dupDef.duplex,
        createAppServer: () => makeAppServer().app,
        createRtcClient: () => makeRtc().rtc,
        connectBody: makeFakeBody().connectBody,
      },
    });
    await callDef.start();
    assert.equal(callDef.snapshot().vad.enabled, false);
    assert.equal(callDef.snapshot().voiceFilter.enabled, false);
    assert.equal(callDef.snapshot().typingMute.enabled, false);
    await callDef.stop();

    // stop() detaches typingStart/messageCreate listeners and leaves 0 timers.
    await call.stop();
    assert.equal(dup.discordClient.listenerCount("typingStart"), 0);
    assert.equal(dup.discordClient.listenerCount("messageCreate"), 0);
    assert.equal(clock.timers.size, 0);
  });
});
