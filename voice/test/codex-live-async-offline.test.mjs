// allow: SIZE_OK - one offline async E2E suite: 21 plan scenarios share one fake-clock body
// endpoint, one real handoff, and one real call controller with fake Discord/RTC/app-server
// adapters. Splitting it would duplicate the same assembly in every scenario.
//
// Plan Todo 7 offline E2E. No network, OpenAI, Discord gateway, body, or GPU is touched:
//   * the repo contract fake body endpoint over a local pipe (real client + real port)
//   * the real per-session FIFO handoff from voice/bridge/live-handoff.mjs
//   * the real call controller from voice/src/front/codex-discord-call.mjs
//   * fake Discord duplex, RTC lane, and codex app-server adapters
// Every delay runs on the bounded fake clock; real timers only bound test completion.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createClient } from "../src/adapters/body-endpoint/client.mjs";
import { PREFACE_NEW } from "../src/adapters/body-endpoint/prefaces.mjs";
import { createCodexDiscordCall } from "../src/front/codex-discord-call.mjs";
import { QUEUE_FULL_TEXT } from "../src/front/live-status.mjs";
import * as phrases from "../src/front/phrases.mjs";
import { describeCallEvent } from "../src/cli/codex-discord.mjs";
import { HANDOFF_LIMITS, createLiveHandoff } from "../bridge/live-handoff.mjs";
import { connectPlain, feedEvent, refusal, startFakeEndpoint, success } from "./support/fake-endpoint.mjs";

const VOICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = "682201334220324894";
const BOT = "1471360434035621932";
const GUILD = "1471365369813008481";
const CHANNEL = "1471365370723176550";
const CONFIRM = "1471365370723176550";
const BODY_SESSION = "async-body-session";
const CALL_EPOCH = 1;
const CLEANUPS = [];

after(async () => {
  for (const cleanup of CLEANUPS.splice(0).reverse()) await cleanup();
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  CLEANUPS.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeClock() {
  let now = 0;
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

const created = (id, text) => ({ kind: "delegation.created", delegationItemId: id, text });
const context = { callEpoch: CALL_EPOCH, bodySession: BODY_SESSION };
const promptBody = (command) => command.message.slice(PREFACE_NEW.length + 2);
const frameText = (event) => event.content?.[0]?.text;

// -------------------------------------------------------------------------------------------------
// Contract-fake body endpoint over a local pipe; the handoff drives the real client and port.
// -------------------------------------------------------------------------------------------------
const assistant = (id, text) => ({ id, type: "message", message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text }] } });

function deliveryFor(clientMessageId, message, answer) {
  return [
    { id: `admission-${clientMessageId}`, type: "custom", customType: "rpc_client_message_admission", data: { clientMessageId } },
    { id: `user-${clientMessageId}`, type: "message", message: { role: "user", content: [{ type: "text", text: message }], clientMessageId } },
    assistant(`answer-${clientMessageId}`, answer),
  ];
}

function history() {
  return {
    prefix: [],
    // Our turn ends at the next user message; later assistant messages belong to that next turn.
    suffix: [
      { id: "later-user", type: "message", message: { role: "user", content: [{ type: "text", text: "이후 작업" }], clientMessageId: "voice-other" } },
    ],
  };
}

async function createBody(options = {}) {
  const clock = options.clock;
  const state = {
    isStreaming: false,
    turn_epoch: 5,
    compacting: false,
    editor_has_draft: false,
    paused: false,
    ...options.state,
  };
  const pages = history();
  const received = [];
  const peers = new Set();
  const connections = [];
  const defaultAnswer = options.answer ?? "작업이 끝났어.";
  let visible = [];
  let delivery = [];
  let promptCount = 0;
  let seq = 0;

  const publish = () => { visible = [...pages.prefix, ...delivery, ...pages.suffix]; };

  const endpoint = await startFakeEndpoint({
    get_state: (command) => success(command, state),
    subscribe: (command, peer) => {
      peers.add(peer);
      return success(command, { cursor: 0 });
    },
    prompt: (command) => {
      received.push(command);
      promptCount += 1;
      const plan = options.promptPlan?.(promptCount, command) ?? "normal";
      const answer = options.answerForPrompt?.(promptCount, command) ?? defaultAnswer;
      delivery = deliveryFor(command.clientMessageId, command.message, answer);
      if (plan.startsWith("refuse:")) return refusal(command, plan.slice("refuse:".length), "fixture refusal", "wait");
      if (plan === "held") return success(command, { disposition: "held" });
      if (plan === "silent") {
        publish();
        return null;
      }
      state.isStreaming = true;
      state.turn_epoch += 1;
      const epoch = state.turn_epoch;
      if (options.publishAt === "prompt") publish();
      const scheduled = options.completionsForPrompt?.(promptCount) ?? options.completions ?? [{ atMs: options.completionAtMs ?? 1_000, publish: true }];
      for (const planForPrompt of scheduled) {
        clock.setTimeout(() => {
          if (planForPrompt.publish !== false) publish();
          if (planForPrompt.idle !== false) state.isStreaming = false;
          seq += 1;
          for (const peer of peers) peer.send(feedEvent(seq, "completion", { turn_epoch: epoch }));
        }, planForPrompt.atMs);
      }
      return success(command, { disposition: "started" });
    },
    interrupt: (command) => success(command, { interrupted: true, turnId: command.turnId }),
    get_entries: (command) => {
      const end = command.before === undefined ? visible.length : Math.max(0, visible.findIndex((entry) => entry.id === command.before));
      const start = Math.max(0, end - command.tail);
      const page = visible.slice(start, end);
      const nextBefore = start > 0 ? visible[start].id : undefined;
      return success(command, { entries: page, hasMore: start > 0, ...(nextBefore === undefined ? {} : { next_before: nextBefore }) });
    },
  });
  CLEANUPS.push(() => endpoint.close());

  const connectBody = async ({ bodySession } = {}) => {
    const socket = await connectPlain(endpoint.path);
    const conn = {
      bodySession,
      client: createClient(socket, { timeoutMs: options.requestTimeoutMs ?? 2_000 }),
      socket,
      generation: Symbol("body-generation"),
      close: () => socket.destroy(),
    };
    connections.push(conn);
    return conn;
  };

  return {
    endpoint,
    state,
    received,
    connections,
    connectBody,
    prompts: () => received.filter((command) => command.type === "prompt"),
    publishNow: publish,
    wakeState(patch = {}) {
      Object.assign(state, patch);
      seq += 1;
      for (const peer of peers) peer.send(feedEvent(seq, "state", { state_version: seq }));
    },
    emitCompletion(turnEpoch = state.turn_epoch) {
      seq += 1;
      for (const peer of peers) peer.send(feedEvent(seq, "completion", { turn_epoch: turnEpoch }));
    },
  };
}

