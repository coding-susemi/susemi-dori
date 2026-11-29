// allow: SIZE_OK - one contract suite for one handoff state machine: the acceptance matrix
// (per-session FIFO, intake binding, spoken statuses, pre-write guard, soft/hard deadlines, single
// wire frame, pagination, UTF-8 split, strict steer, confirm-channel cancel) shares one fake body
// endpoint and one fake clock harness.
//
// Contract tests for plan Todo 4 (clientManagedHandoffs -> voice/bridge). The body is the repo's
// contract fake speaking the line protocol over a local pipe; no real body, Discord, or network is
// touched. Every delay runs on the bounded fake clock; real time only bounds test completion.
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { connectPlain, feedEvent, refusal, startFakeEndpoint, success } from "./support/fake-endpoint.mjs";
import { createClient } from "../src/adapters/body-endpoint/client.mjs";
import { createBodyPort } from "../src/adapters/body-endpoint/port.mjs";
import { HANDOFF_LIMITS, HandoffError, createLiveHandoff, splitSpeakable } from "../bridge/live-handoff.mjs";

const OWNER = "682201334220324894";
const BOT = "999999999999999999";
const CONFIRM_CHANNEL = "1471365370723176550";
const HOME_CHANNEL = "1498069129964552404";
const BUILD = "fixture-build";
const CLEANUPS = [];

after(async () => {
  for (const cleanup of CLEANUPS.splice(0).reverse()) await cleanup();
});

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

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function until(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await tick();
  }
}

/** Bounded guard: a teardown that never settles fails the test instead of hanging the suite. */
function guarded(promise, timeoutMs = 1_000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("delegation did not settle after close")), timeoutMs);
      timer.unref?.();
    }),
  ]);
}

const assistant = (id, text, stopReason = "endTurn") => ({ id, type: "message", message: { role: "assistant", stopReason, content: [{ type: "text", text }] } });

function deliveryFor(clientMessageId, message, answer, stopReason = "endTurn") {
  return [
    { id: `admission-${clientMessageId}`, type: "custom", customType: "rpc_client_message_admission", data: { clientMessageId } },
    { id: `user-${clientMessageId}`, type: "message", message: { role: "user", content: [{ type: "text", text: message }], clientMessageId } },
    assistant(`answer-${clientMessageId}`, answer, stopReason),
  ];
}

function history({ before = 0, after: afterCount = 0 } = {}) {
  return {
    prefix: Array.from({ length: before }, (_, index) => assistant(`before-${index}`, `이전 ${index}`)),
    // Our turn ends at the next user message; later assistant messages belong to that next turn.
    suffix: [
      { id: "later-user", type: "message", message: { role: "user", content: [{ type: "text", text: "이후 작업" }], clientMessageId: "voice-other" } },
      ...Array.from({ length: afterCount }, (_, index) => assistant(`after-${index}`, `이후 ${index}`)),
    ],
  };
}

async function harness(t, options = {}) {
  const clock = fakeClock();
  const state = {
    isStreaming: false,
    turn_epoch: 5,
    compacting: false,
    editor_has_draft: false,
    paused: false,
    voiceStrictSteerVersion: 1,
    voiceStrictSteerBuild: BUILD,
    ...options.state,
  };
  const pages = history({ before: options.padBefore ?? 0, after: options.padAfter ?? 0 });
  const received = [];
  const appended = [];
  const notices = [];
  const audit = [];
  const statuses = [];
  const conns = [];
  const peers = new Set();
  const flags = { entriesFail: false };
  const completions = options.completions ?? null;
  const answer = options.answer ?? "작업이 끝났어.";
  let visible = [];
  let delivery = [];
  let promptCount = 0;
  let subscriptionCount = 0;
  let seq = 0;
  const generation = Symbol("body-generation-1");

  const publish = () => { visible = [...pages.prefix, ...delivery, ...pages.suffix]; };

  const fake = await startFakeEndpoint({
    get_state: (command) => success(command, state),
    subscribe: (command, socketPeer) => {
      subscriptionCount += 1;
      peers.add(socketPeer);
      return success(command, { cursor: 0 });
    },
    prompt: (command) => {
      received.push(command);
      promptCount += 1;
      const plan = options.promptPlan?.(promptCount, command) ?? "normal";
      delivery = deliveryFor(command.clientMessageId, command.message, answer, options.answerStopReason ?? "endTurn");
      if (plan === "silent") {
        publish();
        return null;
      }
      if (plan.startsWith("refuse:")) return refusal(command, plan.slice("refuse:".length), "fixture refusal", "wait");
      if (plan === "held") return success(command, { disposition: "held" });
      state.isStreaming = true;
      state.turn_epoch += 1;
      if (options.publishAt === "prompt") publish();
      const scheduled = options.completionsForPrompt?.(promptCount) ?? completions ?? [{ atMs: options.completionAtMs ?? 1_000, publish: true }];
      for (const planForPrompt of scheduled) {
        clock.setTimeout(() => {
          if (planForPrompt.publish !== false) publish();
          if (planForPrompt.idle !== false) state.isStreaming = false;
          seq += 1;
          for (const peer of peers) peer.send(feedEvent(seq, "completion", { turn_epoch: state.turn_epoch }));
        }, planForPrompt.atMs);
      }
      return success(command, { disposition: "started" });
    },
    steer: (command) => {
      received.push(command);
      return success(command, { disposition: "queued" });
    },
    interrupt: (command) => {
      received.push(command);
      return success(command, { interrupted: true, turnId: command.turnId });
    },
    get_entries: (command) => {
      if (flags.entriesFail) {
        return { id: command.id, type: "response", command: "get_entries", success: false, error: "read failed", errorCode: "BODY_ENDPOINT_REJECTED" };
      }
      const end = command.before === undefined ? visible.length : Math.max(0, visible.findIndex((entry) => entry.id === command.before));
      const start = Math.max(0, end - command.tail);
      const page = visible.slice(start, end);
      const nextBefore = start > 0 ? visible[start].id : undefined;
      return success(command, { entries: page, hasMore: start > 0, ...(nextBefore === undefined ? {} : { next_before: nextBefore }) });
    },
  });
  CLEANUPS.push(() => fake.close());

  const defaultConnect = async () => {
    const socket = await connectPlain(fake.path);
    const conn = {
      client: createClient(socket, { timeoutMs: options.requestTimeoutMs ?? 2_000 }),
      socket,
      generation,
      close: () => socket.destroy(),
    };
    conns.push(conn);
    return conn;
  };
  const connect = options.connect ?? options.connectFactory?.(fake) ?? defaultConnect;

  const live = createLiveHandoff({
    clock,
    connectBody: connect,
    appendSpeakable: (event) => {
      const fault = options.appendFault?.(appended.length + 1, event);
      if (fault !== undefined) {
        const error = new Error("append failed");
        error.code = fault.code;
        throw error;
      }
      appended.push(event);
    },
    expectedSteerBuild: () => (options.steerBuild === undefined ? BUILD : options.steerBuild),
    confirmation: options.confirmation,
    onNotice: (notice) => notices.push(notice),
    onAudit: (row) => audit.push(row),
    onStatus: (status) => statuses.push(status),
    ...(options.noGuard === true ? {} : { beforeBodyWrite: options.beforeBodyWrite ?? (async () => {}) }),
    ...(options.onGuardRefused === undefined ? {} : { onGuardRefused: options.onGuardRefused }),
    ...(options.noProbe === true ? {} : { settlementProbe: options.settlementProbe ?? (() => ({ unsettledTurn: false })) }),
    ...(options.screenAvailable === undefined ? {} : { screenAvailable: options.screenAvailable }),
  });
  CLEANUPS.push(() => live.close());

  return {
    clock, fake, live, state, received, appended, notices, audit, statuses, conns, flags,
    prompts: () => received.filter((entry) => entry.type === "prompt"),
    steers: () => received.filter((entry) => entry.type === "steer"),
    interrupts: () => received.filter((entry) => entry.type === "interrupt"),
    subscriptions: () => subscriptionCount,
    texts: () => appended.map((event) => event.content[0].text),
    publishNow: () => publish(),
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

const created = (id, text) => ({ kind: "delegation.created", delegationItemId: id, text });
const statusesFor = (h, id) => h.statuses.filter((status) => status.delegationItemId === id).map((status) => status.disposition);
/** Every status that ends a record's lifecycle; a record may emit exactly one of these. */
const TERMINAL_STATUSES = new Set(["completed", "failed", "guard_refused", "connect_failed", "body_paused", "body_busy", "outcome_unknown", "queue_full", "input_refused", "ask_again", "closed"]);
const terminalStatusesFor = (h, id) => statusesFor(h, id).filter((status) => TERMINAL_STATUSES.has(status));
const framesFor = (h, id) => h.appended.filter((event) => event.delegation_item_id === id).map((event) => event.content[0].text);

/** Drains `count` FIFO jobs one completion at a time (each prompt completes after 1 s). */
async function drainJobs(h, count, timeoutMs = 10_000) {
  for (let index = 0; index < count; index += 1) {
    await until(() => h.prompts().length === index + 1, timeoutMs);
    h.clock.advance(1_000);
    await tick();
  }
}

/**
 * Socket-free handoff over a stub client: exactly the three commands a guarded write uses are
 * answered, and the prompt records the fake-clock instant it reached the wire. The settlement
 * probe is the only decision input, so a test can pin the pre-write boundary without a socket.
 */
function stubHandoff(options = {}) {
  const clock = options.clock ?? fakeClock();
  const prompts = [];
  const statuses = [];
  const appended = [];
  const client = {
    onEvent() { return () => {}; },
    async request(type, fields) {
      if (type === "get_state") {
        return { isStreaming: false, turn_epoch: 5, compacting: false, editor_has_draft: false, paused: false };
      }
      if (type === "subscribe") return { cursor: 0 };
      if (type === "prompt") {
        prompts.push(clock.now());
        return options.prompt === undefined ? { disposition: "input_refused" } : options.prompt(fields);
      }
      throw new Error(`stub client received unexpected command ${type}`);
    },
  };
  const live = createLiveHandoff({
    clock,
    connectBody: async () => ({ client, generation: Symbol("stub-body"), close: () => {} }),
    appendSpeakable: (event) => { appended.push(event); },
    beforeBodyWrite: options.beforeBodyWrite ?? (() => undefined),
    ...(options.settlementProbe === undefined ? {} : { settlementProbe: options.settlementProbe }),
    onStatus: (status) => { statuses.push(status); },
  });
  CLEANUPS.push(() => live.close());
  const terminal = (id) => statuses
    .filter((status) => status.delegationItemId === id)
    .map((status) => status.disposition)
    .filter((status) => TERMINAL_STATUSES.has(status));
  return { clock, live, prompts, statuses, appended, terminal };
}

function isolatedConfirmation(wait, overrides = {}) {
  return {
    channel: { channelId: CONFIRM_CHANNEL, parentId: null, guildId: "guild", isDMBased: false },
    ownerId: OWNER,
    botId: BOT,
    wait,
    ...overrides,
  };
}

const ownerReply = (overrides = {}) => ({
  authorId: OWNER,
  isBot: false,
  channelId: CONFIRM_CHANNEL,
  createdTimestamp: 1,
  content: "확인",
  mentions: [],
  ...overrides,
});

/** The fake received the prompt; a same-socket round trip then proves the client admitted it. */
async function admitted(h) {
  await until(() => h.prompts().length === 1);
  await h.conns[0].client.request("get_state");
}

describe("live handoff delivery", () => {
  it("delivers a 127 s turn through 200+ paged entries with one wire prompt frame", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, {
      padAfter: 205,
      completions: [{ atMs: 40_000, publish: false }, { atMs: 127_000, publish: true }],
    });
    const pending = h.live.delegationCreated(created("dlg_127", "배포 상태 알려줘"), { callEpoch: 1, bodySession: "sess-1" });
    await admitted(h);
    assert.equal(h.prompts().length, 1, "exactly one wire prompt frame");
    assert.equal(h.subscriptions(), 1, "subscribe happens before the write");
    assert.deepEqual(statusesFor(h, "dlg_127"), ["accepted", "running"]);
    assert.equal(h.statuses.filter((status) => status.delegationItemId === "dlg_127" && status.disposition === "progress").length, 0, "no progress status before the 120 s soft notice");

    h.clock.advance(40_000);
    await tick();
    assert.equal(h.notices.length, 0, "an unrelated completion is ignored, not announced");

    h.clock.advance(80_000);
    await until(() => h.notices.length === 1);
    assert.equal(h.notices[0].kind, "soft_pending");
    assert.equal(h.notices[0].clientMessageId, h.prompts()[0].clientMessageId);
    await until(() => h.texts().includes("아직 본체가 작업 중이야. 조금만 더 기다려 줘"));
    const progressStatuses = h.statuses.filter((status) => status.delegationItemId === "dlg_127" && status.disposition === "progress");
    assert.equal(progressStatuses.length, 1, "the 120 s soft notice emits exactly one progress status");
    assert.deepEqual(
      { queueDepth: progressStatuses[0].queueDepth, position: progressStatuses[0].position },
      { queueDepth: 1, position: 0 },
      "the progress status carries the queue depth and position",
    );
    assert.deepEqual(statusesFor(h, "dlg_127"), ["accepted", "running", "progress"]);

    h.clock.advance(7_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
    assert.equal(result.clientMessageId, h.prompts()[0].clientMessageId);
    assert.equal(result.speechText, "작업이 끝났어.");
    assert.equal(result.speech_delivered, true);
    assert.deepEqual(h.texts(), [
      "알겠어, 맡아둘게.",
      "이제 시작할게.",
      "아직 본체가 작업 중이야. 조금만 더 기다려 줘",
      "끝났어. 작업이 끝났어.",
    ]);
    assert.deepEqual(statusesFor(h, "dlg_127"), ["accepted", "running", "progress", "completed"]);
    assert.equal(
      h.statuses.filter((status) => status.delegationItemId === "dlg_127" && status.disposition === "progress").length,
      1,
      "the progress status is emitted exactly once and never repeats after completion",
    );
    assert.equal(
      h.statuses.filter((status) => status.delegationItemId === "dlg_127" && status.disposition === "completed").length,
      1,
      "the terminal lifecycle status is emitted exactly once",
    );
    assert.equal(h.prompts().length, 1);
  });

  it("delivers at the 599 s boundary without a hard-deadline outcome", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completions: [{ atMs: 599_000, publish: true }] });
    const pending = h.live.delegationCreated(created("dlg_599", "배포 상태 알려줘"), { callEpoch: 1, bodySession: "sess" });
    await admitted(h);
    h.clock.advance(120_000);
    await until(() => h.notices.length === 1);
    h.clock.advance(479_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
    assert.equal(h.prompts().length, 1);
  });

  it("reports outcome unknown at the 600 s hard deadline and never resends", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completions: [{ atMs: 700_000, publish: true }] });
    const pending = h.live.delegationCreated(created("dlg_600", "배포 상태 알려줘"), { callEpoch: 1, bodySession: "sess" });
    await admitted(h);
    h.clock.advance(120_000);
    await until(() => h.notices.length === 1);
    h.clock.advance(481_000);
    const result = await pending;
    assert.equal(result.disposition, "outcome_unknown");
    assert.equal(result.say, "본체가 작업을 끝냈는지 확인하지 못했어. 같은 요청은 다시 보내지는 않았어");
    assert.equal(result.speech_delivered, true);
    assert.deepEqual(h.texts(), [
      "알겠어, 맡아둘게.",
      "이제 시작할게.",
      "아직 본체가 작업 중이야. 조금만 더 기다려 줘",
      "본체가 작업을 끝냈는지 확인하지 못했어. 같은 요청을 다시 보내지는 않았어",
    ]);
    h.clock.advance(100_000);
    await tick();
    assert.equal(h.prompts().length, 1, "zero resend after the hard deadline");
    assert.equal(h.interrupts().length, 0, "a deadline never cancels");
  });

  it("reconciles WRITE_OUTCOME_UNKNOWN by reading the delivery record, never resending", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, {
      requestTimeoutMs: 40,
      promptPlan: (count) => (count === 1 ? "silent" : "normal"),
      publishAt: "prompt",
      completionAtMs: 5_000,
    });
    const pending = h.live.delegationCreated(created("dlg_unknown", "배포 상태 알려줘"), { callEpoch: 1, bodySession: "sess" });
    const result = await pending;
    assert.equal(result.disposition, "delivered");
    assert.equal(h.prompts().length, 1, "the uncertain write was confirmed by get_entries, not resent");
    assert.equal(h.prompts()[0].type, "prompt");
  });

  it("accepts a body refusal once and returns it as a value", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { promptPlan: () => "refuse:session_busy" });
    const result = await h.live.delegationCreated(created("dlg_refused", "배포"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(result.disposition, "session_busy");
    assert.equal(h.prompts().length, 1);
    assert.equal(result.speech_delivered, true);
    assert.deepEqual(h.texts(), ["알겠어, 맡아둘게.", "본체가 다른 작업 중이야. 끝난 뒤에 다시 말해 줘."]);
  });

  it("refuses to write to a paused body", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { state: { paused: true } });
    const result = await h.live.delegationCreated(created("dlg_paused", "배포"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(result.disposition, "body_paused");
    assert.equal(h.prompts().length, 0);
    assert.deepEqual(h.texts(), ["알겠어, 맡아둘게.", "본체가 멈춰 있어. 화면에서 다시 켜 줘"]);
  });

  for (const [name, state] of [["compacting", { compacting: true }], ["holding an editor draft", { editor_has_draft: true }]]) {
    it(`waits out a body ${name} until the body_wait deadline`, { timeout: 10_000 }, async (t) => {
      const h = await harness(t, { state });
      const pending = h.live.delegationCreated(created("dlg_preflight", "배포"), { callEpoch: 1, bodySession: "sess" });
      await until(() => h.texts().includes("본체가 아직 작업 중이라 기다릴게."));
      assert.equal(h.prompts().length, 0, "an entry into body_wait never writes");
      assert.deepEqual(statusesFor(h, "dlg_preflight"), ["accepted", "body_wait"]);
      h.clock.advance(HANDOFF_LIMITS.bodyWaitDeadlineMs);
      const result = await pending;
      assert.equal(result.disposition, "body_busy");
      assert.equal(result.speech_delivered, true);
      assert.equal(h.prompts().length, 0);
      assert.deepEqual(h.texts(), [
        "알겠어, 맡아둘게.",
        "본체가 아직 작업 중이라 기다릴게.",
        "지금 본체가 다른 작업 중이야. 끝난 뒤에 다시 말해 줘",
      ]);
    });
  }
});

