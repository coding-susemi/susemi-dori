// allow: SIZE_OK — offline integration contract suite for P1 single-flight reconnect, 3-way write
// safety, non-executable recovery context, 400ms flush, and P2 adaptive/pause-first/tail playback.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { FRAME_BYTES, FRAME_MS } from "../src/core/pcm.mjs";
import { KOREAN_INITIAL_ITEMS } from "../src/front/codex-live-prompts.mjs";
import { RECOVERY_STATUS_HEADER } from "../src/front/reconnect-policy.mjs";
import {
  CALL_CODES,
  CALL_STATES,
  createCodexDiscordCall,
} from "../src/front/codex-discord-call.mjs";

const BODY = "body-session-reconnect";
const GUILD = "guild-1";
const CHANNEL = "voice-channel-1";
const OWNER = "owner-1";
const CONFIRM = "confirm-channel-1";

function toneFrame(freqHz, amplitude) {
  const pcm = Buffer.alloc(FRAME_BYTES);
  const samples = FRAME_BYTES / 4;
  for (let i = 0; i < samples; i += 1) {
    const sample = Math.round(Math.sin((2 * Math.PI * freqHz * i) / 48_000) * amplitude);
    pcm.writeInt16LE(sample, i * 4);
    pcm.writeInt16LE(sample, i * 4 + 2);
  }
  return { pcm, sampleRate: 48_000, channels: 2, encoding: "s16le" };
}

function silenceFrame() {
  return { pcm: Buffer.alloc(FRAME_BYTES), sampleRate: 48_000, channels: 2, encoding: "s16le" };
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

function makeDuplex({ waitForRecovery, checkGates } = {}) {
  const bus = new EventEmitter();
  const initialConnection = { id: "conn-1" };
  const calls = { open: null, write: [], stop: [], pause: [], resume: [], finish: [], detach: 0, close: 0, checkGates: 0 };
  let fault = null;
  const duplex = {
    session: { id: "discord-session-1", connection: initialConnection },
    get fault() { return fault; },
    setFault(next) { fault = next; },
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    checkGates(packetFlowing = false) {
      calls.checkGates += 1;
      if (typeof checkGates === "function") return checkGates(packetFlowing);
      return fault;
    },
    writePcm48(args) { calls.write.push(args); return 1; },
    stopPlayback(gen) { calls.stop.push(gen); return true; },
    pausePlayback(gen) { calls.pause.push(gen); return true; },
    resumePlayback(gen) { calls.resume.push(gen); return true; },
    finishPlayback(gen) { calls.finish.push(gen); return true; },
    waitForRecovery(opts) {
      if (typeof waitForRecovery === "function") return waitForRecovery(opts);
      return Promise.resolve({ ok: true, mode: "soft", attempts: 0 });
    },
    detachMedia() { calls.detach += 1; return true; },
    async close() { calls.close += 1; },
  };
  return { duplex, calls, emit: (...args) => bus.emit(...args) };
}

function makeAppServer(id, { startRealtime, confirmBackingGuard, backingGuardState } = {}) {
  const bus = new EventEmitter();
  const calls = { start: 0, startThread: 0, startRealtime: 0, close: 0, confirmBackingGuard: 0, backingGuardState: 0, params: [] };
  let closed = false;
  const app = {
    id,
    get closed() { return closed; },
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    listenerCount: (name) => bus.listenerCount(name),
    async start() { calls.start += 1; return { version: "0.172.0" }; },
    async startThread() { calls.startThread += 1; return { threadId: `thread-${id}` }; },
    async startRealtime(params) {
      calls.startRealtime += 1;
      calls.params.push(params);
      if (typeof startRealtime === "function") return startRealtime(params, app);
      const ok = await params.mediaReady(`answer-${id}`, () => {});
      if (!ok) throw Object.assign(new Error("mediaReady refused"), { code: "LIVE_START_FAILED" });
      return { threadId: `thread-${id}`, realtimeSessionId: `rt-${id}` };
    },
    async confirmBackingGuard() {
      calls.confirmBackingGuard += 1;
      if (typeof confirmBackingGuard === "function") return confirmBackingGuard(calls.confirmBackingGuard);
      return { threadId: `thread-${id}`, turnId: `turn-${id}-${calls.confirmBackingGuard}`, status: "interrupted", items: 0 };
    },
    backingGuardState() {
      calls.backingGuardState += 1;
      if (typeof backingGuardState === "function") return backingGuardState();
      return { armed: true, unsafe: false, unsettled: false };
    },
    async close() {
      calls.close += 1;
      closed = true;
    },
  };
  return { app, calls, emit: (...args) => bus.emit(...args) };
}

function makeRtc(id) {
  const bus = new EventEmitter();
  const calls = { createOffer: 0, setAnswer: [], waitForConnected: 0, flush: [], close: 0, sendEvent: [], sendAudio: [] };
  let closed = false;
  const rtc = {
    id,
    ready: Promise.resolve({ sidecar: "ready" }),
    get closed() { return closed; },
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    listenerCount: (name) => bus.listenerCount(name),
    async createOffer() { calls.createOffer += 1; return { type: "offer", sdp: `offer-${id}` }; },
    async setAnswer(ans) { calls.setAnswer.push(ans); return { accepted: true }; },
    async waitForConnected() { calls.waitForConnected += 1; return { state: "connected", channel: "open" }; },
    async flushOutbound(args) { calls.flush.push(args); return { flushed: true }; },
    sendAudio(pcm) { calls.sendAudio.push(pcm); return true; },
    async sendEvent(ev) { calls.sendEvent.push(ev); return { sent: true }; },
    async close() { calls.close += 1; closed = true; return { closed: true }; },
  };
  return { rtc, calls, emit: (...args) => bus.emit(...args) };
}

/** Fake body endpoint speaking the exact createBodyPort protocol (get_state/subscribe/prompt/get_entries). */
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
      if (type === "subscribe") {
        return { cursor: seq };
      }
      if (type === "prompt") {
        const cid = params.clientMessageId;
        const message = params.message ?? "";
        prompts.push({ text: message, clientMessageId: cid });
        streaming = true;
        turnEpoch += 1;
        byCid.set(cid, { message, turnEpoch });
        entries.push(
          { id: `adm-${cid}`, type: "custom", customType: "rpc_client_message_admission", data: { clientMessageId: cid } },
          { id: `usr-${cid}`, type: "message", message: { role: "user", content: [{ type: "text", text: message }], clientMessageId: cid } },
        );
        return { disposition: "started", replayed: false };
      }
      if (type === "get_entries") {
        const tail = Number.isInteger(params.tail) ? params.tail : entries.length;
        return { entries: entries.slice(-tail), hasMore: false };
      }
      if (type === "get_protocol_info") {
        return { protocol_version: 1, build: "test-build" };
      }
      return { ok: true };
    },
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close() { listeners.clear(); },
  };

  function finishPrompt(clientMessageId, answerText) {
    const rec = byCid.get(clientMessageId);
    assert.ok(rec, `unknown clientMessageId ${clientMessageId}`);
    entries.push({
      id: `ans-${clientMessageId}`,
      type: "message",
      message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text: answerText }] },
    });
    streaming = false;
    seq += 1;
    for (const fn of [...listeners]) {
      fn({ type: "session_control_event", seq, kind: "completion", data: { turn_epoch: rec.turnEpoch } });
    }
  }

  return {
    prompts,
    entries,
    finishPrompt,
    connectBody: async () => ({ client, close: () => client.close() }),
  };
}