async function handoffHarness(options = {}) {
  const clock = options.clock ?? fakeClock();
  const body = options.body ?? await createBody({ clock, ...(options.bodyOptions ?? {}) });
  const appended = [];
  const statuses = [];
  const notices = [];
  const audit = [];
  const live = createLiveHandoff({
    clock,
    connectBody: options.connectBody ?? body.connectBody,
    appendSpeakable: (event) => {
      const fault = options.appendFault?.(appended.length + 1, event);
      if (fault !== undefined) {
        const error = new Error("append failed");
        error.code = fault.code;
        throw error;
      }
      appended.push(event);
    },
    beforeBodyWrite: options.beforeBodyWrite ?? (async () => {}),
    ...(options.onGuardRefused === undefined ? {} : { onGuardRefused: options.onGuardRefused }),
    settlementProbe: options.settlementProbe ?? (() => ({ unsettledTurn: false })),
    ...(options.screenAvailable === undefined ? {} : { screenAvailable: options.screenAvailable }),
    onStatus: (status) => { statuses.push(status); options.onStatus?.(status); },
    onNotice: (notice) => notices.push(notice),
    onAudit: (row) => audit.push(row),
  });
  CLEANUPS.push(() => live.close());
  return {
    clock,
    body,
    live,
    appended,
    statuses,
    notices,
    audit,
    created: (id, text) => live.delegationCreated(created(id, text), context),
    prompts: body.prompts,
    texts: () => appended.map(frameText),
    framesFor: (id) => appended.filter((event) => event.delegation_item_id === id).map(frameText),
    statusesFor: (id) => statuses.filter((status) => status.delegationItemId === id).map((status) => status.disposition),
    wakeState: body.wakeState,
    publishNow: body.publishNow,
    emitCompletion: body.emitCompletion,
  };
}

// -------------------------------------------------------------------------------------------------
// Real call controller, fake Discord/RTC/app-server adapters, real handoff, real body client.
// -------------------------------------------------------------------------------------------------
function fakeDuplex() {
  const bus = new EventEmitter();
  let fault = null;
  const calls = { stop: [], detach: 0, close: 0, writes: 0 };
  const duplex = {
    session: { id: "discord-session-async" },
    get fault() { return fault; },
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    writePcm48() { calls.writes += 1; return 1; },
    stopPlayback(gen) { calls.stop.push(gen); return true; },
    detachMedia() { calls.detach += 1; return true; },
    async close() { calls.close += 1; },
  };
  return {
    duplex,
    calls,
    emit(event, payload) {
      if (event === "fault") fault = payload;
      bus.emit(event, payload);
    },
  };
}