describe("live handoff input binding", () => {
  it("binds one unconsumed owner utterance only after the 2,000 ms merge window", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "배포 상태 알려줘", callEpoch: 1, at: 0 });
    const pending = h.live.delegationCreated(created("dlg_empty", ""), { callEpoch: 1, bodySession: "sess" });
    await tick();
    h.clock.advance(1_999);
    await tick();
    assert.equal(h.prompts().length, 0, "no write before the 2,000 ms merge window closes");
    h.clock.advance(1);
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /배포 상태 알려줘/u);
    h.clock.advance(1_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
  });

  it("finalizes at 2,000 ms of quiet even while the owner keeps talking", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000, publishAt: "prompt" });
    h.live.noteOwnerUtterance({ text: "배포", callEpoch: 1, at: 0 });
    const pending = h.live.delegationCreated(created("dlg_cap", ""), { callEpoch: 1, bodySession: "sess" });
    await tick();
    for (const at of [500, 1_000, 1_500, 2_000, 2_500]) h.live.noteOwnerUtterance({ text: `부분${at}`, callEpoch: 1, at });
    h.clock.advance(4_499);
    await tick();
    assert.equal(h.prompts().length, 0, "no prompt before the last fragment is 2,000 ms old");
    h.clock.advance(1);
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /배포 부분500/u);
    assert.match(h.prompts()[0].message, /부분2500/u);
    h.clock.advance(1_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
    assert.equal(h.prompts().length, 1);
  });

  it("takes only the recent tail when a 5,000 ms silence splits the groups", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "첫번째", callEpoch: 1, at: 0 });
    h.clock.advance(5_000);
    h.live.noteOwnerUtterance({ text: "두번째", callEpoch: 1 });
    const pending = h.live.delegationCreated(created("dlg_ambiguous", ""), { callEpoch: 1, bodySession: "sess" });
    await tick();
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /두번째/u);
    assert.doesNotMatch(h.prompts()[0].message, /첫번째/u);
    h.clock.advance(1_000);
    assert.equal((await pending).disposition, "delivered");
  });

  it("asks again with zero writes when no owner utterance exists", { timeout: 10_000 }, async (t) => {
    const h = await harness(t);
    const result = await h.live.delegationCreated(created("dlg_none", ""), { callEpoch: 1, bodySession: "sess" });
    assert.equal(result.disposition, "ask_again");
    assert.equal(result.speech_delivered, true);
    assert.equal(h.prompts().length, 0);
    assert.equal(h.conns.length, 0, "no body connection is opened without content");
    assert.deepEqual(h.texts(), ["무엇을 말했는지 못 알아들었어. 다시 말해 줘"]);
  });
});