describe("Todo 10 P1 single-flight auto-reconnect and 3-way write safety", () => {
  it("exposes RECONNECTING and v4 codes and forwards reconnect/tailPaddingMs to openDuplex", async () => {
    assert.equal(CALL_STATES.includes("RECONNECTING"), true);
    for (const code of ["RECONNECTING", "RECONNECT_EXHAUSTED", "DISCORD_DISCONNECTED", "DAVE_RECONNECT_NOT_READY", "VAD_FALLBACK_HPF"]) {
      assert.equal(CALL_CODES.includes(code), true, `missing ${code}`);
    }
    const clock = makeFakeClock();
    const dup = makeDuplex();
    const app = makeAppServer(1);
    const rtc = makeRtc(1);
    const body = makeFakeBody();
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER, confirmChannelId: CONFIRM,
        reconnect: { enabled: true, maxAttempts: 3, backoffMs: [100, 200] },
        tailPaddingMs: 250,
      },
      adapters: {
        clock,
        openDuplex: async (opts) => { dup.calls.open = opts; return dup.duplex; },
        createAppServer: () => app.app,
        createRtcClient: () => rtc.rtc,
        connectBody: body.connectBody,
      },
    });
    await call.start();
    assert.equal(call.state, "LIVE");
    assert.equal(dup.calls.open.reconnect.enabled, true);
    assert.equal(dup.calls.open.reconnect.maxAttempts, 3);
    assert.equal(dup.calls.open.tailPaddingMs, 250);
    await call.stop();
  });

  it("coalesces simultaneous transport drops, reconciles admitted Job 1 via readOutcome, guards unsubmitted Job 2 on NEW appServer, injects non-executable status data, and flushes at 400ms", async () => {
    const clock = makeFakeClock();
    const dup = makeDuplex();
    const apps = [];
    const rtcs = [];
    const body = makeFakeBody();
    const notices = [];
    const flushEvents = [];
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER, confirmChannelId: CONFIRM,
        agentInstructions: "기존 안내",
        reconnect: { enabled: true, maxAttempts: 3, backoffMs: [100, 200], postRecoveryFlushDelayMs: 400 },
      },
      adapters: {
        clock,
        openDuplex: async (opts) => { dup.calls.open = opts; return dup.duplex; },
        createAppServer: () => {
          const item = makeAppServer(apps.length + 1);
          apps.push(item);
          return item.app;
        },
        createRtcClient: () => {
          const item = makeRtc(rtcs.length + 1);
          rtcs.push(item);
          return item.rtc;
        },
        connectBody: body.connectBody,
        resolveAgentInstructions: async () => "최신 본체 컨텍스트 요약",
        speakNotice: async (notice) => { notices.push(notice); },
      },
    });
    call.on("recovery-flushed", (e) => flushEvents.push(e));
    await call.start();
    assert.equal(call.state, "LIVE");
    assert.equal(apps.length, 1);

    // Enqueue 2 jobs: Job 1 gets admitted on body; Job 2 waits in handoff FIFO (unsubmitted).
    rtcs[0].emit("event", { kind: "input_transcript.added", text: "첫 번째 배포 상태 확인해 줘" });
    rtcs[0].emit("event", { kind: "delegation.created", delegationItemId: "del-1", target: "client", text: "첫 번째 배포 상태 확인해 줘" });
    await waitUntil(() => body.prompts.length === 1, "Job 1 prompt admitted");
    const job1Cid = body.prompts[0].clientMessageId;
    assert.equal(apps[0].calls.confirmBackingGuard, 1);

    rtcs[0].emit("event", { kind: "input_transcript.added", text: "두 번째 로그도 확인해 줘" });
    rtcs[0].emit("event", { kind: "delegation.created", delegationItemId: "del-2", target: "client", text: "두 번째 로그도 확인해 줘" });
    await flush();
    assert.equal(body.prompts.length, 1, "Job 2 must remain unsubmitted behind Job 1");

    // Simultaneous transport drop events must coalesce into ONE single-flight reconnect loop.
    rtcs[0].emit("closed");
    apps[0].emit("realtime-closed", { reason: "eof" });
    apps[0].emit("exit", { error: new Error("gone") });
    assert.equal(call.state, "RECONNECTING");
    assert.equal(call.snapshot().stats.reconnects, 1);

    // While RECONNECTING, Job 1 finishes on the body with a secret token -> buffered without deadlock.
    body.finishPrompt(job1Cid, "배포 완료 키 sk-secret123456789012345678 확인됨");
    await flush(16);
    assert.equal(call.snapshot().reconnect.pendingSpeech, 1);

    // Advance 100ms backoff -> respawn appServer[1] + rtc[1].
    clock.advance(100);
    await waitUntil(() => call.state === "LIVE" && apps.length === 2, "call returns to LIVE on respawned transport", { clock, stepMs: 20 });

    // Old transport listeners were detached and old appServer closed.
    assert.equal(apps[0].calls.close, 1);
    assert.equal(rtcs[0].calls.close, 1);
    assert.equal(apps[0].app.listenerCount("realtime-closed"), 0);
    assert.equal(rtcs[0].rtc.listenerCount("closed"), 0);

    // New startRealtime kept KOREAN_INITIAL_ITEMS unmodified and put fenced non-executable status data in realtimeStartInstructions.
    const startParams = apps[1].calls.params[0];
    assert.deepEqual(startParams.initialItems, KOREAN_INITIAL_ITEMS);
    assert.equal(startParams.initialItems.some((i) => i.text.includes("배포")), false);
    assert.ok(startParams.prompt.includes("최신 본체 컨텍스트 요약"));
    assert.ok(startParams.realtimeStartInstructions.includes(RECOVERY_STATUS_HEADER));
    assert.equal(startParams.realtimeStartInstructions.includes("sk-secret123456789012345678"), false, "secrets must be redacted");
    assert.ok(Buffer.byteLength(call.snapshot().reconnect.lastStatusContext, "utf8") <= 500);
    assert.ok(dup.calls.checkGates >= 1, "duplex.checkGates(false) verified before LIVE");

    // Job 2 advances after recovery and passes the NEW appServer's BackingTurnGuard (0 duplicate writes for Job 1).
    await waitUntil(() => body.prompts.length === 2, "Job 2 admitted after NEW appServer BackingTurnGuard", { clock, stepMs: 50 });
    assert.equal(apps[1].calls.confirmBackingGuard, 1, "Job 2 must confirm backing guard on NEW appServer");
    assert.equal(apps[1].calls.backingGuardState >= 1, true, "Job 2 must probe backingGuardState on NEW appServer");
    assert.equal(body.prompts.filter((p) => p.clientMessageId === job1Cid).length, 1, "Job 1 never re-submitted");

    // Finish Job 2 -> epoch-1 origin job completes post-respawn -> routed to read-only notice on 400ms flush.
    body.finishPrompt(body.prompts[1].clientMessageId, "로그 정상");
    await flush(16);
    clock.advance(400);
    await flush(16);
    assert.equal(flushEvents.length, 1);
    assert.equal(flushEvents[0].mode, "respawn");
    assert.equal(call.snapshot().stats.reconnectFlushes, 1);
    assert.ok(notices.some((n) => n.readOnly === true && n.delegationItemId === "del-2"));
    assert.equal(call.snapshot().stats.reconnects, 1);
    await call.stop();
    assert.equal(clock.timers.size, 0);
  });

  it("same-session duplex recovery flushes buffered speech sequentially after 400ms without respawning appServer", async () => {
    const clock = makeFakeClock();
    let releaseDuplex;
    const dup = makeDuplex({
      waitForRecovery: () => new Promise((resolve) => { releaseDuplex = resolve; }),
    });
    const apps = [];
    const rtcs = [];
    const body = makeFakeBody();
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        reconnect: { enabled: true, postRecoveryFlushDelayMs: 400 },
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => { const a = makeAppServer(apps.length + 1); apps.push(a); return a.app; },
        createRtcClient: () => { const r = makeRtc(rtcs.length + 1); rtcs.push(r); return r.rtc; },
        connectBody: body.connectBody,
      },
    });
    await call.start();
    rtcs[0].emit("event", { kind: "input_transcript.added", text: "상태 확인" });
    rtcs[0].emit("event", { kind: "delegation.created", delegationItemId: "del-s1", target: "client", text: "상태 확인" });
    await waitUntil(() => body.prompts.length === 1, "same-session job admitted");

    dup.emit("reconnecting", { reason: "DISCONNECTED" });
    assert.equal(call.state, "RECONNECTING");
    assert.equal(call.snapshot().speechDrain.stats.reconnectResets, 1);

    body.finishPrompt(body.prompts[0].clientMessageId, "모두 정상");
    await flush(12);
    const sendsBefore = rtcs[0].calls.sendEvent.length;
    releaseDuplex({ ok: true, mode: "soft", attempts: 0 });
    await waitUntil(() => call.state === "LIVE", "same-session returns to LIVE");
    assert.equal(apps.length, 1, "appServer must not respawn on same-session recovery");
    assert.equal(rtcs[0].calls.sendEvent.length, sendsBefore, "flush must wait 400ms");

    clock.advance(400);
    await waitUntil(() => call.snapshot().stats.reconnectFlushes === 1, "400ms same-session flush completes");
    assert.ok(rtcs[0].calls.sendEvent.length > sendsBefore);
    await call.stop();
    assert.equal(clock.timers.size, 0);
  });

  it("rejects queued Job 2 fail-closed when the NEW appServer BackingTurnGuard is unsafe or unsettled", async () => {
    const clock = makeFakeClock();
    const dup = makeDuplex();
    const apps = [];
    const rtcs = [];
    const body = makeFakeBody();
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        reconnect: { enabled: true, maxAttempts: 2, backoffMs: [50] },
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => {
          const idx = apps.length + 1;
          const item = makeAppServer(idx, idx === 2 ? {
            confirmBackingGuard: async () => {
              throw Object.assign(new Error("new backing turn executed tools"), { code: "LIVE_UNSAFE" });
            },
          } : {});
          apps.push(item);
          return item.app;
        },
        createRtcClient: () => { const r = makeRtc(rtcs.length + 1); rtcs.push(r); return r.rtc; },
        connectBody: body.connectBody,
      },
    });
    await call.start();
    rtcs[0].emit("event", { kind: "input_transcript.added", text: "작업 1" });
    rtcs[0].emit("event", { kind: "delegation.created", delegationItemId: "del-u1", target: "client", text: "작업 1" });
    await waitUntil(() => body.prompts.length === 1, "Job 1 admitted");
    rtcs[0].emit("event", { kind: "input_transcript.added", text: "작업 2" });
    rtcs[0].emit("event", { kind: "delegation.created", delegationItemId: "del-u2", target: "client", text: "작업 2" });
    await flush();

    rtcs[0].emit("closed");
    body.finishPrompt(body.prompts[0].clientMessageId, "작업 1 완료");
    await flush(12);
    clock.advance(50);
    await waitUntil(() => call.state === "CLOSED", "unsafe NEW guard must close call and reject Job 2", { clock, stepMs: 20 });
    assert.equal(body.prompts.length, 1, "Job 2 must NEVER be submitted when NEW BackingTurnGuard fails");
    assert.equal(call.fallbackLatched, false);
    assert.equal(call.snapshot().stopReason?.code, "LIVE_UNSAFE");
    assert.equal(clock.timers.size, 0);
  });

  it("preempts RECONNECTING timers with 0ms sync cutoff -> CLOSED (0 fallback) on OWNER_ABSENT, ROOM_NOT_EXCLUSIVE, DAVE_DECRYPT_BLOCKED, LIVE_UNSAFE, and stop()", async () => {
    const cases = [
      ["OWNER_ABSENT", ({ dup }) => dup.emit("fault", { code: "PRIVACY_GATE_VIOLATION", reason: "OWNER_ABSENT" }), "PRIVACY_GATE_VIOLATION"],
      ["ROOM_NOT_EXCLUSIVE", ({ dup }) => dup.emit("fault", { code: "PRIVACY_GATE_VIOLATION", reason: "ROOM_NOT_EXCLUSIVE" }), "PRIVACY_GATE_VIOLATION"],
      ["DAVE_DECRYPT_BLOCKED", ({ dup }) => dup.emit("fault", { code: "DAVE_DECRYPT_BLOCKED", reason: "DAVE_PASSTHROUGH_ONLY" }), "DAVE_DECRYPT_BLOCKED"],
      ["LIVE_UNSAFE", ({ app }) => app.emit("unsafe", Object.assign(new Error("tool ran"), { code: "LIVE_UNSAFE" })), "LIVE_UNSAFE"],
      ["stop()", ({ call }) => { void call.stop({ reason: "owner_stop" }); }, "CALL_CLOSED"],
    ];
    for (const [label, trigger, expectedCode] of cases) {
      const clock = makeFakeClock();
      let signalRef = null;
      const dup = makeDuplex({
        waitForRecovery: ({ signal }) => {
          signalRef = signal;
          return new Promise((resolve) => signal.addEventListener("abort", () => resolve({ ok: false }), { once: true }));
        },
      });
      const app = makeAppServer(1);
      const rtc = makeRtc(1);
      const body = makeFakeBody();
      const call = createCodexDiscordCall({
        call: {
          bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
          reconnect: { enabled: true, maxAttempts: 5, backoffMs: [1000, 2000] },
        },
        adapters: {
          clock,
          openDuplex: async () => dup.duplex,
          createAppServer: () => app.app,
          createRtcClient: () => rtc.rtc,
          connectBody: body.connectBody,
        },
      });
      await call.start();
      dup.emit("reconnecting", { reason: "DISCONNECTED" });
      assert.equal(call.state, "RECONNECTING", label);
      assert.equal(signalRef?.aborted, false, label);

      trigger({ dup, app, call });
      assert.equal(signalRef?.aborted, true, `${label}: recovery AbortSignal must abort synchronously at 0ms`);
      await waitUntil(() => call.state === "CLOSED", `${label} reaches CLOSED`);
      assert.equal(call.fallbackLatched, false, `${label}: 0 fallback`);
      assert.equal(call.snapshot().stopReason?.code, expectedCode, label);
      assert.equal(clock.timers.size, 0, `${label}: 0 timers left after CLOSED`);
    }
  });

  it("switches to LOCAL on new session.connection for post-rejoin LIVE_SIN_QUOTA, and enforces exhaustion fallback rules and 1500ms resolveAgentInstructions cap", async () => {
    // (a) Post-rejoin LIVE_SIN_QUOTA -> SWITCHING -> LOCAL on new session.connection.
    const clock1 = makeFakeClock();
    const newConnection = { id: "conn-2-rejoined" };
    const dup1 = makeDuplex({
      waitForRecovery: async () => {
        dup1.duplex.session.connection = newConnection;
        return { ok: true, mode: "rejoin", attempts: 1 };
      },
    });
    const app1 = makeAppServer(1);
    const rtc1 = makeRtc(1);
    let localSawConnection = null;
    const call1 = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        reconnect: { enabled: true, postRecoveryFlushDelayMs: 400 },
      },
      adapters: {
        clock: clock1,
        openDuplex: async () => dup1.duplex,
        createAppServer: () => app1.app,
        createRtcClient: () => rtc1.rtc,
        connectBody: makeFakeBody().connectBody,
        createStack: async () => ({ guard: { ensureCanLoad: async () => ({ allowed: true }) }, close: async () => {} }),
        buildLocalDeps: async ({ duplex }) => { localSawConnection = duplex.session.connection; return {}; },
        runLocalPipeline: async () => ({ status: "OK", playback: { playbackDurationMs: 500 } }),
      },
    });
    await call1.start();
    dup1.emit("reconnecting", { reason: "DISCONNECTED" });
    await waitUntil(() => call1.state === "LIVE", "post-rejoin back to LIVE");
    assert.equal(dup1.duplex.session.connection, newConnection);
    app1.emit("realtime-error", { error: Object.assign(new Error("quota"), { code: "LIVE_SIN_QUOTA" }) });
    await waitUntil(() => call1.state === "LOCAL", "post-rejoin quota switches to LOCAL");
    assert.equal(localSawConnection, newConnection, "LOCAL must track the new rejoined session.connection");
    assert.equal(call1.fallbackLatched, true);
    await call1.stop();

    // (b) Exhaustion: !needsDiscord && fallbackOnExhausted:false -> RECONNECT_EXHAUSTED CLOSED (0 fallback).
    const clock2 = makeFakeClock();
    const dup2 = makeDuplex();
    const rtcs2 = [];
    const call2b = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        reconnect: { enabled: true, maxAttempts: 2, backoffMs: [50, 50], fallbackOnExhausted: false },
      },
      adapters: {
        clock: clock2,
        openDuplex: async () => dup2.duplex,
        createAppServer: () => {
          const n = rtcs2.length + 1;
          return makeAppServer(n, n > 1 ? {
            startRealtime: async () => { throw Object.assign(new Error("down"), { code: "LIVE_UNAVAILABLE" }); },
          } : {}).app;
        },
        createRtcClient: () => { const r = makeRtc(rtcs2.length + 1); rtcs2.push(r); return r.rtc; },
        connectBody: makeFakeBody().connectBody,
      },
    });
    await call2b.start();
    rtcs2[0].emit("closed");
    await waitUntil(() => call2b.state === "CLOSED", "exhaustion with fallbackOnExhausted:false closes", { clock: clock2, stepMs: 50 });
    assert.equal(call2b.snapshot().stopReason?.code, "RECONNECT_EXHAUSTED");
    assert.equal(call2b.fallbackLatched, false);
    assert.equal(clock2.timers.size, 0);

    // (b2) Exhaustion with needsDiscord:true (even when fallbackOnExhausted:true) -> RECONNECT_EXHAUSTED CLOSED (0 fallback).
    const clock2d = makeFakeClock();
    const dup2d = makeDuplex({ waitForRecovery: async () => ({ ok: false, reason: "EXHAUSTED" }) });
    const app2d = makeAppServer(1);
    const rtc2d = makeRtc(1);
    const call2d = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        reconnect: { enabled: true, fallbackOnExhausted: true },
      },
      adapters: {
        clock: clock2d,
        openDuplex: async () => dup2d.duplex,
        createAppServer: () => app2d.app,
        createRtcClient: () => rtc2d.rtc,
        connectBody: makeFakeBody().connectBody,
      },
    });
    await call2d.start();
    dup2d.emit("reconnecting", { reason: "DISCONNECTED" });
    await waitUntil(() => call2d.state === "CLOSED", "Discord exhaustion closes without local fallback");
    assert.equal(call2d.snapshot().stopReason?.code, "RECONNECT_EXHAUSTED");
    assert.equal(call2d.fallbackLatched, false);
    assert.equal(clock2d.timers.size, 0);

    // (c) Exhaustion with !needsDiscord && fallbackOnExhausted:true -> LOCAL.
    const clock3 = makeFakeClock();
    const dup3 = makeDuplex();
    const rtcs3 = [];
    const call3 = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        reconnect: { enabled: true, maxAttempts: 1, backoffMs: [50], fallbackOnExhausted: true },
      },
      adapters: {
        clock: clock3,
        openDuplex: async () => dup3.duplex,
        createAppServer: () => {
          const n = rtcs3.length + 1;
          return makeAppServer(n, n > 1 ? {
            startRealtime: async () => { throw Object.assign(new Error("down"), { code: "LIVE_UNAVAILABLE" }); },
          } : {}).app;
        },
        createRtcClient: () => { const r = makeRtc(rtcs3.length + 1); rtcs3.push(r); return r.rtc; },
        connectBody: makeFakeBody().connectBody,
        createStack: async () => ({ guard: { ensureCanLoad: async () => ({ allowed: true }) }, close: async () => {} }),
        buildLocalDeps: async () => ({}),
        runLocalPipeline: async () => ({ status: "OK", playback: { playbackDurationMs: 100 } }),
      },
    });
    await call3.start();
    rtcs3[0].emit("closed");
    await waitUntil(() => call3.state === "LOCAL", "exhaustion with !needsDiscord && fallbackOnExhausted:true switches to LOCAL", { clock: clock3, stepMs: 50 });
    assert.equal(call3.fallbackLatched, true);
    await call3.stop();

    // (d) Hanging resolveAgentInstructions (>1500ms) fails open without stalling reconnect.
    const clock4 = makeFakeClock();
    const dup4 = makeDuplex();
    const apps4 = [];
    const rtcs4 = [];
    const call4 = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        agentInstructions: "폴백 안내",
        reconnect: { enabled: true, maxAttempts: 2, backoffMs: [50] },
      },
      adapters: {
        clock: clock4,
        openDuplex: async () => dup4.duplex,
        createAppServer: () => { const a = makeAppServer(apps4.length + 1); apps4.push(a); return a.app; },
        createRtcClient: () => { const r = makeRtc(rtcs4.length + 1); rtcs4.push(r); return r.rtc; },
        connectBody: makeFakeBody().connectBody,
        resolveAgentInstructions: () => new Promise(() => {}),
      },
    });
    await call4.start();
    rtcs4[0].emit("closed");
    await waitUntil(() => call4.state === "LIVE" && apps4.length === 2, "fail-open past 1500ms hanging resolver", { clock: clock4, stepMs: 300 });
    assert.ok(apps4[1].calls.params[0].prompt.includes("폴백 안내"));
    await call4.stop();
    assert.equal(clock4.timers.size, 0);

    // (e) Cancellable 400ms flush cancels cleanly on stop() with 0 timers left; invalid configs fail closed.
    const clock5 = makeFakeClock();
    const dup5 = makeDuplex();
    const app5 = makeAppServer(1);
    const rtc5 = makeRtc(1);
    const call5 = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        reconnect: { enabled: true, postRecoveryFlushDelayMs: 400 },
      },
      adapters: {
        clock: clock5,
        openDuplex: async () => dup5.duplex,
        createAppServer: () => app5.app,
        createRtcClient: () => rtc5.rtc,
        connectBody: makeFakeBody().connectBody,
      },
    });
    await call5.start();
    dup5.emit("reconnecting", { reason: "DISCONNECTED" });
    await waitUntil(() => call5.state === "LIVE", "back to LIVE with 400ms flush pending");
    assert.ok(clock5.timers.size > 0, "400ms flush timer must be armed");
    await call5.stop();
    assert.equal(clock5.timers.size, 0, "stop() must cancel pending 400ms flush timer");
    assert.equal(call5.snapshot().stats.reconnectFlushes, 0);

    for (const badCall of [
      { reconnect: "invalid" },
      { reconnect: { enabled: true, maxAttempts: 0 } },
      { tailPaddingMs: -5 },
    ]) {
      assert.throws(() => createCodexDiscordCall({
        call: { bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER, ...badCall },
        adapters: { openDuplex: async () => dup5.duplex, createAppServer: () => app5.app, createRtcClient: () => rtc5.rtc, connectBody: makeFakeBody().connectBody },
      }), { code: "CALL_BAD_CONFIG" });
    }
  });
});