function fakeRtc() {
  const bus = new EventEmitter();
  const calls = { createOffer: 0, setAnswer: [], waitForConnected: 0, sendEvent: [], sendAudio: [], flush: [], close: 0 };
  let closed = false;
  let generation = 1;
  const rtc = {
    ready: Promise.resolve({ sidecar: "ready" }),
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    get generation() { return generation; },
    get closed() { return closed; },
    async createOffer() { calls.createOffer += 1; return { type: "offer", sdp: "offer-sdp" }; },
    async setAnswer(answer) { calls.setAnswer.push(answer); return { accepted: true }; },
    async waitForConnected() { calls.waitForConnected += 1; return { state: "connected", channel: "open" }; },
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
  const calls = { start: 0, startThread: 0, startRealtime: 0, close: 0, confirmBackingGuard: 0, backingGuardState: 0 };
  let turn = 0;
  const app = {
    closed: false,
    on: (...args) => bus.on(...args),
    off: (...args) => bus.off(...args),
    async start() { calls.start += 1; return { userAgent: "codex-cli/0.160.0" }; },
    async startThread() { calls.startThread += 1; return { threadId: "thread-1" }; },
    async startRealtime(options) {
      calls.startRealtime += 1;
      await options.mediaReady("answer-sdp");
      return { answerSdp: "answer-sdp", threadId: "thread-1", realtimeSessionId: "rt-1" };
    },
    async confirmBackingGuard() {
      calls.confirmBackingGuard += 1;
      turn += 1;
      return { threadId: "thread-1", turnId: `backing-turn-${turn}`, status: "interrupted", items: 0, reused: false };
    },
    backingGuardState() {
      calls.backingGuardState += 1;
      return { armed: true, unsafe: false, unsettled: false };
    },
    async close() {
      calls.close += 1;
      app.closed = true;
      bus.emit("closed");
    },
  };
  return { app, calls, emit: (...args) => bus.emit(...args) };
}

async function callHarness(options = {}) {
  const clock = options.clock ?? fakeClock();
  const body = options.body ?? await createBody({ clock, ...(options.bodyOptions ?? {}) });
  const duplex = fakeDuplex();
  const rtc = fakeRtc();
  const app = fakeAppServer();
  let live = null;
  const results = [];
  const statuses = [];
  const voiceDir = tempDir("codex-live-async-voice-");
  mkdirSync(join(voiceDir, "models"), { recursive: true });
  const call = createCodexDiscordCall({
    call: {
      bodySession: BODY_SESSION,
      guildId: GUILD,
      channelId: CHANNEL,
      ownerId: OWNER,
      confirmChannelId: CONFIRM,
      voice: "marin",
      ...(options.call ?? {}),
    },
    adapters: {
      openDuplex: async () => duplex.duplex,
      createAppServer: () => app.app,
      createRtcClient: () => rtc.rtc,
      connectBody: body.connectBody,
      clock,
      handoffFactory: (handoffOptions) => {
        live = createLiveHandoff(handoffOptions);
        return live;
      },
      ...(options.adapters ?? {}),
    },
    fallback: { voiceDir, env: {} },
    timeouts: { closeMs: 2_000, stateMs: 6_000, readyMs: 4_000 },
  });
  call.on("delegation-result", (result) => results.push(result));
  call.on("delegation-status", (status) => statuses.push(status));
  CLEANUPS.push(() => call.stop().catch(() => {})); // no-excuse-ok: catch - teardown boundary
  await call.start();
  return {
    clock,
    body,
    call,
    duplex,
    rtc,
    app,
    results,
    statuses,
    live: () => live,
    prompts: body.prompts,
    frames: () => rtc.calls.sendEvent,
    rtcDelegation(id, text) { rtc.emit("event", created(id, text)); },
    rtcTranscript(text) { rtc.emit("event", { kind: "input_transcript.added", text }); },
  };
}

const bodies = (h) => h.prompts().map(promptBody);
const countOf = (values, value) => values.filter((entry) => entry === value).length;

// -------------------------------------------------------------------------------------------------
// Scenario 1: slow first job, two later delegations, FIFO and spoken lifecycle order.
// -------------------------------------------------------------------------------------------------
describe("offline async E2E: queue and status speech", () => {
  it("scenario 1: queues two delegations behind a 127 s job and speaks each transition in order", { timeout: 20_000 }, async () => {
    const clock = fakeClock();
    const statusLog = [];
    const h = await handoffHarness({
      clock,
      bodyOptions: { completionsForPrompt: (count) => (count === 1 ? [{ atMs: 127_000, publish: true }] : [{ atMs: 1_000, publish: true }]) },
      onStatus: (status) => statusLog.push({ delegationItemId: status.delegationItemId, disposition: status.disposition, atMs: clock.now() }),
    });
    const first = h.created("s1-a", "배포 상태 알려줘");
    await until(() => h.prompts().length === 1, "the first prompt");
    await until(() => h.statusesFor("s1-a").includes("running"), "the first running status");
    h.clock.advance(1_000);
    const second = h.created("s1-b", "테스트 상태 알려줘");
    const third = h.created("s1-c", "로그 확인해줘");
    await until(() => h.statusesFor("s1-b").includes("queued") && h.statusesFor("s1-c").includes("queued"), "both queued receipts");
    assert.equal(h.prompts().length, 1, "a queued job never writes before the head finishes");

    h.clock.advance(119_000);
    await until(() => h.texts().filter((text) => text.includes("아직 본체가 작업 중이야")).length === 1, "the 120 s progress speech");
    assert.equal(h.prompts().length, 1, "progress speech does not write to the body");
    // The spoken sentence and the `progress` lifecycle status are one transition: the status is
    // emitted just before the speech, while the fake clock sits exactly on the 120 s soft notice.
    assert.deepEqual(h.statusesFor("s1-a"), ["accepted", "running", "progress"], "the 120 s speech carries exactly one progress status");
    assert.deepEqual(
      statusLog.filter((entry) => entry.delegationItemId === "s1-a" && entry.disposition === "progress").map((entry) => entry.atMs),
      [120_000],
      "progress fires at the 120 s fake-clock point",
    );

    h.clock.advance(7_000);
    await until(() => h.prompts().length === 2, "the second prompt");
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 3, "the third prompt");
    h.clock.advance(1_000);
    const [firstResult, secondResult, thirdResult] = await Promise.all([first, second, third]);

    assert.equal(firstResult.disposition, "delivered");
    assert.equal(secondResult.disposition, "delivered");
    assert.equal(thirdResult.disposition, "delivered");
    assert.equal(h.prompts().length, 3, "exactly one prompt per accepted job");
    assert.deepEqual(bodies(h), ["배포 상태 알려줘", "테스트 상태 알려줘", "로그 확인해줘"]);
    // Todo 4 maps the terminal lifecycle token back to `completed`; the result keeps delivered.
    // The plan's ordered lifecycle is unfiltered: the slow head job has exactly one `progress`
    // between `running` and `completed`, and the jobs queued behind it never emit one.
    assert.deepEqual(h.statusesFor("s1-a"), ["accepted", "running", "progress", "completed"], "head job lifecycle is exactly accepted, running, progress, completed");
    assert.equal(countOf(h.statusesFor("s1-a"), "progress"), 1, "the head job emits exactly one progress status");
    assert.deepEqual(h.statusesFor("s1-b"), ["queued", "running", "completed"], "the second job never emits progress while queued");
    assert.deepEqual(h.statusesFor("s1-c"), ["queued", "running", "completed"], "the third job never emits progress while queued");
    assert.equal(statusLog.filter((entry) => entry.delegationItemId !== "s1-a" && entry.disposition === "progress").length, 0, "queued jobs never emit a progress status");
    assert.equal(h.appended.filter((event) => frameText(event).startsWith("끝났어.")).length, 3, "one completion speech per job");
  });

  it("scenario 2: refuses only the ninth outstanding delegation with one capacity speech", { timeout: 10_000 }, async () => {
    const h = await handoffHarness({ connectBody: () => new Promise(() => {}) });
    for (let index = 0; index < HANDOFF_LIMITS.queue; index += 1) {
      void h.created(`s2-${index}`, `작업 ${index}`);
    }
    const overflow = await h.created("s2-8", "작업 8");
    assert.equal(overflow.disposition, "queue_full");
    assert.equal(overflow.reason, "capacity");
    assert.equal(overflow.speech_delivered, true);
    assert.deepEqual(h.framesFor("s2-8"), [QUEUE_FULL_TEXT.capacity], "exactly one wait-refusal speech");
    assert.equal(h.prompts().length, 0, "the refused ninth request never reaches the body");
    h.live.close();
  });

  it("scenario 3: binds after a natural pause without ask_again and keeps two empty delegations separate", { timeout: 20_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { completionAtMs: 1_000 } });
    h.live.noteOwnerUtterance({ text: "배포 상태 알려줘", callEpoch: CALL_EPOCH, at: 0 });
    h.clock.advance(900);
    const paused = h.created("s3-pause", "");
    await tick();
    assert.equal(h.prompts().length, 0, "no early write inside the natural pause");
    h.clock.advance(1_100);
    await until(() => h.prompts().length === 1, "the prompt after the merge window");
    assert.equal(promptBody(h.prompts()[0]), "배포 상태 알려줘");
    h.clock.advance(1_000);
    assert.equal((await paused).disposition, "delivered");
    assert.equal(h.statusesFor("s3-pause").includes("ask_again"), false, "a pause longer than 750 ms is not a mishearing");
    assert.equal(h.texts().includes(phrases.NOT_UNDERSTOOD), false);

    const two = await handoffHarness({ bodyOptions: { completionAtMs: 1_000 } });
    two.live.noteOwnerUtterance({ text: "빌드해", callEpoch: CALL_EPOCH, at: 0 });
    const first = two.created("s3-a", "");
    two.clock.advance(1_200);
    two.live.noteOwnerUtterance({ text: "테스트해", callEpoch: CALL_EPOCH });
    const second = two.created("s3-b", "");
    two.clock.advance(2_000);
    await until(() => two.prompts().length === 1, "the first bound empty delegation");
    two.clock.advance(1_000);
    await until(() => two.prompts().length === 2, "the second bound empty delegation");
    two.clock.advance(1_000);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.disposition, "delivered");
    assert.equal(secondResult.disposition, "delivered");
    assert.deepEqual(bodies(two), ["빌드해", "테스트해"], "each empty delegation binds its own utterance");
    assert.equal(two.prompts().length, 2);
    assert.equal(two.statuses.some((status) => status.disposition === "duplicate_ignored"), false);
    assert.equal(two.statuses.some((status) => status.disposition === "ask_again"), false);
  });

  it("scenario 4: drops the screen remark when screenAvailable is false and never reads inline code", { timeout: 20_000 }, async () => {
    let runId = 0;
    const run = async (screenAvailable, answer) => {
      runId += 1;
      const id = `s4-run-${runId}`;
      const h = await handoffHarness({ screenAvailable, bodyOptions: { answer, completionAtMs: 1_000 } });
      const pending = h.created(id, "화면 상태 알려줘");
      await until(() => h.prompts().length === 1, "the scenario 4 prompt");
      h.clock.advance(1_000);
      const result = await pending;
      return { h, result, texts: h.texts(), frames: h.framesFor(id) };
    };
    const screen = "자세한 건 화면에 적어 뒀어";
    const boardAnswer = "끝났어.\n상황판: C:/x";
    const mobile = await run(false, boardAnswer);
    assert.equal(mobile.result.disposition, "delivered");
    assert.equal(mobile.texts.some((text) => text.includes(screen)), false, "a voice-only call never speaks the screen remark");
    const desktop = await run(true, boardAnswer);
    assert.equal(desktop.texts.filter((text) => text.includes(screen)).length, 1, "a screen-capable caller hears exactly one remark");

    const inlineAnswer = "`npm test`";
    const mobileCode = await run(false, inlineAnswer);
    assert.equal(mobileCode.result.disposition, "no_speech");
    assert.equal(mobileCode.texts.some((text) => text.includes("npm")), false, "inline code is never read");
    assert.equal(mobileCode.texts.some((text) => text.includes(screen)), false);
    const desktopCode = await run(true, inlineAnswer);
    assert.equal(desktopCode.texts.filter((text) => text.includes(screen)).length, 1, "the inline-code body adds one screen remark");
    assert.equal(desktopCode.texts.some((text) => text.includes("npm")), false, "inline code is never read");
  });
});