describe("live handoff speakable output", () => {
  it("splits a 501-byte Korean answer under the 500-byte ceiling across classified frames", { timeout: 10_000 }, async (t) => {
    const answer = "가".repeat(167);
    const h = await harness(t, { answer, completionAtMs: 1_000 });
    const pending = h.live.delegationCreated(created("dlg_500", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.clock.advance(1_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
    assert.deepEqual(h.texts().slice(0, 2), ["알겠어, 맡아둘게.", "이제 시작할게."]);
    const completionFrames = h.appended.slice(2);
    assert.ok(completionFrames.length >= 2, "the 501-byte answer needs more than one frame");
    for (const event of h.appended) {
      assert.equal(event.channel, "speakable");
      assert.ok(Buffer.byteLength(event.content[0].text, "utf8") <= HANDOFF_LIMITS.speakableBytes);
    }
    assert.ok(completionFrames.map((event) => event.content[0].text).join("").includes(answer));
    assert.equal(result.chunks.length, completionFrames.length);
    assert.equal(h.prompts().length, 1, "one prompt per job");
  });

  it("drops paths and tables before they reach the wire", { timeout: 10_000 }, async (t) => {
    const answer = "끝났어.\n저장 위치 C:\\기타 작업\\보고서";
    const h = await harness(t, { answer, completionAtMs: 1_000 });
    const pending = h.live.delegationCreated(created("dlg_clean", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.clock.advance(1_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
    assert.doesNotMatch(result.speechText, /C:|보고서/u);
    assert.match(result.speechText, /끝났어/u);
  });

  it("passes screenAvailable:false so the completion speech has no screen remark", { timeout: 10_000 }, async (t) => {
    const answer = "끝났어.\n상황판: C:/x";
    const h = await harness(t, { answer, completionAtMs: 1_000 });
    const pending = h.live.delegationCreated(created("dlg_screen", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.clock.advance(1_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
    assert.doesNotMatch(result.speechText, /화면에 적어 뒀어/u);
  });

  it("reports completed for a no_speech answer while the result keeps no_speech", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { answer: "상황판: C:/x", completionAtMs: 1_000 });
    const pending = h.live.delegationCreated(created("dlg_no_speech", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.clock.advance(1_000);
    const result = await pending;
    assert.equal(result.disposition, "no_speech");
    assert.equal(result.speechText, "");
    assert.deepEqual(statusesFor(h, "dlg_no_speech"), ["accepted", "running", "completed"]);
    assert.equal(
      h.statuses.filter((status) => status.delegationItemId === "dlg_no_speech" && status.disposition === "completed").length,
      1,
      "the terminal lifecycle status is emitted exactly once",
    );
    assert.deepEqual(framesFor(h, "dlg_no_speech").filter((text) => text === "끝났어."), ["끝났어."]);
  });

  it("reports failed exactly once for a turn error and never completed", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { answerStopReason: "error", completionAtMs: 1_000 });
    const pending = h.live.delegationCreated(created("dlg_turn_error", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.clock.advance(1_000);
    const result = await pending;
    assert.equal(result.disposition, "failed");
    assert.deepEqual(statusesFor(h, "dlg_turn_error"), ["accepted", "running", "failed"]);
    assert.equal(
      h.statuses.filter((status) => status.delegationItemId === "dlg_turn_error" && status.disposition === "completed").length,
      0,
      "a turn error never reports the completed lifecycle status",
    );
    assert.equal(h.texts().filter((text) => text.startsWith("끝났어.")).length, 0, "a turn error never speaks completion");
  });
});

describe("live handoff reservation", () => {
  it("shares a duplicate (callEpoch, delegationItemId) with identical content", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    const options = { callEpoch: 1, bodySession: "sess" };
    const first = h.live.delegationCreated(created("dlg_dup", "배포"), options);
    const second = h.live.delegationCreated(created("dlg_dup", "배포"), options);
    assert.equal(first, second, "the same reservation shares one result");
    await until(() => h.prompts().length === 1);
    await assert.rejects(
      h.live.delegationCreated(created("dlg_dup", "다른 작업"), options),
      (error) => error instanceof HandoffError && error.code === "HANDOFF_DUPLICATE_CONFLICT",
    );
    assert.equal(h.prompts().length, 1);
    h.clock.advance(1_000);
    assert.equal((await first).disposition, "delivered");
  });

  it("refuses a ninth outstanding delegation with queue_full and never queues silently", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { connect: () => new Promise(() => {}) });
    for (let index = 0; index < HANDOFF_LIMITS.queue; index += 1) {
      void h.live.delegationCreated(created(`q-${index}`, `작업 ${index}`), { callEpoch: 1, bodySession: "sess" });
    }
    const overflow = await h.live.delegationCreated(created("q-8", "작업"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(overflow.disposition, "queue_full");
    assert.equal(overflow.reason, "capacity");
    assert.equal(overflow.speech_delivered, true);
    assert.equal(h.prompts().length, 0);
    assert.deepEqual(framesFor(h, "q-8"), ["지금은 받지 못했어. 하나 끝나면 다시 말해 줘."]);
    h.live.close();
  });

  it("queues a second request in the same session instead of answering busy", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 60_000 });
    const first = h.live.delegationCreated(created("busy-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    const sameSession = h.live.delegationCreated(created("busy-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    await until(() => statusesFor(h, "busy-2").includes("queued"));
    assert.equal(h.prompts().length, 1, "the queued job waits for the first to finish");
    h.clock.advance(60_000);
    await until(() => h.prompts().length === 2);
    h.clock.advance(60_000);
    assert.equal((await first).disposition, "delivered");
    assert.equal((await sameSession).disposition, "delivered");
    assert.equal(h.prompts().length, 2);
  });

  it("never writes for an itemAdded handoff audit", { timeout: 10_000 }, async (t) => {
    const h = await harness(t);
    h.live.noteItemAdded({ type: "handoff_request", id: "item-1" });
    h.live.noteItemAdded({ type: "handoff_request", id: "item-2" });
    assert.equal(h.prompts().length, 0);
    assert.deepEqual(h.audit.map((row) => row.kind), ["item_added", "item_added"]);
  });
});

describe("live handoff async queue", () => {
  it("(a) queues the second delegation, speaks queued, and writes two prompts in order", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 60_000 });
    const first = h.live.delegationCreated(created("a-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    const second = h.live.delegationCreated(created("a-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.texts().includes("지금 하는 거 끝나면 이어서 할게."));
    assert.equal(h.prompts().length, 1);
    h.clock.advance(60_000);
    await until(() => h.prompts().length === 2);
    assert.match(h.prompts()[0].message, /배포/u);
    assert.match(h.prompts()[1].message, /상태/u);
    h.clock.advance(60_000);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.disposition, "delivered");
    assert.equal(secondResult.disposition, "delivered");
    assert.equal(h.prompts().length, 2, "one prompt per job");
    assert.equal(h.texts().filter((text) => text.startsWith("끝났어.")).length, 2, "one completion speech per job");
    assert.deepEqual(statusesFor(h, "a-2"), ["queued", "running", "completed"]);
  });

  it("(b) keeps eight same-session prompts and refuses only the ninth", { timeout: 30_000 }, async (t) => {
    const h = await harness(t, {});
    const jobs = [];
    for (let index = 0; index < HANDOFF_LIMITS.queue; index += 1) {
      jobs.push(h.live.delegationCreated(created(`t-${index}`, `작업 ${index}`), { callEpoch: 1, bodySession: "sess" }));
    }
    const overflow = await h.live.delegationCreated(created("t-8", "작업 8"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(overflow.disposition, "queue_full");
    assert.equal(overflow.reason, "capacity");
    assert.ok(h.prompts().length <= 1, "the ninth request never writes");
    await drainJobs(h, HANDOFF_LIMITS.queue, 15_000);
    const results = await Promise.all(jobs);
    assert.equal(results.every((result) => result.disposition === "delivered"), true);
    assert.equal(h.prompts().length, 8, "nine requests, eight prompts");
    assert.deepEqual(
      h.prompts().map((command, index) => command.message.includes(`작업 ${index}`)),
      Array.from({ length: 8 }, () => true),
      "the eight accepted jobs run in arrival order",
    );
    assert.equal(h.appended.filter((event) => event.delegation_item_id === "t-8").length, 1);
  });

  it("(b2) speaks a different queue_full body for capacity and for tombstone saturation", { timeout: 120_000 }, async (t) => {
    const h = await harness(t, { connect: () => new Promise(() => {}) });
    // Eight same-session requests own slots before the tombstone cap fills.
    for (let index = 0; index < HANDOFF_LIMITS.queue; index += 1) {
      void h.live.delegationCreated(created(`cap-${index}`, `작업 ${index}`), { callEpoch: 1, bodySession: "sess" });
    }
    for (let index = 0; index < HANDOFF_LIMITS.tombstones - HANDOFF_LIMITS.queue; index += 1) {
      await h.live.delegationCreated(created(`sat-${index}`, ""), { callEpoch: 1, bodySession: "fill" });
    }
    const capacity = await h.live.delegationCreated(created("cap-8", "작업 8"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(capacity.reason, "capacity");
    const saturated = await h.live.delegationCreated(created("sat-new", "새 작업"), { callEpoch: 1, bodySession: "free" });
    assert.equal(saturated.reason, "tombstone_saturated");
    assert.deepEqual(framesFor(h, "cap-8"), ["지금은 받지 못했어. 하나 끝나면 다시 말해 줘."]);
    assert.deepEqual(framesFor(h, "sat-new"), ["이 통화에서는 더 받을 수 없어. 새 통화로 다시 말해 줘."]);
    assert.notDeepEqual(framesFor(h, "sat-new"), framesFor(h, "cap-8"));
    assert.equal(h.prompts().length, 0);
    h.live.close();
  });

  it("(b3) decides capacity before fragment preemption and keeps the group for the empty request", { timeout: 30_000 }, async (t) => {
    const h = await harness(t, { state: { isStreaming: true } });
    const jobs = [];
    for (let index = 0; index < HANDOFF_LIMITS.queue - 1; index += 1) {
      jobs.push(h.live.delegationCreated(created(`b3-${index}`, `작업 ${index}`), { callEpoch: 1, bodySession: "sess" }));
    }
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const empty = h.live.delegationCreated(created("b3-empty", ""), { callEpoch: 1, bodySession: "sess" });
    const refused = await h.live.delegationCreated(created("b3-explicit", "빌드해"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(refused.disposition, "queue_full");
    assert.equal(refused.reason, "capacity");
    assert.equal(refused.speech_delivered, true);
    assert.equal(h.prompts().length, 0, "the refused body preempted nothing");
    h.wakeState({ isStreaming: false });
    await drainJobs(h, HANDOFF_LIMITS.queue, 15_000);
    assert.equal(h.prompts().length, 8);
    assert.match(h.prompts()[7].message, /빌드해/u);
    assert.equal((await empty).disposition, "delivered");
    assert.equal((await Promise.all(jobs)).every((result) => result.disposition === "delivered"), true);
    assert.equal(framesFor(h, "b3-explicit").length, 1, "one refusal, no receipt");
  });

  it("(b4) aliases a bound active request at capacity and refuses an unbound group", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { connect: () => new Promise(() => {}) });
    for (let index = 0; index < HANDOFF_LIMITS.queue - 1; index += 1) {
      void h.live.delegationCreated(created(`b4-${index}`, `작업 ${index}`), { callEpoch: 1, bodySession: "sess" });
    }
    void h.live.delegationCreated(created("b4-active", "배포"), { callEpoch: 1, bodySession: "sess" });
    const alias = h.live.delegationCreated(created("b4-alias", "배포"), { callEpoch: 1, bodySession: "sess" });
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: 1, at: 0 });
    const refused = await h.live.delegationCreated(created("b4-unbound", "테스트해"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(refused.disposition, "queue_full");
    assert.equal(refused.reason, "capacity");
    assert.equal(framesFor(h, "b4-alias").length, 0, "an alias speaks nothing");
    h.live.close();
    const aliasResult = await alias;
    assert.equal(aliasResult.disposition, "duplicate_ignored");
    assert.equal(aliasResult.aliasedTo, "b4-active");
    assert.equal(framesFor(h, "b4-unbound").length, 1);
    assert.equal(h.prompts().length, 0);
  });

  it("(b5) a terminal session_busy does not alias the next identical request", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { promptPlan: (count) => (count === 1 ? "refuse:session_busy" : "normal") });
    const first = await h.live.delegationCreated(created("b5-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(first.disposition, "session_busy");
    const second = h.live.delegationCreated(created("b5-2", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 2);
    h.clock.advance(1_000);
    const result = await second;
    assert.equal(result.disposition, "delivered", "the same text after a terminal refusal is a new request");
    assert.equal(h.prompts().length, 2);
    assert.equal(h.texts().filter((text) => text === "알겠어, 맡아둘게.").length, 2);
  });

  it("(b6) keeps the refused body's later transcript away from the resident empty request", { timeout: 30_000 }, async (t) => {
    const h = await harness(t, { state: { isStreaming: true } });
    const jobs = [];
    for (let index = 0; index < HANDOFF_LIMITS.queue - 1; index += 1) {
      jobs.push(h.live.delegationCreated(created(`b6-${index}`, `작업 ${index}`), { callEpoch: 1, bodySession: "sess" }));
    }
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const empty = h.live.delegationCreated(created("b6-empty", ""), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(900);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: 1 });
    const refused = await h.live.delegationCreated(created("b6-explicit", "테스트해"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(refused.disposition, "queue_full");
    assert.equal(h.prompts().length, 0);
    h.wakeState({ isStreaming: false });
    await drainJobs(h, HANDOFF_LIMITS.queue, 15_000);
    assert.equal(h.prompts().length, 8);
    assert.match(h.prompts()[7].message, /빌드해/u);
    assert.doesNotMatch(h.prompts()[7].message, /테스트해/u);
    assert.equal((await empty).disposition, "delivered");
    await Promise.all(jobs);
  });

  it("(c) identical text in two IDs shares one prompt and one receipt", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    const first = h.live.delegationCreated(created("c-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    const second = h.live.delegationCreated(created("c-2", "배포"), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(1_000);
    const firstResult = await first;
    const secondResult = await second;
    assert.equal(firstResult.disposition, "delivered");
    assert.equal(firstResult.speech_delivered, true);
    assert.equal(secondResult.disposition, "duplicate_ignored");
    assert.equal(secondResult.aliasedTo, "c-1");
    assert.equal(secondResult.speech_delivered, undefined, "an alias inherits no speech outcome");
    assert.equal(h.prompts().length, 1);
    assert.equal(h.texts().filter((text) => text === "알겠어, 맡아둘게.").length, 1);
    assert.equal(h.texts().filter((text) => text.startsWith("끝났어.")).length, 1);
  });

  it("(c2) an explicit body preempts a waiting empty reservation and inherits its slot", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const empty = h.live.delegationCreated(created("c2-empty", ""), { callEpoch: 1, bodySession: "sess" });
    const other = h.live.delegationCreated(created("c2-other", "테스트해"), { callEpoch: 1, bodySession: "sess" });
    const explicit = h.live.delegationCreated(created("c2-explicit", "빌드해"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /빌드해/u, "the explicit request runs in the empty request's slot");
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2);
    assert.match(h.prompts()[1].message, /테스트해/u);
    h.clock.advance(1_000);
    const [emptyResult, otherResult, explicitResult] = await Promise.all([empty, other, explicit]);
    assert.equal(emptyResult.disposition, "duplicate_ignored");
    assert.equal(emptyResult.aliasedTo, "c2-explicit");
    assert.equal(emptyResult.speech_delivered, false);
    assert.equal(otherResult.disposition, "delivered");
    assert.equal(explicitResult.disposition, "delivered");
    assert.equal(h.prompts().length, 2);
    assert.equal(framesFor(h, "c2-empty").length, 0, "the alias adds no receipt");
    assert.equal(h.texts().filter((text) => text === "알겠어, 맡아둘게.").length, 1);
  });

  it("(d2) waits for the second fragment and sends one joined prompt after the merge window", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const pending = h.live.delegationCreated(created("d2-empty", ""), { callEpoch: 1, bodySession: "sess" });
    await tick();
    h.clock.advance(900);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: 1 });
    await tick();
    h.clock.advance(1_999);
    await tick();
    assert.equal(h.prompts().length, 0, "zero early prompts inside the merge window");
    h.clock.advance(1);
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /빌드해 테스트해/u);
    h.clock.advance(1_000);
    assert.equal((await pending).disposition, "delivered");
    assert.equal(h.prompts().length, 1);
  });

  it("(d3) an explicit body takes only the tail fragment of one 750 ms group", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const empty = h.live.delegationCreated(created("d3-empty", ""), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(500);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: 1 });
    const explicit = h.live.delegationCreated(created("d3-explicit", "테스트해"), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /빌드해/u);
    assert.doesNotMatch(h.prompts()[0].message, /테스트해/u);
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2);
    assert.match(h.prompts()[1].message, /테스트해/u);
    h.clock.advance(1_000);
    assert.equal((await empty).disposition, "delivered");
    assert.equal((await explicit).disposition, "delivered");

    // Without the explicit body the same two fragments go out in exactly one prompt.
    const solo = await harness(t, { completionAtMs: 1_000 });
    solo.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const soloEmpty = solo.live.delegationCreated(created("d3-solo", ""), { callEpoch: 1, bodySession: "sess" });
    solo.clock.advance(500);
    solo.live.noteOwnerUtterance({ text: "테스트해", callEpoch: 1 });
    solo.clock.advance(2_000);
    await until(() => solo.prompts().length === 1);
    assert.match(solo.prompts()[0].message, /빌드해 테스트해/u);
    solo.clock.advance(1_000);
    assert.equal((await soloEmpty).disposition, "delivered");
    assert.equal(solo.prompts().length, 1);
  });

  it("(d4) assigns two empty delegations to their own fragments in arrival order", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const first = h.live.delegationCreated(created("d4-a", ""), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(500);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: 1 });
    const second = h.live.delegationCreated(created("d4-b", ""), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /빌드해/u);
    assert.doesNotMatch(h.prompts()[0].message, /테스트해/u);
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2);
    assert.match(h.prompts()[1].message, /테스트해/u);
    assert.doesNotMatch(h.prompts()[1].message, /빌드해/u);
    h.clock.advance(1_000);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.disposition, "delivered");
    assert.equal(secondResult.disposition, "delivered");
    assert.equal(h.texts().filter((text) => text.includes("다시 말해 줘")).length, 0, "ask_again never fires");
  });

  it("(d5) an explicit body takes the leading fragment and the empty one keeps the rest", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const empty = h.live.delegationCreated(created("d5-empty", ""), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(500);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: 1 });
    const explicit = h.live.delegationCreated(created("d5-explicit", "빌드해"), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /테스트해/u);
    assert.doesNotMatch(h.prompts()[0].message, /빌드해/u);
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2);
    assert.match(h.prompts()[1].message, /빌드해/u);
    assert.doesNotMatch(h.prompts()[1].message, /테스트해/u);
    h.clock.advance(1_000);
    await Promise.all([empty, explicit]);
    assert.equal(h.prompts().filter((command) => command.message.includes("빌드해")).length, 1);
  });

  it("(e) speaks one acceptance plus one terminal for each post-acceptance refusal", { timeout: 20_000 }, async (t) => {
    for (const code of ["session_busy", "held_draft", "turn_conflict", "input_refused"]) {
      const h = await harness(t, { promptPlan: () => `refuse:${code}` });
      const result = await h.live.delegationCreated(created(`e-${code}`, "배포"), { callEpoch: 1, bodySession: "sess" });
      assert.equal(result.disposition, code);
      assert.equal(h.prompts().length, 1, "one prompt, zero resend");
      assert.deepEqual(
        h.appended.filter((event) => event.delegation_item_id === `e-${code}`).length,
        2,
        `${code} speaks acceptance and the terminal refusal`,
      );
      assert.equal(h.texts()[0], "알겠어, 맡아둘게.");
      assert.equal(result.speech_delivered, true);
      assert.deepEqual(statusesFor(h, `e-${code}`), ["accepted", code]);
    }
  });

  it("(d) drops a transcript group older than 30 s instead of binding it", { timeout: 10_000 }, async (t) => {
    const h = await harness(t);
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    h.clock.advance(HANDOFF_LIMITS.utteranceExpiryMs + 1_000);
    const result = await h.live.delegationCreated(created("d-expired", ""), { callEpoch: 1, bodySession: "sess" });
    assert.equal(result.disposition, "ask_again");
    assert.equal(h.prompts().length, 0);
  });

  it("(g) close settles queued jobs closed with no prompt and no append", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 60_000 });
    const first = h.live.delegationCreated(created("g-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    const second = h.live.delegationCreated(created("g-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    await until(() => statusesFor(h, "g-2").includes("queued"));
    const framesBefore = h.appended.length;
    h.live.close();
    const [firstResult, secondResult] = await guarded(Promise.all([first, second]));
    assert.equal(firstResult.disposition, "closed");
    assert.equal(secondResult.disposition, "closed");
    assert.equal(h.prompts().length, 1);
    assert.equal(h.appended.length, framesBefore, "zero append after close");
  });

  it("(h) an append failure keeps the body result and records speechError", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, {
      completionAtMs: 1_000,
      appendFault: (count) => (count >= 3 ? { code: "RTC_SEND_FAILED" } : undefined),
    });
    const pending = h.live.delegationCreated(created("h-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.clock.advance(1_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
    assert.equal(result.speechText, "작업이 끝났어.");
    assert.ok(result.chunks.length > 0);
    assert.equal(result.speech_delivered, false);
    assert.equal(result.speechError, "RTC_SEND_FAILED");
    assert.deepEqual(statusesFor(h, "h-1"), ["accepted", "running", "completed"], "the terminal status survives a failed completion speech");
    assert.equal(h.prompts().length, 1);
  });

  it("(i) keeps a tombstone for the oldest completed key after detail pruning", { timeout: 30_000 }, async (t) => {
    const h = await harness(t, {});
    for (let index = 0; index < HANDOFF_LIMITS.completedHistory + 1; index += 1) {
      const pending = h.live.delegationCreated(created(`i-${index}`, `작업 ${index}`), { callEpoch: 1, bodySession: "sess" });
      await until(() => h.prompts().length === index + 1, 10_000);
      h.clock.advance(1_000);
      assert.equal((await pending).disposition, "delivered");
    }
    assert.ok(h.live.snapshot().queueDepth === 0);
    const framesBefore = h.appended.length;
    const again = await h.live.delegationCreated(created("i-0", "작업 0"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(again.disposition, "duplicate_ignored");
    assert.equal(again.reusedTerminal, true);
    assert.equal(again.speech_delivered, false);
    assert.equal(h.prompts().length, HANDOFF_LIMITS.completedHistory + 1);
    assert.equal(h.appended.length, framesBefore, "zero append for a terminal duplicate");
    const fresh = h.live.delegationCreated(created("i-new", "새 작업"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === HANDOFF_LIMITS.completedHistory + 2);
    h.clock.advance(1_000);
    assert.equal((await fresh).disposition, "delivered", "the tombstone cap is not the detail-history cap");
  });

  it("(k) keeps the second job queued past the first deadline and writes once the body idles", { timeout: 20_000 }, async (t) => {
    const h = await harness(t, { completionsForPrompt: (count) => (count === 1 ? [{ atMs: 700_000, publish: true }] : [{ atMs: 1_000, publish: true }]) });
    const first = h.live.delegationCreated(created("k-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    const second = h.live.delegationCreated(created("k-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    await until(() => statusesFor(h, "k-2").includes("queued"));
    await until(() => statusesFor(h, "k-1").includes("running"));
    h.clock.advance(600_000);
    assert.equal((await first).disposition, "outcome_unknown");
    assert.equal(h.state.isStreaming, true, "the body is still streaming when the first deadline hits");
    await until(() => statusesFor(h, "k-2").includes("body_wait"));
    assert.equal(h.prompts().length, 1);
    h.wakeState({ isStreaming: false });
    await until(() => h.prompts().length === 2);
    h.clock.advance(1_000);
    assert.equal((await second).disposition, "delivered");
    assert.equal(h.prompts().length, 2);
  });

  it("(l) a guard throw settles the current job guard_refused and closes the rest", { timeout: 15_000 }, async (t) => {
    const capture = { framesAtRefusal: -1 };
    const h = await harness(t, {
      beforeBodyWrite: async ({ delegationItemId }) => {
        if (delegationItemId === "l-1") {
          const error = new Error("backing item missing");
          error.code = "BACKING_ITEM_MISSING";
          throw error;
        }
      },
      onGuardRefused: () => {
        capture.framesAtRefusal = h.appended.length;
        h.live.close();
      },
    });
    const first = h.live.delegationCreated(created("l-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    const second = h.live.delegationCreated(created("l-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    const [firstResult, secondResult] = await Promise.all([guarded(first), guarded(second)]);
    assert.equal(firstResult.disposition, "guard_refused");
    assert.equal(firstResult.code, "BACKING_ITEM_MISSING");
    assert.equal(secondResult.disposition, "closed");
    assert.equal(h.prompts().length, 0);
    assert.equal(h.statuses.filter((status) => status.disposition === "guard_refused").length, 1, "settled exactly once");
    assert.equal(h.appended.length, capture.framesAtRefusal, "zero append after onGuardRefused starts");
  });

  it("(n) settleUnsafe refuses the waiting job and closes the rest", { timeout: 15_000 }, async (t) => {
    let guardCalled = false;
    const h = await harness(t, {
      settlementProbe: () => ({ unsettledTurn: true }),
      beforeBodyWrite: () => { guardCalled = true; },
    });
    const first = h.live.delegationCreated(created("n-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    const second = h.live.delegationCreated(created("n-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    await until(() => guardCalled);
    const framesAtClose = h.appended.length;
    await h.live.snapshot().settleUnsafe({ code: "TURN_UNSAFE", reason: "unsafe_event" });
    const [firstResult, secondResult] = await Promise.all([guarded(first), guarded(second)]);
    assert.equal(firstResult.disposition, "guard_refused");
    assert.equal(firstResult.code, "TURN_UNSAFE");
    assert.equal(secondResult.disposition, "closed");
    assert.equal(h.prompts().length, 0);
    assert.equal(h.appended.length, framesAtClose, "zero append after close starts");
    assert.equal(h.statuses.filter((status) => status.disposition === "guard_refused").length, 1);
  });

  it("(n2) a close in the same tick as the guard resolution writes no prompt", { timeout: 10_000 }, async (t) => {
    let release;
    const h = await harness(t, { beforeBodyWrite: () => new Promise((resolve) => { release = resolve; }) });
    const pending = h.live.delegationCreated(created("n2-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => release !== undefined);
    assert.equal(h.prompts().length, 0);
    release();
    h.live.close();
    const result = await guarded(pending);
    assert.equal(result.disposition, "closed");
    assert.equal(h.prompts().length, 0);
  });

  it("(n3) writes only after a valid settlement and refuses an unsettled turn at the deadline", { timeout: 20_000 }, async (t) => {
    let unsettled = true;
    let guardCalls = 0;
    const h = await harness(t, {
      settlementProbe: () => ({ unsettledTurn: unsettled }),
      beforeBodyWrite: () => { guardCalls += 1; },
      completionAtMs: 1_000,
    });
    const pending = h.live.delegationCreated(created("n3-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => guardCalls === 1);
    h.clock.advance(5_000);
    await tick();
    assert.equal(h.prompts().length, 0, "no write while a turn is unsettled");
    unsettled = false;
    h.wakeState({});
    await until(() => h.prompts().length === 1);
    h.clock.advance(1_000);
    assert.equal((await pending).disposition, "delivered");
    unsettled = true;
    const refused = h.live.delegationCreated(created("n3-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    await until(() => guardCalls === 2);
    h.clock.advance(HANDOFF_LIMITS.bodyWaitDeadlineMs);
    const result = await refused;
    assert.equal(result.disposition, "guard_refused");
    assert.equal(h.prompts().length, 1, "zero prompt for the unsettled turn");
  });

  it("(n4) a guard throw after settleUnsafe and close keeps one terminal status", { timeout: 15_000 }, async (t) => {
    let rejectGuard;
    const h = await harness(t, {
      beforeBodyWrite: () => new Promise((_resolve, reject) => { rejectGuard = reject; }),
    });
    const pending = h.live.delegationCreated(created("n4-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => rejectGuard !== undefined);
    await h.live.snapshot().settleUnsafe({ code: "TURN_UNSAFE", reason: "unsafe_event" });
    h.live.close();
    const guardError = new Error("guard saw the unsafe turn while pending");
    guardError.code = "BACKING_ITEM_MISSING";
    rejectGuard(guardError);
    const result = await guarded(pending);
    await tick();
    await tick();
    assert.equal(result.disposition, "guard_refused");
    assert.equal(result.code, "TURN_UNSAFE", "the first settlement keeps its result");
    assert.deepEqual(terminalStatusesFor(h, "n4-1"), ["guard_refused"], "exactly one terminal status per record");
  });

  it("(n5) re-probes in the prompt tick and never writes into a fresh unsettled turn", { timeout: 15_000 }, async (t) => {
    let probeCalls = 0;
    let settledAgain = false;
    let probesAtPrompt = 0;
    const h = await harness(t, {
      settlementProbe: () => {
        probeCalls += 1;
        return { unsettledTurn: probeCalls > 1 && !settledAgain };
      },
      promptPlan: () => { probesAtPrompt = probeCalls; return "normal"; },
      completionAtMs: 1_000,
    });
    const pending = h.live.delegationCreated(created("n5-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => probeCalls >= 2 || h.prompts().length > 0, 2_000);
    assert.ok(probeCalls >= 2, "the pre-write probe did not run again in the write tick");
    assert.equal(h.prompts().length, 0, "a prompt was written into an unsettled turn");
    settledAgain = true;
    h.wakeState({});
    await until(() => h.prompts().length === 1);
    assert.ok(probesAtPrompt >= 2, "the prompt was not preceded by a same-tick re-probe");
    h.clock.advance(1_000);
    assert.equal((await pending).disposition, "delivered");
    assert.deepEqual(terminalStatusesFor(h, "n5-1"), ["completed"], "exactly one terminal status per record");
  });

  it("(n6) a fresh turn does not restart the pre-write settlement deadline", { timeout: 15_000 }, async (t) => {
    let probeCalls = 0;
    const h = await harness(t, {
      settlementProbe: () => {
        probeCalls += 1;
        return { unsettledTurn: probeCalls !== 1 };
      },
    });
    const pending = h.live.delegationCreated(created("n6-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => probeCalls >= 2);
    h.clock.advance(HANDOFF_LIMITS.bodyWaitDeadlineMs);
    const result = await guarded(pending);
    assert.equal(result.disposition, "guard_refused");
    assert.equal(result.code, "HANDOFF_GUARD_UNSETTLED");
    assert.equal(h.prompts().length, 0);
    assert.deepEqual(terminalStatusesFor(h, "n6-1"), ["guard_refused"], "exactly one terminal status per record");
  });

  it("(o) reports connect_failed once and keeps the call live for the next request", { timeout: 15_000 }, async (t) => {
    let attempts = 0;
    const h = await harness(t, {
      connectFactory: (fake) => async () => {
        attempts += 1;
        if (attempts === 1) {
          const error = new Error("no socket");
          error.code = "ENOENT";
          throw error;
        }
        const socket = await connectPlain(fake.path);
        return { client: createClient(socket, { timeoutMs: 2_000 }), socket, generation: Symbol("body-generation-1"), close: () => socket.destroy() };
      },
    });
    const first = await h.live.delegationCreated(created("o-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(first.disposition, "connect_failed");
    assert.equal(first.speech_delivered, true);
    assert.equal(h.texts().filter((text) => text.startsWith("본체에 연결하지 못했어")).length, 1);
    const second = h.live.delegationCreated(created("o-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.clock.advance(1_000);
    assert.equal((await second).disposition, "delivered");
    assert.equal(h.prompts().length, 1);
    assert.equal(h.live.snapshot().queueDepth, 0, "the handoff is still live");
  });

  it("(p) an empty alias adds no receipt and the explicit request runs once", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const empty = h.live.delegationCreated(created("p-empty", ""), { callEpoch: 1, bodySession: "sess" });
    const explicit = h.live.delegationCreated(created("p-explicit", "빌드해"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /빌드해/u);
    h.clock.advance(1_000);
    const [alias, original] = await Promise.all([empty, explicit]);
    assert.equal(alias.disposition, "duplicate_ignored");
    assert.equal(alias.aliasedTo, "p-explicit");
    assert.equal(alias.speech_delivered, false);
    assert.equal(original.disposition, "delivered");
    assert.equal(h.prompts().length, 1);
    assert.equal(h.texts().filter((text) => text === "알겠어, 맡아둘게.").length, 1, "original ack once, alias ack zero");
    assert.equal(h.texts().filter((text) => text.startsWith("끝났어.")).length, 1);
    assert.equal(statusesFor(h, "p-empty").includes("ask_again"), false);
  });

  it("(q) an unanswered prompt with a failing read-back settles outcome_unknown without a resend", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { requestTimeoutMs: 40, promptPlan: (count) => (count === 1 ? "silent" : "normal") });
    h.flags.entriesFail = true;
    const first = await h.live.delegationCreated(created("q-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(first.disposition, "outcome_unknown");
    assert.equal(first.speech_delivered, true);
    assert.equal(h.texts().filter((text) => text.startsWith("본체가 작업을 끝냈는지")).length, 1);
    assert.equal(h.prompts().length, 1);
    h.flags.entriesFail = false;
    const second = h.live.delegationCreated(created("q-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 2);
    h.clock.advance(1_000);
    assert.equal((await second).disposition, "delivered");
    assert.equal(h.prompts().length, 2);
  });

  it("(q2) reconciles a queued job's lost write without a running announcement", { timeout: 20_000 }, async (t) => {
    const h = await harness(t, {
      requestTimeoutMs: 40,
      promptPlan: (count) => (count === 2 ? "silent" : "normal"),
      completionAtMs: 1_000,
    });
    const first = h.live.delegationCreated(created("q2-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    const second = h.live.delegationCreated(created("q2-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2);
    const secondResult = await second;
    assert.equal(secondResult.disposition, "delivered");
    assert.equal((await first).disposition, "delivered");
    assert.deepEqual(statusesFor(h, "q2-2"), ["queued", "completed"], "a reconciled write never announces running");
    assert.equal(framesFor(h, "q2-2").filter((text) => text.startsWith("끝났어.")).length, 1);
    assert.equal(framesFor(h, "q2-2").filter((text) => text === "이제 시작할게.").length, 0);
    assert.equal(h.prompts().length, 2);
  });

  it("(s) a held admission waits for the body state and speaks one held status", { timeout: 20_000 }, async (t) => {
    const h = await harness(t, { promptPlan: (count) => (count === 1 ? "held" : "normal") });
    const first = h.live.delegationCreated(created("s-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    await until(() => h.texts().includes("본체가 요청을 보관 중이야. 풀리면 이어서 할게."));
    assert.equal(h.statuses.filter((status) => status.disposition === "held").length, 1);
    const second = h.live.delegationCreated(created("s-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    h.state.isStreaming = true;
    h.state.turn_epoch += 1;
    h.publishNow();
    h.state.isStreaming = false;
    h.emitCompletion(h.state.turn_epoch);
    const firstResult = await first;
    assert.equal(firstResult.disposition, "delivered", "a held admission keeps its single prompt");
    assert.equal(h.prompts().length, 1);
    await until(() => h.prompts().length === 2);
    h.clock.advance(1_000);
    assert.equal((await second).disposition, "delivered");
    assert.match(h.prompts()[1].message, /상태/u);
  });

  it("(u) an explicit body takes only its own fragment after a later transcript", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const empty = h.live.delegationCreated(created("u-empty", ""), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(900);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: 1 });
    const explicit = h.live.delegationCreated(created("u-explicit", "테스트해"), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /빌드해/u);
    assert.doesNotMatch(h.prompts()[0].message, /테스트해/u);
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2);
    assert.match(h.prompts()[1].message, /테스트해/u);
    assert.doesNotMatch(h.prompts()[1].message, /빌드해/u);
    h.clock.advance(1_000);
    assert.equal((await empty).disposition, "delivered");
    assert.equal((await explicit).disposition, "delivered");
  });

  it("(v) two empty delegations take one fragment each, and one empty merges both", { timeout: 25_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const first = h.live.delegationCreated(created("v-a", ""), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(900);
    h.live.noteOwnerUtterance({ text: "테스트해", callEpoch: 1 });
    const second = h.live.delegationCreated(created("v-b", ""), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(2_000);
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /빌드해/u);
    h.clock.advance(1_000);
    await until(() => h.prompts().length === 2);
    assert.match(h.prompts()[1].message, /테스트해/u);
    h.clock.advance(1_000);
    await Promise.all([first, second]);
    assert.equal(h.texts().filter((text) => text.includes("다시 말해 줘")).length, 0);

    const solo = await harness(t, { completionAtMs: 1_000 });
    solo.live.noteOwnerUtterance({ text: "빌드해", callEpoch: 1, at: 0 });
    const single = solo.live.delegationCreated(created("v-solo", ""), { callEpoch: 1, bodySession: "sess" });
    solo.clock.advance(900);
    solo.live.noteOwnerUtterance({ text: "테스트해", callEpoch: 1 });
    solo.clock.advance(2_000);
    await until(() => solo.prompts().length === 1);
    assert.match(solo.prompts()[0].message, /빌드해 테스트해/u);
    solo.clock.advance(1_000);
    assert.equal((await single).disposition, "delivered");
  });

  it("(w) excludes the FIFO wait from the body_wait deadline", { timeout: 20_000 }, async (t) => {
    const h = await harness(t, { completionsForPrompt: (count) => (count === 1 ? [{ atMs: 700_000, publish: true }] : [{ atMs: 1_000, publish: true }]) });
    const first = h.live.delegationCreated(created("w-a", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => statusesFor(h, "w-a").includes("running"));
    h.clock.advance(1_000);
    const second = h.live.delegationCreated(created("w-b", "상태"), { callEpoch: 1, bodySession: "sess" });
    h.clock.advance(599_000);
    assert.equal((await first).disposition, "outcome_unknown");
    await until(() => statusesFor(h, "w-b").includes("body_wait"));
    assert.equal(h.prompts().length, 1);
    h.clock.advance(5_000);
    h.wakeState({ isStreaming: false });
    await until(() => h.prompts().length === 2);
    h.clock.advance(1_000);
    assert.equal((await second).disposition, "delivered");
    assert.equal(h.texts().filter((text) => text.startsWith("지금 본체가 다른 작업 중이야")).length, 0, "no body_busy after a 5 s wait");
  });

  it("(z) asks again immediately for an empty request with no utterance while another job runs", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completions: [{ atMs: 120_000, publish: true }] });
    const first = h.live.delegationCreated(created("z-a", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    const second = await h.live.delegationCreated(created("z-b", ""), { callEpoch: 1, bodySession: "sess" });
    assert.equal(second.disposition, "ask_again");
    assert.equal(second.speech_delivered, true);
    assert.equal(h.prompts().length, 1, "the empty request releases its slot with no write");
    h.clock.advance(120_000);
    assert.equal((await first).disposition, "delivered");
  });

  it("(x) retries a queue_full append once and reports it delivered", { timeout: 15_000 }, async (t) => {
    let failures = 1;
    const h = await harness(t, {
      connect: () => new Promise(() => {}),
      appendFault: (count, event) => {
        if (failures > 0 && event.content[0].text.startsWith("지금은")) {
          failures -= 1;
          return { code: "RTC_SEND_FAILED" };
        }
      },
    });
    for (let index = 0; index < HANDOFF_LIMITS.queue; index += 1) {
      void h.live.delegationCreated(created(`x-${index}`, `작업 ${index}`), { callEpoch: 1, bodySession: "sess" });
    }
    const overflow = await h.live.delegationCreated(created("x-8", "작업"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(overflow.disposition, "queue_full");
    assert.equal(overflow.speech_delivered, true);
    assert.deepEqual(framesFor(h, "x-8"), ["지금은 받지 못했어. 하나 끝나면 다시 말해 줘."]);
    assert.equal(h.prompts().length, 0, "the refusal never resends the body");
    h.live.close();
  });

  it("(x2) never retries an uncertain RTC timeout and never counts it delivered", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, {
      connect: () => new Promise(() => {}),
      appendFault: (_count, event) => (event.content[0].text.startsWith("지금은") ? { code: "RTC_TIMEOUT" } : undefined),
    });
    for (let index = 0; index < HANDOFF_LIMITS.queue; index += 1) {
      void h.live.delegationCreated(created(`x2-${index}`, `작업 ${index}`), { callEpoch: 1, bodySession: "sess" });
    }
    const overflow = await h.live.delegationCreated(created("x2-8", "작업"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(overflow.disposition, "queue_full");
    assert.equal(overflow.speech_delivered, false);
    assert.equal(overflow.speechError, "RTC_TIMEOUT");
    assert.equal(framesFor(h, "x2-8").length, 0, "zero extra append frame after the uncertain timeout");
    assert.equal(h.prompts().length, 0);
    h.live.close();
  });

  it("(y) saturates the per-epoch tombstones and announces a new call", { timeout: 180_000 }, async (t) => {
    const h = await harness(t, {});
    const active = h.live.delegationCreated(created("y-active", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    for (let index = 0; index < HANDOFF_LIMITS.tombstones - 1; index += 1) {
      await h.live.delegationCreated(created(`y-fill-${index}`, ""), { callEpoch: 1, bodySession: "fill" });
    }
    const saturated = await h.live.delegationCreated(created("y-new", "새 작업"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(saturated.disposition, "queue_full");
    assert.equal(saturated.reason, "tombstone_saturated");
    assert.equal(saturated.speech_delivered, true);
    assert.deepEqual(framesFor(h, "y-new"), ["이 통화에서는 더 받을 수 없어. 새 통화로 다시 말해 줘."]);
    assert.equal(h.prompts().length, 1, "the saturated refusal writes nothing");
    const alias = h.live.delegationCreated(created("y-alias", "배포"), { callEpoch: 1, bodySession: "sess" });
    await tick();
    assert.equal(framesFor(h, "y-alias").length, 0, "a bound alias is silent even at saturation");
    h.clock.advance(1_000);
    assert.equal((await active).disposition, "delivered");
    const aliasResult = await alias;
    assert.equal(aliasResult.disposition, "duplicate_ignored");
    assert.equal(aliasResult.aliasedTo, "y-active");
    const again = await h.live.delegationCreated(created("y-alias", "배포"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(again.disposition, "queue_full");
    assert.equal(again.reason, "tombstone_saturated");
    assert.equal(framesFor(h, "y-alias").length, 1, "the unrecorded alias is announced once as a new refusal");
    assert.equal(h.prompts().length, 1, "never evicts an old key and never writes");
  });

  for (const [name, probe] of [
    ["throws", () => { throw new Error("probe down"); }],
    ["returns {}", () => ({})],
  ]) {
    it(`(y2) a settlement probe that ${name} blocks the write until the deadline`, { timeout: 15_000 }, async (t) => {
      let guardCalls = 0;
      const h = await harness(t, { settlementProbe: probe, beforeBodyWrite: () => { guardCalls += 1; } });
      const pending = h.live.delegationCreated(created("y2-1", "배포"), { callEpoch: 1, bodySession: "sess" });
      await until(() => guardCalls === 1);
      h.clock.advance(HANDOFF_LIMITS.bodyWaitDeadlineMs - 1_000);
      await tick();
      assert.equal(h.prompts().length, 0);
      h.clock.advance(HANDOFF_LIMITS.bodyWaitDeadlineMs);
      const result = await pending;
      assert.equal(result.disposition, "guard_refused");
      assert.equal(result.speech_delivered, false);
      assert.equal(h.prompts().length, 0);
    });
  }

  it("(y2b) a probe that keeps alternating cannot skip the shared deadline or spin the loop", { timeout: 20_000 }, async (t) => {
    let probeCalls = 0;
    let guardCalls = 0;
    let steps = 0;
    const h = await harness(t, {
      // Settled on every even probe and a fresh unsettled turn on every odd one: the two probes
      // that guard the write flip forever, so a check that runs only after an unsettled probe is
      // never reached. The 600 s window still belongs to the job.
      settlementProbe: () => {
        probeCalls += 1;
        return { unsettledTurn: probeCalls % 2 === 1 };
      },
      beforeBodyWrite: () => { guardCalls += 1; },
    });
    let result;
    const pending = h.live.delegationCreated(created("y2b-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    pending.then((value) => { result = value; }, () => {});
    await until(() => guardCalls === 1);
    // Each step releases the retry path's one poll turn; 60 x 10 s crosses the 600 s deadline while
    // keeping the fake-clock iterations (and the probe count) bounded.
    const stepMs = HANDOFF_LIMITS.bodyWaitDeadlineMs / 60;
    for (let step = 0; step < 90 && result === undefined; step += 1) {
      steps += 1;
      h.clock.advance(stepMs);
      await tick();
    }
    assert.ok(result !== undefined, "the job never reached the shared 600 s deadline");
    assert.equal(result.disposition, "guard_refused");
    assert.equal(result.code, "HANDOFF_GUARD_UNSETTLED");
    assert.equal(h.prompts().length, 0, "an unsettled turn must never receive a prompt");
    assert.deepEqual(terminalStatusesFor(h, "y2b-1"), ["guard_refused"], "exactly one terminal status");
    assert.ok(steps >= 60, `the deadline was not actually crossed (${steps} steps)`);
    assert.ok(probeCalls <= 3 * steps + 8, `the retry path spun: ${probeCalls} probes over ${steps} steps`);
  });

  it("(y3) ends guard_refused with zero wire prompts when no guard hook exists", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { noGuard: true });
    const result = await h.live.delegationCreated(created("y3-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(result.disposition, "guard_refused");
    assert.equal(result.code, "HANDOFF_NO_GUARD_PATH");
    assert.equal(result.speech_delivered, false);
    assert.equal(h.prompts().length, 0);
    assert.deepEqual(statusesFor(h, "y3-1"), ["accepted", "guard_refused"]);
  });

  it("(y4) re-sending a terminal ID is a silent duplicate_ignored", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    const first = h.live.delegationCreated(created("y4-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.clock.advance(1_000);
    assert.equal((await first).disposition, "delivered");
    const framesBefore = h.appended.length;
    const again = await h.live.delegationCreated(created("y4-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(again.disposition, "duplicate_ignored");
    assert.equal(again.reusedTerminal, true);
    assert.equal(again.speech_delivered, false);
    assert.equal(h.appended.length, framesBefore, "zero append");
    assert.equal(h.prompts().length, 1, "zero prompt");
  });

  it("(n7) refuses at the deadline when the probe flips settled on the deadline wake", { timeout: 10_000 }, async () => {
    const clock = fakeClock();
    let probeCalls = 0;
    const h = stubHandoff({
      clock,
      // Unsettled before the deadline wake, settled for every probe after it: the write-boundary
      // probe must not be the thing that decides whether an expired budget may still write.
      settlementProbe: () => {
        probeCalls += 1;
        return { unsettledTurn: clock.now() === 0 };
      },
    });
    const pending = h.live.delegationCreated(created("n7-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => probeCalls >= 1);
    assert.equal(h.prompts.length, 0);
    clock.advance(HANDOFF_LIMITS.bodyWaitDeadlineMs);
    const result = await guarded(pending);
    assert.deepEqual(h.prompts, [], "a settled probe at the deadline must not authorize a write");
    assert.equal(result.disposition, "guard_refused");
    assert.equal(result.code, "HANDOFF_GUARD_UNSETTLED");
    assert.deepEqual(h.terminal("n7-1"), ["guard_refused"], "exactly one terminal status");
  });

  it("(n8) releases the retry wait when the poll timer wins", { timeout: 10_000 }, async () => {
    const clock = fakeClock();
    let probeCalls = 0;
    const h = stubHandoff({
      clock,
      // Reviewer sequence: settled, unsettled (arm one retry turn), then settled for both
      // write-boundary probes. The retry must release its shutdown wait when the timer wins.
      settlementProbe: () => {
        probeCalls += 1;
        return { unsettledTurn: probeCalls === 2 };
      },
    });
    const pending = h.live.delegationCreated(created("n8-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => probeCalls >= 2);
    assert.equal(h.live.snapshot().retryWaits, 1, "the retry turn registered one shutdown wait");
    clock.advance(HANDOFF_LIMITS.idlePollMs);
    assert.equal(h.live.snapshot().retryWaits, 0, "the winning timer released the retry wait");
    const result = await guarded(pending);
    assert.equal(h.prompts.length, 1);
    assert.equal(h.prompts[0], HANDOFF_LIMITS.idlePollMs, "the prompt followed the one poll turn");
    assert.equal(result.disposition, "input_refused");
    assert.deepEqual(h.terminal("n8-1"), ["input_refused"], "exactly one terminal status");
    assert.equal(h.live.snapshot().retryWaits, 0, "zero retry waits after the job ends, before close");
    assert.equal(probeCalls, 4, "the probe sequence stayed at two settled read pairs");
  });

  it("(n9) refuses when the final probe crosses the 600 s deadline during its own call", { timeout: 10_000 }, async () => {
    const clock = fakeClock();
    let probeCalls = 0;
    let finalProbeStartedAt = null;
    const h = stubHandoff({
      clock,
      settlementProbe: () => {
        probeCalls += 1;
        if (probeCalls === 1) return { unsettledTurn: true };
        if (probeCalls === 2) return { unsettledTurn: false };
        finalProbeStartedAt = clock.now();
        clock.advance(1);
        return { unsettledTurn: false };
      },
    });
    const pending = h.live.delegationCreated(created("n9-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => probeCalls >= 1);
    assert.equal(h.prompts.length, 0);
    clock.advance(HANDOFF_LIMITS.bodyWaitDeadlineMs - 1);
    const result = await guarded(pending);
    assert.equal(probeCalls, 3);
    assert.equal(finalProbeStartedAt, HANDOFF_LIMITS.bodyWaitDeadlineMs - 1);
    assert.equal(clock.now(), HANDOFF_LIMITS.bodyWaitDeadlineMs);
    assert.deepEqual(h.prompts, [], "a final probe that crosses the deadline must not authorize a write");
    assert.equal(result.disposition, "guard_refused");
    assert.equal(result.code, "HANDOFF_GUARD_UNSETTLED");
    assert.deepEqual(h.terminal("n9-1"), ["guard_refused"], "exactly one terminal status");
  });
});

describe("live handoff teardown", () => {
  it("settles an empty-content binding closed inside the merge window", { timeout: 10_000 }, async (t) => {
    const h = await harness(t);
    h.live.noteOwnerUtterance({ text: "배포", callEpoch: 1 });
    const pending = h.live.delegationCreated(created("close-bind", ""), { callEpoch: 1, bodySession: "sess" });
    await tick();
    h.clock.advance(100);
    h.live.close();
    const result = await guarded(pending);
    assert.equal(result.disposition, "closed");
    assert.equal(h.prompts().length, 0);
  });

  it("settles a cap-bounded binding sleep closed", { timeout: 10_000 }, async (t) => {
    const h = await harness(t);
    h.live.noteOwnerUtterance({ text: "배포", callEpoch: 1, at: 0 });
    const pending = h.live.delegationCreated(created("close-cap", ""), { callEpoch: 1, bodySession: "sess" });
    await tick();
    h.clock.advance(1_500);
    h.live.noteOwnerUtterance({ text: "부분", callEpoch: 1 });
    await tick();
    h.clock.advance(1_000);
    h.live.close();
    const result = await guarded(pending);
    assert.equal(result.disposition, "closed");
    assert.equal(h.prompts().length, 0);
  });

  it("settles an observing delegation closed", { timeout: 10_000 }, async (t) => {
    const { h, pending } = await inFlight(t);
    h.live.close();
    const result = await guarded(pending);
    assert.equal(result.disposition, "closed");
  });

  it("settles a delegation closed during prompt admission instead of rejecting", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { promptPlan: () => "silent" });
    const pending = h.live.delegationCreated(created("close-admit", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.live.close();
    const result = await guarded(pending);
    assert.equal(result.disposition, "closed");
    assert.equal(h.prompts().length, 1);
  });

  it("settles a throwing connection close into a typed notice, never an unhandled rejection", { timeout: 10_000 }, async (t) => {
    let release;
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const h = await harness(t, {
        beforeBodyWrite: () => new Promise((resolve) => { release = resolve; }),
        connectFactory: (fake) => async () => {
          const socket = await connectPlain(fake.path);
          return {
            client: createClient(socket, { timeoutMs: 2_000 }),
            socket,
            generation: Symbol("body-generation-close"),
            close: () => {
              socket.destroy();
              const error = new Error("adapter close exploded");
              error.code = "CLOSE_EXPLODED";
              throw error;
            },
          };
        },
      });
      const pending = h.live.delegationCreated(created("close-throw", "배포"), { callEpoch: 1, bodySession: "sess" });
      await until(() => release !== undefined);
      h.live.close();
      const result = await guarded(pending);
      assert.equal(result.disposition, "closed");
      await tick();
      await tick();
      assert.deepEqual(unhandled, [], "a throwing adapter close surfaced as an unhandled rejection");
      assert.equal(h.notices.filter((notice) => notice.kind === "connection_close_failed" && notice.code === "CLOSE_EXPLODED").length, 1);
      assert.equal(h.audit.filter((row) => row.kind === "connection_close_failed" && row.code === "CLOSE_EXPLODED").length, 1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("(close-null) a null-prototype close() throw is reported safely and rejects nothing", { timeout: 10_000 }, async (t) => {
    let release;
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const h = await harness(t, {
        beforeBodyWrite: () => new Promise((resolve) => { release = resolve; }),
        connectFactory: (fake) => async () => {
          const socket = await connectPlain(fake.path);
          return {
            client: createClient(socket, { timeoutMs: 2_000 }),
            socket,
            generation: Symbol("body-generation-close-null"),
            close: () => {
              socket.destroy();
              // String(Object.create(null)) itself throws: the notice builder must not.
              throw Object.create(null);
            },
          };
        },
      });
      const pending = h.live.delegationCreated(created("close-null", "배포"), { callEpoch: 1, bodySession: "sess" });
      await until(() => release !== undefined);
      h.live.close();
      const result = await guarded(pending);
      assert.equal(result.disposition, "closed");
      await tick();
      await tick();
      const notices = h.notices.filter((notice) => notice.kind === "connection_close_failed");
      assert.equal(notices.length, 1, "exactly one typed teardown notice");
      assert.equal(notices[0].code, "HANDOFF_CLOSE_FAILED");
      assert.equal(notices[0].message, "non-stringifiable-error");
      const auditRows = h.audit.filter((row) => row.kind === "connection_close_failed");
      assert.equal(auditRows.length, 1, "exactly one typed audit row");
      assert.equal(auditRows[0].message, "non-stringifiable-error");
      assert.deepEqual(unhandled, [], "a null-prototype close surfaced as an unhandled rejection");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects a new delegation after close with one typed code", { timeout: 10_000 }, async (t) => {
    const h = await harness(t);
    h.live.close();
    await assert.rejects(
      h.live.delegationCreated(created("after-close", "배포"), { callEpoch: 1, bodySession: "sess" }),
      (error) => error instanceof HandoffError && error.code === "HANDOFF_CLOSED",
    );
  });
});

async function inFlight(t, options = {}) {
  const h = await harness(t, { completionAtMs: 60_000, publish: true, ...options });
  const pending = h.live.delegationCreated(created("dlg_1", "배포 상태 알려줘"), { callEpoch: 1, bodySession: "sess" });
  await admitted(h);
  return { h, pending, turnEpoch: h.state.turn_epoch };
}

describe("live handoff strict steer", () => {
  it("allows steer only when version, build, connection, and turn all match", { timeout: 10_000 }, async (t) => {
    const { h, pending, turnEpoch } = await inFlight(t);
    const result = await h.live.steer({ callEpoch: 1, delegationItemId: "dlg_1", turnEpoch, text: "빨리 알려줘" });
    assert.equal(result.disposition, "queued");
    assert.equal(h.steers().length, 1);
    assert.equal(h.steers()[0].whenIdle, "reject");
    assert.equal(h.steers()[0].expected_turn_id, turnEpoch);
    h.live.close();
    await pending;
  });

  const refusals = [
    ["wrong steer version", (h) => { h.state.voiceStrictSteerVersion = 2; }],
    ["wrong steer build", (h) => { h.state.voiceStrictSteerBuild = "other-build"; }],
    ["stale turn epoch", () => {}],
    ["changed connection generation", (h) => { h.conns[0].generation = Symbol("body-generation-2"); }],
    ["idle body", (h) => { h.state.isStreaming = false; }],
    ["paused body", (h) => { h.state.paused = true; }],
  ];
  for (const [name, mutate] of refusals) {
    it(`refuses steer with zero writes: ${name}`, { timeout: 10_000 }, async (t) => {
      const { h, pending, turnEpoch } = await inFlight(t);
      mutate(h);
      const result = await h.live.steer({ callEpoch: 1, delegationItemId: "dlg_1", turnEpoch: name === "stale turn epoch" ? turnEpoch - 1 : turnEpoch, text: "빨리" });
      assert.equal(result.disposition, "steer_refused");
      assert.equal(h.steers().length, 0);
      h.live.close();
      await pending;
    });
  }

  it("refuses steer when the host did not trust a build", { timeout: 10_000 }, async (t) => {
    const { h, pending, turnEpoch } = await inFlight(t, { steerBuild: null });
    const result = await h.live.steer({ callEpoch: 1, delegationItemId: "dlg_1", turnEpoch, text: "빨리" });
    assert.equal(result.disposition, "steer_refused");
    assert.equal(result.reason, "untrusted_steer_build");
    assert.equal(h.steers().length, 0);
    h.live.close();
    await pending;
  });
});

describe("live handoff cancel gate", () => {
  const cancelCases = [
    ["an explicit non-mention 확인", () => Promise.resolve(ownerReply()), "cancelled", 1],
    ["a bot mention", () => Promise.resolve(ownerReply({ content: `확인 <@${BOT}>`, mentions: [{ id: BOT }] })), "cancel_refused", 0],
    ["a correction instead of 확인", () => Promise.resolve(ownerReply({ content: "수정: 배포해" })), "cancel_refused", 0],
    ["a stale reply before the prompt", () => Promise.resolve(ownerReply({ createdTimestamp: -1 })), "cancel_refused", 0],
    ["an unknown author", () => Promise.resolve(ownerReply({ authorId: "someone-else" })), "cancel_refused", 0],
    ["a timeout without a reply", () => new Promise(() => {}), "cancel_refused", 0],
  ];
  for (const [name, wait, disposition, interrupts] of cancelCases) {
    it(`cancel on ${name}`, { timeout: 10_000 }, async (t) => {
      let waited = false;
      const trackingWait = (...args) => { waited = true; return wait(...args); };
      const { h, pending } = await inFlight(t, { confirmation: isolatedConfirmation(trackingWait) });
      const canceling = h.live.cancel({ callEpoch: 1, delegationItemId: "dlg_1", turnEpoch: h.state.turn_epoch });
      await until(() => waited);
      if (name.includes("timeout")) {
        h.clock.advance(HANDOFF_LIMITS.cancelConfirmMs);
      }
      const result = await canceling;
      assert.equal(result.disposition, disposition);
      assert.equal(h.interrupts().length, interrupts);
      h.live.close();
      await pending;
    });
  }

  it("refuses cancel from a non-isolated confirmation channel", { timeout: 10_000 }, async (t) => {
    const confirmation = isolatedConfirmation(() => Promise.resolve(ownerReply()), {
      channel: { channelId: HOME_CHANNEL, parentId: null, guildId: "guild", isDMBased: false },
    });
    const { h, pending } = await inFlight(t, { confirmation });
    const result = await h.live.cancel({ callEpoch: 1, delegationItemId: "dlg_1", turnEpoch: h.state.turn_epoch });
    assert.equal(result.disposition, "cancel_refused");
    assert.equal(h.interrupts().length, 0);
    h.live.close();
    await pending;
  });

  it("cancels at most once per delegation", { timeout: 10_000 }, async (t) => {
    const { h, pending } = await inFlight(t, { confirmation: isolatedConfirmation(() => Promise.resolve(ownerReply())) });
    const turnEpoch = h.state.turn_epoch;
    assert.equal((await h.live.cancel({ callEpoch: 1, delegationItemId: "dlg_1", turnEpoch })).disposition, "cancelled");
    const again = await h.live.cancel({ callEpoch: 1, delegationItemId: "dlg_1", turnEpoch });
    assert.equal(again.disposition, "cancel_already_attempted");
    assert.equal(h.interrupts().length, 1);
    h.live.close();
    await pending;
  });

  it("never cancels on barge-in", { timeout: 10_000 }, async (t) => {
    const { h, pending } = await inFlight(t, { confirmation: isolatedConfirmation(() => Promise.resolve(ownerReply())) });
    const result = h.live.noteBargeIn({ callEpoch: 1 });
    assert.equal(result.cancelled, false);
    assert.equal(h.interrupts().length, 0);
    h.live.close();
    await pending;
  });
});

describe("legacy port compatibility", () => {
  it("keeps port.mjs resent:true resend isolated from the live single-frame path", { timeout: 10_000 }, async () => {
    let attempts = 0;
    const fake = await startFakeEndpoint({
      get_state: (command) => success(command, { isStreaming: false, turn_epoch: 3, compacting: false, editor_has_draft: false, paused: false }),
      prompt: (command) => {
        attempts += 1;
        return attempts === 1 ? null : success(command, { disposition: "queued" });
      },
    });
    CLEANUPS.push(() => fake.close());
    const client = createClient(await connectPlain(fake.path), { timeoutMs: 20 });
    const port = createBodyPort(client);
    try {
      const result = await port.ask("레거시 재전송");
      assert.equal(result.resent, true);
      assert.equal(result.disposition, "queued");
      assert.equal(fake.received.filter((command) => command.type === "prompt").length, 2);
    } finally {
      client.close();
    }
  });
});

describe("speakable chunking", () => {
  it("packs whole code points and reports UTF-8 byte sizes", () => {
    assert.deepEqual(splitSpeakable("가".repeat(167)).map((chunk) => Buffer.byteLength(chunk, "utf8")), [498, 3]);
    assert.deepEqual(splitSpeakable("짧은 답").map((chunk) => Buffer.byteLength(chunk, "utf8")), [10]);
    assert.deepEqual(splitSpeakable(""), []);
    assert.deepEqual(splitSpeakable(" ".repeat(10)), []);
  });

  it("never splits inside a ZWJ grapheme cluster", () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
    const source = `${"a".repeat(496)}${family}`;
    const chunks = splitSpeakable(source);
    assert.deepEqual(chunks.map((chunk) => Buffer.byteLength(chunk, "utf8")), [496, Buffer.byteLength(family, "utf8")]);
    assert.equal(chunks.join(""), source);
    assert.ok(chunks.every((chunk) => Buffer.byteLength(chunk, "utf8") <= HANDOFF_LIMITS.speakableBytes));
  });
});

describe("stale call-control guard", () => {
  it("refuses queued call-hangup requests even when age < staleCallControlMs, while forwarding non-control queries containing '통화 종료'", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    const first = h.live.delegationCreated(created("ctrl-1", "현재 상태 확인해 줘"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    const staleStop1 = h.live.delegationCreated(created("ctrl-2", "알았어, 그만, 전화를 끊자"), { callEpoch: 1, bodySession: "sess" });
    const staleStop2 = h.live.delegationCreated(created("ctrl-3", "통화 좀 끊어 줘"), { callEpoch: 1, bodySession: "sess" });
    const staleStop3 = h.live.delegationCreated(created("ctrl-4", "통화를 종료해 주세요"), { callEpoch: 1, bodySession: "sess" });
    const staleStop4 = h.live.delegationCreated(created("ctrl-5", "이 통화 끊어 줘"), { callEpoch: 1, bodySession: "sess" });
    const staleStop5 = h.live.delegationCreated(created("ctrl-6", "전화 끊어 줄래?"), { callEpoch: 1, bodySession: "sess" });
    const logLookup = h.live.delegationCreated(created("ctrl-7", "통화 종료 로그를 찾아 줘"), { callEpoch: 1, bodySession: "sess" });

    h.clock.advance(1_000);
    assert.equal((await first).disposition, "delivered");

    const stopResult1 = await staleStop1;
    assert.equal(stopResult1.disposition, "input_refused");
    assert.equal(stopResult1.staleCallControlRefused, true);
    assert.deepEqual(framesFor(h, "ctrl-2"), [
      "지금 하는 거 끝나면 이어서 할게.",
      "본체가 그 요청을 받지 않았어. 다시 말해 줘",
    ]);

    const stopResult2 = await staleStop2;
    assert.equal(stopResult2.disposition, "input_refused");
    assert.equal(stopResult2.staleCallControlRefused, true);

    const stopResult3 = await staleStop3;
    assert.equal(stopResult3.disposition, "input_refused");
    assert.equal(stopResult3.staleCallControlRefused, true);

    const stopResult4 = await staleStop4;
    assert.equal(stopResult4.disposition, "input_refused");
    assert.equal(stopResult4.staleCallControlRefused, true);

    const stopResult5 = await staleStop5;
    assert.equal(stopResult5.disposition, "input_refused");
    assert.equal(stopResult5.staleCallControlRefused, true);

    await until(() => h.prompts().length === 2);
    h.clock.advance(1_000);
    assert.equal((await logLookup).disposition, "delivered");
    assert.equal(h.prompts().length, 2, "stale hangups must never write to the body");
    assert.match(h.prompts()[1].message, /통화 종료 로그를 찾아 줘/u);
  });

  it("preserves queuedBehind across empty-reservation takeover after prior active work finishes", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    const first = h.live.delegationCreated(created("ctrl-first", "현재 상태 확인해 줘"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.live.noteOwnerUtterance({ text: "통화를 종료해 주세요", callEpoch: 1, at: 0 });
    const emptyQueued = h.live.delegationCreated(created("ctrl-empty-q", ""), { callEpoch: 1, bodySession: "sess" });

    h.clock.advance(1_000);
    assert.equal((await first).disposition, "delivered");
    const takeover = h.live.delegationCreated(created("ctrl-takeover-q", "통화를 종료해 주세요"), { callEpoch: 1, bodySession: "sess" });

    assert.equal((await emptyQueued).disposition, "duplicate_ignored");
    const res = await takeover;
    assert.equal(res.disposition, "input_refused");
    assert.equal(res.staleCallControlRefused, true);
    assert.equal(h.prompts().length, 1, "takeover of a previously queued reservation must not write a hangup prompt");
  });

  it("does not mark a fresh head-slot takeover hangup as queued behind a later waiting job", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "통화를 종료해 주세요", callEpoch: 1, at: 0 });
    const emptyHead = h.live.delegationCreated(created("ctrl-head-empty", ""), { callEpoch: 1, bodySession: "sess" });
    const laterJob = h.live.delegationCreated(created("ctrl-later", "깃 상태 확인해 줘"), { callEpoch: 1, bodySession: "sess" });
    const takeoverHangup = h.live.delegationCreated(created("ctrl-takeover", "통화를 종료해 주세요"), { callEpoch: 1, bodySession: "sess" });

    assert.equal((await emptyHead).disposition, "duplicate_ignored");
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /통화를 종료해 주세요/u);
    h.clock.advance(1_000);
    assert.equal((await takeoverHangup).disposition, "delivered");

    await until(() => h.prompts().length === 2);
    h.clock.advance(1_000);
    assert.equal((await laterJob).disposition, "delivered");
  });

  it("refuses an empty-queue call-hangup at the write boundary if body/guard wait ages past staleCallControlMs", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { state: { isStreaming: true } });
    const stopReq = h.live.delegationCreated(created("ctrl-age", "통화 좀 끊어 줘"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.statuses.some((s) => s.delegationItemId === "ctrl-age" && s.disposition === "body_wait"));

    h.clock.advance(HANDOFF_LIMITS.staleCallControlMs + 500);
    h.wakeState({ isStreaming: false });

    const result = await stopReq;
    assert.equal(result.disposition, "input_refused");
    assert.equal(result.staleCallControlRefused, true);
    assert.equal(h.prompts().length, 0, "aged hangup must be refused at the write boundary without writing a prompt");
  });

  it("still forwards an immediate fresh call-hangup request when the queue is empty", { timeout: 15_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    const immediate = h.live.delegationCreated(created("ctrl-imm", "전화 끊자"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.clock.advance(1_000);
    assert.equal((await immediate).disposition, "delivered");
  });
});