describe("Todo 10 P2 adaptive echo, pause-first hysteresis, backchannel resume, and turn.done finishPlayback", () => {
  it("pauses on 300ms cough (160ms trigger) and resumes on 180ms silence without permanent bargeIn, and calls finishPlayback on turn.done", async () => {
    const clock = makeFakeClock();
    const dup = makeDuplex();
    const app = makeAppServer(1);
    const rtc = makeRtc(1);
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        noiseGuard: { enabled: true, adaptiveEcho: true, pauseFirst: true, pauseTriggerMs: 160, resumeSilenceMs: 180 },
        tailPaddingMs: 250,
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => app.app,
        createRtcClient: () => rtc.rtc,
        connectBody: makeFakeBody().connectBody,
      },
    });
    const pauseEvents = [];
    const resumeEvents = [];
    const bargeInEvents = [];
    call.on("barge-in-paused", (e) => pauseEvents.push(e));
    call.on("barge-in-resumed", (e) => resumeEvents.push(e));
    call.on("barge-in", (e) => bargeInEvents.push(e));
    await call.start();

    // Start model turn and send outbound frame (verifies noteOutboundFrame + playbackActive).
    rtc.emit("event", { kind: "turn.created" });
    rtc.emit("frame", toneFrame(500, 6000));
    assert.equal(call.snapshot().playback.active, true);
    assert.ok(call.snapshot().noiseGuard.config.adaptiveEcho);

    // 300ms cough (15 x 20ms frames at 700 Hz above lifted threshold) -> pauses at 160ms, no cut.
    const coughBatch = Array.from({ length: 15 }, () => toneFrame(700, 26000));
    dup.emit("frames", coughBatch);
    assert.equal(pauseEvents.length, 1);
    assert.deepEqual(dup.calls.pause, [1]);
    assert.equal(bargeInEvents.length, 0);
    assert.equal(dup.calls.stop.length, 0);
    assert.equal(call.snapshot().playback.paused, true);

    // 180ms silence (9 x 20ms frames) within 400ms timer -> resumes without permanent bargeIn!
    clock.advance(15 * FRAME_MS);
    const silenceBatch = Array.from({ length: 9 }, () => silenceFrame());
    dup.emit("frames", silenceBatch);
    assert.equal(resumeEvents.length, 1);
    assert.equal(resumeEvents[0].reason, "silence");
    assert.deepEqual(dup.calls.resume, [1]);
    assert.equal(bargeInEvents.length, 0);
    assert.equal(dup.calls.stop.length, 0);
    assert.equal(call.snapshot().playback.paused, false);

    // Advancing past the old 400ms mark must NOT fire a stale cut.
    clock.advance(500);
    assert.equal(bargeInEvents.length, 0);

    // turn.done calls duplex.finishPlayback(activeGen).
    rtc.emit("event", { kind: "turn.done" });
    assert.deepEqual(dup.calls.finish, [1]);
    assert.equal(call.snapshot().stats.playbackFinishes, 1);
    await call.stop();
    assert.equal(clock.timers.size, 0);
  });

  it("resumes on Korean backchannel transcript, commits permanent bargeIn on non-backchannel transcript or 400ms timeout, and clears pause on turn.created", async () => {
    const clock = makeFakeClock();
    const dup = makeDuplex();
    const app = makeAppServer(1);
    const rtc = makeRtc(1);
    const call = createCodexDiscordCall({
      call: {
        bodySession: BODY, guildId: GUILD, channelId: CHANNEL, ownerId: OWNER,
        noiseGuard: { enabled: true, pauseFirst: true, pauseTriggerMs: 160, resumeSilenceMs: 180 },
      },
      adapters: {
        clock,
        openDuplex: async () => dup.duplex,
        createAppServer: () => app.app,
        createRtcClient: () => rtc.rtc,
        connectBody: makeFakeBody().connectBody,
      },
    });
    const resumed = [];
    const cuts = [];
    call.on("barge-in-resumed", (e) => resumed.push(e));
    call.on("barge-in", (e) => cuts.push(e));
    await call.start();

    // (a) Backchannel transcript resumes without permanent cut.
    rtc.emit("event", { kind: "turn.created" });
    rtc.emit("frame", toneFrame(500, 4000));
    dup.emit("frames", Array.from({ length: 8 }, () => toneFrame(700, 20000)));
    assert.equal(call.snapshot().playback.paused, true);
    rtc.emit("event", { kind: "input_transcript.added", text: "알겠어." });
    assert.equal(resumed.at(-1)?.reason, "backchannel");
    assert.equal(cuts.length, 0);

    // Clear noiseGuard pause state via playbackDrained + echoGrace before next turn.
    dup.emit("playbackDrained", { gen: 1 });
    clock.advance(400);

    // (b) Non-backchannel transcript commits permanent bargeIn immediately.
    rtc.emit("event", { kind: "turn.created" });
    rtc.emit("frame", toneFrame(500, 4000));
    dup.emit("frames", Array.from({ length: 8 }, () => toneFrame(700, 20000)));
    assert.equal(call.snapshot().playback.paused, true);
    rtc.emit("event", { kind: "input_transcript.added", text: "잠깐 멈추고 다른 거 봐줘" });
    await flush();
    assert.equal(cuts.length, 1);
    assert.equal(dup.calls.stop.length, 1);
    assert.equal(rtc.calls.flush.length, 1);

    clock.advance(400);

    // (c) 400ms timeout without silence/backchannel commits permanent bargeIn.
    rtc.emit("event", { kind: "turn.created" });
    rtc.emit("frame", toneFrame(500, 4000));
    dup.emit("frames", Array.from({ length: 8 }, () => toneFrame(700, 20000)));
    assert.equal(call.snapshot().playback.paused, true);
    clock.advance(400);
    await flush();
    assert.equal(cuts.length, 2);

    clock.advance(400);

    // (d) turn.created clears pause and cancels 400ms timer without firing a stale cut.
    rtc.emit("event", { kind: "turn.created" });
    rtc.emit("frame", toneFrame(500, 4000));
    dup.emit("frames", Array.from({ length: 8 }, () => toneFrame(700, 20000)));
    assert.equal(call.snapshot().playback.paused, true);
    rtc.emit("event", { kind: "turn.created" });
    assert.equal(call.snapshot().playback.paused, false);
    clock.advance(500);
    await flush();
    assert.equal(cuts.length, 2, "turn.created must cancel pending 400ms pause-confirm timer");

    await call.stop();
    assert.equal(clock.timers.size, 0);
  });
});