// -------------------------------------------------------------------------------------------------
// Scenario 5: DAVE fault during the queue writes and appends nothing after close.
// Scenario 6: real dispositions reach delegation-result/delegation-status logs.
// -------------------------------------------------------------------------------------------------
describe("offline async E2E: call-layer close and disposition logs", () => {
  it("scenario 5: a DAVE fault mid-queue closes both jobs with no prompt or append after close", { timeout: 15_000 }, async () => {
    const h = await callHarness({ bodyOptions: { completions: [{ atMs: 60_000, publish: true }] } });
    assert.equal(h.call.state, "LIVE");
    h.rtcDelegation("s5-a", "배포 상태 알려줘");
    await until(() => h.prompts().length === 1, "the running first prompt");
    await until(() => h.frames().some((event) => frameText(event) === "이제 시작할게."), "the running status frame");
    h.rtcDelegation("s5-b", "테스트 상태 알려줘");
    await until(() => h.statuses.some((status) => status.delegationItemId === "s5-b" && status.disposition === "queued"), "the queued receipt");
    await until(() => h.frames().some((event) => frameText(event) === "지금 하는 거 끝나면 이어서 할게."), "the queued status frame");

    const framesAtFault = h.frames().length;
    h.duplex.emit("fault", { code: "PRIVACY_GATE_VIOLATION", reason: "SSRC_ROLLOVER" });
    await h.call.waitForState("CLOSED");
    await until(() => h.results.filter((result) => result.disposition === "closed").length === 2, "both closed results");
    assert.equal(h.prompts().length, 1, "no prompt after the fault");
    assert.equal(h.frames().length, framesAtFault, "no append after close started");
    assert.equal(h.call.state, "CLOSED");
  });

  it("scenario 6: logs real refusal dispositions and never prints unknown", { timeout: 20_000 }, async () => {
    const plans = ["refuse:session_busy", "refuse:held_draft", "refuse:turn_conflict"];
    const h = await callHarness({ bodyOptions: { promptPlan: (count) => plans[count - 1] } });
    for (const [index, id] of ["s6-busy", "s6-held", "s6-conflict"].entries()) {
      h.rtcDelegation(id, `작업 ${index}`);
      await until(() => h.results.some((result) => result.delegationItemId === id), `the ${id} result`);
    }
    const resultLines = h.results.map((result) => describeCallEvent("delegation-result", result));
    const statusLines = h.statuses.map((status) => describeCallEvent("delegation-status", status));
    for (const line of [...resultLines, ...statusLines]) {
      assert.equal(line.includes("disposition=unknown"), false, `an unknown disposition reached the log: ${line}`);
    }
    for (const disposition of ["session_busy", "held_draft", "turn_conflict"]) {
      assert.ok(resultLines.some((line) => line.includes(`disposition=${disposition}`)), `delegation-result lost ${disposition}: ${resultLines.join(" | ")}`);
      assert.ok(statusLines.some((line) => line.includes(`disposition=${disposition}`)), `delegation-status lost ${disposition}: ${statusLines.join(" | ")}`);
    }
    assert.deepEqual(h.results.map((result) => result.disposition), ["session_busy", "held_draft", "turn_conflict"]);
    assert.equal(h.prompts().length, 3, "each refusal follows exactly one prompt");
  });
});

// -------------------------------------------------------------------------------------------------
// Scenario 7: the first job's 600 s unknown keeps the second queued; the guard failure writes none.
// -------------------------------------------------------------------------------------------------
describe("offline async E2E: deadline and guard", () => {
  it("scenario 7: holds the second job past the first deadline and refuses a guard failure with zero prompts", { timeout: 25_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { completionsForPrompt: (count) => (count === 1 ? [{ atMs: 700_000, publish: true }] : [{ atMs: 1_000, publish: true }]) } });
    const first = h.created("s7-a", "배포 상태 알려줘");
    await until(() => h.prompts().length === 1, "the first prompt");
    await until(() => h.statusesFor("s7-a").includes("running"), "the first running status");
    h.clock.advance(1_000);
    const second = h.created("s7-b", "테스트 상태 알려줘");
    await until(() => h.statusesFor("s7-b").includes("queued"), "the queued second job");
    h.clock.advance(599_000);
    const firstResult = await first;
    assert.equal(firstResult.disposition, "outcome_unknown");
    assert.equal(h.prompts().length, 1, "the second job never writes while the body is still streaming");
    await until(() => h.statusesFor("s7-b").includes("body_wait"), "the second job waits for an idle body");
    h.wakeState({ isStreaming: false });
    await until(() => h.prompts().length === 2, "the second prompt after the state wakeup");
    h.clock.advance(1_000);
    assert.equal((await second).disposition, "delivered");
    assert.equal(h.prompts().length, 2, "exactly one second prompt");

    let framesAtClose = null;
    let guardedHarness;
    guardedHarness = await handoffHarness({
      beforeBodyWrite: async () => { throw Object.assign(new Error("backing turn is unsettled"), { code: "LIVE_UNSAFE" }); },
      onGuardRefused: () => {
        framesAtClose = guardedHarness.appended.length;
        guardedHarness.live.close();
      },
    });
    const refused = guardedHarness.created("s7-guard-a", "배포 상태 알려줘");
    const queued = guardedHarness.created("s7-guard-b", "테스트 상태 알려줘");
    const [refusedResult, queuedResult] = await Promise.all([refused, queued]);
    assert.equal(refusedResult.disposition, "guard_refused");
    assert.equal(refusedResult.code, "LIVE_UNSAFE");
    assert.equal(queuedResult.disposition, "closed");
    assert.equal(guardedHarness.prompts().length, 0, "a guard failure writes no prompt");
    assert.equal(guardedHarness.statusesFor("s7-guard-a").filter((status) => status === "guard_refused").length, 1);
    assert.equal(guardedHarness.appended.length, framesAtClose, "no append after onGuardRefused starts");
  });

  it("scenario 12: excludes the FIFO wait from the body idle deadline and prompts at 605 s", { timeout: 25_000 }, async () => {
    const h = await handoffHarness({
      bodyOptions: {
        completionsForPrompt: (count) => (count === 1 ? [{ atMs: 700_000, publish: true }] : [{ atMs: 1_000, publish: true }]),
      },
    });
    const first = h.created("s12-a", "배포 상태 알려줘");
    await until(() => h.prompts().length === 1, "the first prompt");
    await until(() => h.statusesFor("s12-a").includes("running"), "the first running status");
    h.clock.advance(1_000);
    const second = h.created("s12-b", "테스트 상태 알려줘");
    h.clock.advance(599_000);
    assert.equal((await first).disposition, "outcome_unknown");
    await until(() => h.statusesFor("s12-b").includes("body_wait"), "the second job waits for idle");
    assert.equal(h.prompts().length, 1);
    h.clock.advance(5_000);
    h.wakeState({ isStreaming: false });
    await until(() => h.prompts().length === 2, "the second prompt at 605 s");
    assert.equal(h.clock.now(), 605_000, "the idle wakeup, not a fixed poll, released the write");
    h.clock.advance(1_000);
    assert.equal((await second).disposition, "delivered");
    assert.equal(h.prompts().length, 2, "exactly one second prompt");
    assert.equal(h.texts().filter((text) => text.includes("지금 본체가 다른 작업 중이야")).length, 0, "no body_busy refusal after the FIFO wait");
  });
});

// -------------------------------------------------------------------------------------------------
// Scenario 8: the real RTC input_transcript.added path uses the shared fake clock.
// -------------------------------------------------------------------------------------------------
describe("offline async E2E: real RTC transcript path", () => {
  it("scenario 8: merges 900 ms fragments after 2,000 ms of quiet and keeps only the recent 5,000 ms tail", { timeout: 20_000 }, async () => {
    const h = await callHarness({ bodyOptions: { completionAtMs: 1_000 } });
    assert.equal(h.call.state, "LIVE");
    h.rtcTranscript("빌드");
    h.rtcDelegation("s8-a", "");
    await tick();
    assert.equal(h.prompts().length, 0, "no early write inside the merge window");
    h.clock.advance(900);
    h.rtcTranscript("테스트");
    h.clock.advance(1_999);
    await tick();
    assert.equal(h.prompts().length, 0, "the second fragment restarts the 2,000 ms quiet window");
    h.clock.advance(1);
    await until(() => h.prompts().length === 1, "the merged prompt");
    assert.equal(promptBody(h.prompts()[0]), "빌드 테스트");
    h.clock.advance(1_000);
    await until(() => h.results.length === 1, "the merged job result");
    assert.equal(h.results[0].disposition, "delivered");

    h.rtcTranscript("첫번째");
    h.clock.advance(5_000);
    h.rtcTranscript("두번째");
    h.rtcDelegation("s8-b", "");
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 2, "the recent-tail prompt");
    assert.equal(promptBody(h.prompts()[1]), "두번째");
    assert.doesNotMatch(promptBody(h.prompts()[1]), /첫번째/u);
  });
});

// -------------------------------------------------------------------------------------------------
// Scenario 9: a held admission speaks once and still writes one prompt before the next job.
// -------------------------------------------------------------------------------------------------
describe("offline async E2E: held admission", () => {
  it("scenario 9: delivers a held first job with one held speech and then runs the second", { timeout: 20_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { promptPlan: (count) => (count === 1 ? "held" : "normal"), completionAtMs: 1_000 } });
    const first = h.created("s9-a", "배포 상태 알려줘");
    await until(() => h.prompts().length === 1, "the held prompt");
    await until(() => h.texts().includes("본체가 요청을 보관 중이야. 풀리면 이어서 할게."), "the held speech");
    assert.equal(h.statusesFor("s9-a").filter((status) => status === "held").length, 1, "one held status");
    const second = h.created("s9-b", "테스트 상태 알려줘");
    h.body.state.isStreaming = true;
    h.body.state.turn_epoch += 1;
    h.publishNow();
    h.body.state.isStreaming = false;
    h.emitCompletion(h.body.state.turn_epoch);
    const firstResult = await first;
    assert.equal(firstResult.disposition, "delivered");
    assert.equal(h.prompts().length, 1, "a held admission keeps its single prompt");
    await until(() => h.prompts().length === 2, "the second prompt after the held job");
    h.clock.advance(1_000);
    assert.equal((await second).disposition, "delivered");
    assert.equal(h.prompts().length, 2);
    assert.equal(promptBody(h.prompts()[1]), "테스트 상태 알려줘");
  });
});

// -------------------------------------------------------------------------------------------------
// Scenarios 10, 11, 13, 14, 19, 20: one prompt per empty/explicit split, no fragment bleed.
// -------------------------------------------------------------------------------------------------
describe("offline async E2E: utterance split binding", () => {
  it("scenario 10: keeps a 900 ms later explicit body's text out of the earlier empty prompt", { timeout: 20_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { completionAtMs: 1_000 } });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: CALL_EPOCH, at: 0 });
    const empty = h.created("s10-a", "");
    h.clock.advance(900);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: CALL_EPOCH });
    const explicit = h.created("s10-b", "테스트해");
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 1, "the earlier empty prompt");
    assert.equal(promptBody(h.prompts()[0]), "빌드해");
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2, "the explicit prompt");
    assert.deepEqual(bodies(h), ["빌드해", "테스트해"]);
    h.clock.advance(1_000);
    const [emptyResult, explicitResult] = await Promise.all([empty, explicit]);
    assert.equal(emptyResult.disposition, "delivered");
    assert.equal(explicitResult.disposition, "delivered");
    assert.equal(countOf(bodies(h), "빌드해"), 1);
    assert.equal(countOf(bodies(h), "테스트해"), 1);
  });

  it("scenario 11: assigns two empty delegations at 900 ms to one fragment each with no ask_again", { timeout: 20_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { completionAtMs: 1_000 } });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: CALL_EPOCH, at: 0 });
    const first = h.created("s11-a", "");
    h.clock.advance(900);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: CALL_EPOCH });
    const second = h.created("s11-b", "");
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 1, "the first empty prompt");
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2, "the second empty prompt");
    h.clock.advance(1_000);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.disposition, "delivered");
    assert.equal(secondResult.disposition, "delivered");
    assert.deepEqual(bodies(h), ["빌드해", "테스트해"]);
    assert.equal(h.statuses.some((status) => status.disposition === "ask_again"), false);
  });

  it("scenario 13: splits a 500 ms group for an explicit B, and merges it without B", { timeout: 20_000 }, async () => {
    const split = await handoffHarness({ bodyOptions: { completionAtMs: 1_000 } });
    split.live.noteOwnerUtterance({ text: "빌드해", callEpoch: CALL_EPOCH, at: 0 });
    const empty = split.created("s13-a", "");
    split.clock.advance(500);
    split.live.noteOwnerUtterance({ text: "테스트해", callEpoch: CALL_EPOCH });
    const explicit = split.created("s13-b", "테스트해");
    split.clock.advance(1_500);
    await until(() => split.prompts().length === 1, "the empty prompt of the split group");
    assert.equal(promptBody(split.prompts()[0]), "빌드해");
    split.clock.advance(1_000);
    await until(() => split.prompts().length === 2, "the explicit prompt of the split group");
    assert.equal(promptBody(split.prompts()[1]), "테스트해");
    split.clock.advance(1_000);
    await Promise.all([empty, explicit]);
    assert.equal(countOf(bodies(split), "빌드해"), 1);
    assert.equal(countOf(bodies(split), "테스트해"), 1);

    const merged = await handoffHarness({ bodyOptions: { completionAtMs: 1_000 } });
    merged.live.noteOwnerUtterance({ text: "빌드해", callEpoch: CALL_EPOCH, at: 0 });
    const single = merged.created("s13-solo", "");
    merged.clock.advance(500);
    merged.live.noteOwnerUtterance({ text: "테스트해", callEpoch: CALL_EPOCH });
    merged.clock.advance(2_000);
    await until(() => merged.prompts().length === 1, "the merged prompt without an explicit body");
    assert.equal(promptBody(merged.prompts()[0]), "빌드해 테스트해");
    merged.clock.advance(1_000);
    assert.equal((await single).disposition, "delivered");
    assert.equal(merged.prompts().length, 1, "both fragments travel in exactly one prompt");
  });

  it("scenario 14: gives two 500 ms empty delegations their own fragments in arrival order", { timeout: 20_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { completionAtMs: 1_000 } });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: CALL_EPOCH, at: 0 });
    const first = h.created("s14-a", "");
    h.clock.advance(500);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: CALL_EPOCH });
    const second = h.created("s14-b", "");
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 1, "the first 500 ms empty prompt");
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2, "the second 500 ms empty prompt");
    h.clock.advance(1_000);
    await Promise.all([first, second]);
    assert.deepEqual(bodies(h), ["빌드해", "테스트해"]);
    assert.equal(h.statuses.some((status) => status.disposition === "ask_again"), false);
  });

  it("scenario 19: delivers the leading fragment once through B and leaves the rest to A", { timeout: 20_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { completionAtMs: 1_000 } });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: CALL_EPOCH, at: 0 });
    const empty = h.created("s19-a", "");
    h.clock.advance(500);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: CALL_EPOCH });
    const explicit = h.created("s19-b", "빌드해");
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 1, "the empty prompt after the leading fragment is taken");
    assert.equal(promptBody(h.prompts()[0]), "테스트해");
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2, "the explicit leading-fragment prompt");
    assert.equal(promptBody(h.prompts()[1]), "빌드해");
    h.clock.advance(1_000);
    await Promise.all([empty, explicit]);
    assert.equal(countOf(bodies(h), "빌드해"), 1, "the leading instruction is delivered exactly once");
    assert.equal(bodies(h).length, 2);
  });

  it("scenario 20: delivers a joined explicit body once and keeps the later fragment for A", { timeout: 20_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { completionAtMs: 1_000 } });
    h.live.noteOwnerUtterance({ text: "빌드", callEpoch: CALL_EPOCH, at: 0 });
    h.live.noteOwnerUtterance({ text: "실행해", callEpoch: CALL_EPOCH, at: 100 });
    const empty = h.created("s20-a", "");
    h.clock.advance(300);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: CALL_EPOCH });
    const explicit = h.created("s20-b", "빌드 실행해");
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 1, "the empty prompt after the joined span is taken");
    assert.equal(promptBody(h.prompts()[0]), "테스트해");
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2, "the joined-span prompt");
    assert.equal(promptBody(h.prompts()[1]), "빌드 실행해");
    h.clock.advance(1_000);
    await Promise.all([empty, explicit]);
    assert.equal(countOf(bodies(h), "빌드 실행해"), 1, "the joined instruction is delivered exactly once");
    assert.equal(bodies(h).length, 2);
  });
});

// -------------------------------------------------------------------------------------------------
// Scenarios 15, 16, 17, 18: capacity, preemption, and active aliases.
// -------------------------------------------------------------------------------------------------
describe("offline async E2E: capacity, preemption, and aliases", () => {
  it("scenario 15: refuses an explicit body after seven jobs plus an empty reservation", { timeout: 30_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { state: { isStreaming: true }, completionAtMs: 1_000 } });
    for (let index = 0; index < HANDOFF_LIMITS.queue - 1; index += 1) {
      void h.created(`s15-${index}`, `작업 ${index}`);
    }
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: CALL_EPOCH, at: 0 });
    const reserved = h.created("s15-empty", "");
    h.clock.advance(900);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: CALL_EPOCH });
    const refused = await h.created("s15-refused", "테스트해");
    assert.equal(refused.disposition, "queue_full");
    assert.equal(refused.reason, "capacity");
    assert.equal(h.prompts().length, 0, "the refusal writes nothing");
    h.wakeState({ isStreaming: false });
    for (let index = 1; index <= HANDOFF_LIMITS.queue; index += 1) {
      await until(() => h.prompts().length === index, `queue prompt ${index}`);
      h.clock.advance(1_000);
    }
    await until(() => h.statusesFor("s15-empty").includes("completed"), "the reserved empty job completes");
    assert.equal(h.prompts().length, 8, "eight accepted jobs, eight prompts");
    assert.equal(promptBody(h.prompts()[7]), "빌드해", "the reservation keeps its own fragment");
    assert.equal(h.framesFor("s15-refused").length, 1);
    assert.equal((await reserved).disposition, "delivered");
  });

  it("scenario 16: lets an explicit B preempt an empty reservation and keeps B before C", { timeout: 20_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { state: { isStreaming: true }, completionAtMs: 1_000 } });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: CALL_EPOCH, at: 0 });
    const empty = h.created("s16-a", "");
    const later = h.created("s16-c", "테스트");
    const preempting = h.created("s16-b", "빌드해");
    const emptyResult = await empty;
    assert.equal(emptyResult.disposition, "duplicate_ignored");
    assert.equal(emptyResult.aliasedTo, "s16-b");
    assert.equal(h.framesFor("s16-a").length, 0, "the preempted empty reservation writes no prompt or speech");
    assert.equal(h.statusesFor("s16-b").includes("accepted"), true, "B inherits A's reserved position");
    h.wakeState({ isStreaming: false });
    await until(() => h.prompts().length === 1, "the preempting prompt");
    assert.equal(promptBody(h.prompts()[0]), "빌드해");
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2, "the later prompt");
    assert.equal(promptBody(h.prompts()[1]), "테스트");
    h.clock.advance(1_000);
    await Promise.all([preempting, later]);
    assert.deepEqual(bodies(h), ["빌드해", "테스트"], "prompt order is B then C");
    assert.equal(h.prompts().length, 2, "A adds no extra write");
  });

  it("scenario 17: silences an alias of the running request and lets the empty job keep another fragment", { timeout: 20_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { completionsForPrompt: (count) => (count === 1 ? [{ atMs: 20_000, publish: true }] : [{ atMs: 1_000, publish: true }]) } });
    const running = h.created("s17-run", "테스트해");
    await until(() => h.prompts().length === 1, "the running prompt");
    await until(() => h.statusesFor("s17-run").includes("running"), "the running status");
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: CALL_EPOCH, at: 0 });
    const empty = h.created("s17-a", "");
    h.clock.advance(900);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: CALL_EPOCH });
    const alias = h.created("s17-b", "테스트해");
    await tick();
    assert.equal(h.framesFor("s17-b").length, 0, "the running alias speaks nothing");
    h.clock.advance(20_000);
    await until(() => h.prompts().length === 2, "the empty prompt after the running job");
    assert.equal(promptBody(h.prompts()[1]), "빌드해");
    h.clock.advance(1_000);
    await Promise.all([running, empty]);
    const aliasResult = await alias;
    assert.equal(aliasResult.disposition, "duplicate_ignored");
    assert.equal(aliasResult.aliasedTo, "s17-run");
    assert.equal(h.prompts().length, 2);
  });

  it("scenario 18: gives an explicit alias no extra prompt and later binds an empty C to the fresh fragment", { timeout: 20_000 }, async () => {
    const h = await handoffHarness({ bodyOptions: { completionsForPrompt: (count) => (count === 1 ? [{ atMs: 20_000, publish: true }] : [{ atMs: 1_000, publish: true }]) } });
    const running = h.created("s18-run", "테스트해");
    await until(() => h.prompts().length === 1, "the running prompt");
    await until(() => h.statusesFor("s18-run").includes("running"), "the running status");
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: CALL_EPOCH, at: 0 });
    const alias = h.created("s18-b", "테스트해");
    h.clock.advance(900);
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: CALL_EPOCH });
    const late = h.created("s18-c", "");
    h.clock.advance(20_000);
    await until(() => h.prompts().length === 2, "the late empty prompt");
    assert.equal(promptBody(h.prompts()[1]), "빌드해");
    h.clock.advance(1_000);
    await Promise.all([running, late]);
    const aliasResult = await alias;
    assert.equal(aliasResult.disposition, "duplicate_ignored");
    assert.equal(h.prompts().length, 2, "B adds no extra prompt");
    assert.equal(h.framesFor("s18-b").length, 0);
  });
});

// -------------------------------------------------------------------------------------------------
// Scenario 21: real RTC event path at 4,096 tombstones; the re-received alias is not blocked.
// -------------------------------------------------------------------------------------------------
describe("offline async E2E: tombstone saturation over RTC", () => {
  it("scenario 21: re-receives an untombstoned alias after A terminates and announces the new call once", { timeout: 120_000 }, async () => {
    const h = await callHarness({ bodyOptions: { completionAtMs: 1_000 } });
    assert.equal(h.call.state, "LIVE");
    const live = h.live();
    for (let index = 0; index < HANDOFF_LIMITS.tombstones - 1; index += 1) {
      await live.delegationCreated(created(`s21-fill-${index}`, ""), context);
    }
    h.rtcDelegation("s21-a", "배포 상태 알려줘");
    await until(() => h.prompts().length === 1, "the active prompt before saturation");
    h.rtcDelegation("s21-b", "배포 상태 알려줘");
    await tick();
    assert.equal(h.frames().filter((event) => event.delegation_item_id === "s21-b").length, 0, "the active alias speaks nothing");
    h.clock.advance(1_000);
    await until(() => h.results.some((result) => result.delegationItemId === "s21-a" && result.disposition === "delivered"), "A terminates");
    await until(() => h.results.some((result) => result.delegationItemId === "s21-b"), "the alias result");
    assert.equal(h.call.snapshot().delegated.some((row) => row.key.endsWith(":s21-b")), false, "the delegated map no longer blocks B");
    const alias = h.results.find((result) => result.delegationItemId === "s21-b");
    assert.equal(alias.disposition, "duplicate_ignored");
    assert.equal(alias.tombstoneRecorded, false, "the saturated tombstone set never recorded B");
    assert.equal(describeCallEvent("delegation-result", alias).includes("speech="), false, "an alias result carries no speech token");
    const promptsAfterA = h.prompts().length;
    const framesAfterA = h.frames().length;
    h.rtcDelegation("s21-b", "배포 상태 알려줘");
    await until(() => h.results.filter((result) => result.delegationItemId === "s21-b").length === 2, "the re-received alias result");
    const replayed = h.results.filter((result) => result.delegationItemId === "s21-b").at(-1);
    assert.equal(replayed.disposition, "queue_full");
    assert.equal(replayed.reason, "tombstone_saturated");
    assert.match(describeCallEvent("delegation-result", replayed), /reason=tombstone_saturated/u);
    assert.equal(h.results.filter((result) => result.reason === "tombstone_saturated").length, 1, "exactly one saturated result log");
    assert.equal(h.prompts().length, promptsAfterA, "the saturated re-receipt writes no prompt");
    const newFrames = h.frames().slice(framesAfterA);
    assert.equal(newFrames.length, 1, "exactly one new-call announcement");
    assert.equal(frameText(newFrames[0]), QUEUE_FULL_TEXT.tombstone_saturated);
  });
});
