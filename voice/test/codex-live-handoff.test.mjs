// allow: SIZE_OK - one contract suite for one handoff state machine: the acceptance matrix
// (soft/hard deadlines, single wire frame, pagination, UTF-8 split, empty-content binding, strict
// steer, confirm-channel cancel) shares one fake body endpoint and one fake clock harness.
//
// Contract tests for plan Todo 5 (clientManagedHandoffs -> voice/bridge). The body is the repo's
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

const assistant = (id, text) => ({ id, type: "message", message: { role: "assistant", stopReason: "endTurn", content: [{ type: "text", text }] } });

function deliveryFor(clientMessageId, message, answer) {
  return [
    { id: `admission-${clientMessageId}`, type: "custom", customType: "rpc_client_message_admission", data: { clientMessageId } },
    { id: `user-${clientMessageId}`, type: "message", message: { role: "user", content: [{ type: "text", text: message }], clientMessageId } },
    assistant(`answer-${clientMessageId}`, answer),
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
  const conns = [];
  const completions = options.completions ?? [{ atMs: options.completionAtMs ?? 1_000, publish: true }];
  const answer = options.answer ?? "작업이 끝났어.";
  let visible = [];
  let delivery = [];
  let peer = null;
  let promptCount = 0;
  let subscriptionCount = 0;
  let seq = 0;
  let generation = Symbol("body-generation-1");

  const publish = () => { visible = [...pages.prefix, ...delivery, ...pages.suffix]; };
  const fake = await startFakeEndpoint({
    get_state: (command) => success(command, state),
    subscribe: (command, socketPeer) => {
      subscriptionCount += 1;
      peer = socketPeer;
      return success(command, { cursor: 0 });
    },
    prompt: (command) => {
      received.push(command);
      promptCount += 1;
      delivery = deliveryFor(command.clientMessageId, command.message, answer);
      if (options.unansweredFirstPrompt === true && promptCount === 1) {
        if (options.publishAt === "prompt") publish();
        return null;
      }
      if (options.refusalCode !== undefined) return refusal(command, options.refusalCode, "fixture refusal", "wait");
      state.isStreaming = true;
      state.turn_epoch += 1;
      if (options.publishAt === "prompt") publish();
      for (const plan of completions) {
        clock.setTimeout(() => {
          if (plan.publish !== false) publish();
          seq += 1;
          peer.send(feedEvent(seq, "completion", { turn_epoch: state.turn_epoch }));
        }, plan.atMs);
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
      const end = command.before === undefined ? visible.length : Math.max(0, visible.findIndex((entry) => entry.id === command.before));
      const start = Math.max(0, end - command.tail);
      const page = visible.slice(start, end);
      const nextBefore = start > 0 ? visible[start].id : undefined;
      return success(command, { entries: page, hasMore: start > 0, ...(nextBefore === undefined ? {} : { next_before: nextBefore }) });
    },
  });
  CLEANUPS.push(() => fake.close());

  const connect = options.connect ?? (async () => {
    const socket = await connectPlain(fake.path);
    const conn = {
      client: createClient(socket, { timeoutMs: options.requestTimeoutMs ?? 2_000 }),
      socket,
      generation,
      close: () => socket.destroy(),
    };
    conns.push(conn);
    return conn;
  });

  const live = createLiveHandoff({
    clock,
    connectBody: connect,
    appendSpeakable: (event) => { appended.push(event); },
    expectedSteerBuild: () => (options.steerBuild === undefined ? BUILD : options.steerBuild),
    confirmation: options.confirmation,
    onNotice: (notice) => notices.push(notice),
    onAudit: (row) => audit.push(row),
  });
  CLEANUPS.push(() => live.close());

  return {
    clock, fake, live, state, received, appended, notices, audit, conns,
    prompts: () => received.filter((entry) => entry.type === "prompt"),
    steers: () => received.filter((entry) => entry.type === "steer"),
    interrupts: () => received.filter((entry) => entry.type === "interrupt"),
    subscriptions: () => subscriptionCount,
    setGeneration(value) { generation = value; },
  };
}

const created = (id, text) => ({ kind: "delegation.created", delegationItemId: id, text });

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

    h.clock.advance(40_000);
    await tick();
    assert.equal(h.notices.length, 0, "an unrelated completion is ignored, not announced");

    h.clock.advance(80_000);
    await until(() => h.notices.length === 1);
    assert.equal(h.notices[0].kind, "soft_pending");
    assert.equal(h.notices[0].clientMessageId, h.prompts()[0].clientMessageId);

    h.clock.advance(7_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
    assert.equal(result.clientMessageId, h.prompts()[0].clientMessageId);
    assert.equal(result.speechText, "작업이 끝났어.");
    assert.equal(h.appended.length, 1);
    assert.deepEqual(h.appended[0], {
      type: "delegation.context.append",
      delegation_item_id: "dlg_127",
      channel: "speakable",
      content: [{ type: "input_text", text: "작업이 끝났어." }],
    });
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
    assert.match(result.say, /확인하지 못했어/u);
    h.clock.advance(100_000);
    await tick();
    assert.equal(h.prompts().length, 1, "zero resend after the hard deadline");
    assert.equal(h.interrupts().length, 0, "a deadline never cancels");
  });

  it("reconciles WRITE_OUTCOME_UNKNOWN by reading the delivery record, never resending", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, {
      requestTimeoutMs: 40,
      unansweredFirstPrompt: true,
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
    const h = await harness(t, { refusalCode: "session_busy", completionAtMs: 1_000 });
    const result = await h.live.delegationCreated(created("dlg_refused", "배포"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(result.disposition, "session_busy");
    assert.equal(h.prompts().length, 1);
  });

  it("refuses to write to a paused body", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { state: { paused: true } });
    const result = await h.live.delegationCreated(created("dlg_paused", "배포"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(result.disposition, "body_paused");
    assert.equal(h.prompts().length, 0);
  });

  for (const [name, state] of [["compacting", { compacting: true }], ["holding an editor draft", { editor_has_draft: true }]]) {
    it(`answers busy while the body is ${name}`, { timeout: 10_000 }, async (t) => {
      const h = await harness(t, { state });
      const result = await h.live.delegationCreated(created("dlg_preflight", "배포"), { callEpoch: 1, bodySession: "sess" });
      assert.equal(result.disposition, "body_busy");
      assert.equal(h.prompts().length, 0);
    });
  }
});

describe("live handoff input binding", () => {
  it("binds one unconsumed owner utterance only after 750 ms of quiet", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000 });
    h.live.noteOwnerUtterance({ text: "배포 상태 알려줘", callEpoch: 1 });
    const pending = h.live.delegationCreated(created("dlg_empty", ""), { callEpoch: 1, bodySession: "sess" });
    await tick();
    h.clock.advance(749);
    await tick();
    assert.equal(h.prompts().length, 0, "no write before the 750 ms settle");
    h.clock.advance(1);
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /배포 상태 알려줘/u);
    h.clock.advance(1_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
  });

  it("binds at the 3 s cap even while the owner keeps talking", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 1_000, publishAt: "prompt" });
    h.live.noteOwnerUtterance({ text: "배포", callEpoch: 1, at: 0 });
    const pending = h.live.delegationCreated(created("dlg_cap", ""), { callEpoch: 1, bodySession: "sess" });
    await tick();
    for (const at of [500, 1_000, 1_500, 2_000, 2_500]) h.live.noteOwnerUtterance({ text: `부분${at}`, callEpoch: 1, at });
    h.clock.advance(3_000);
    await until(() => h.prompts().length === 1);
    assert.match(h.prompts()[0].message, /배포 부분500/u);
    assert.match(h.prompts()[0].message, /부분2500/u);
    h.clock.advance(1_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
    assert.equal(h.prompts().length, 1);
  });

  it("asks again with zero writes when two owner utterances are ambiguous", { timeout: 10_000 }, async (t) => {
    const h = await harness(t);
    h.live.noteOwnerUtterance({ text: "첫번째", callEpoch: 1 });
    h.clock.advance(800);
    h.live.noteOwnerUtterance({ text: "두번째", callEpoch: 1 });
    const pending = h.live.delegationCreated(created("dlg_ambiguous", ""), { callEpoch: 1, bodySession: "sess" });
    await tick();
    h.clock.advance(750);
    const result = await pending;
    assert.equal(result.disposition, "ask_again");
    assert.equal(h.prompts().length, 0);
  });

  it("asks again with zero writes when no owner utterance exists", { timeout: 10_000 }, async (t) => {
    const h = await harness(t);
    const result = await h.live.delegationCreated(created("dlg_none", ""), { callEpoch: 1, bodySession: "sess" });
    assert.equal(result.disposition, "ask_again");
    assert.equal(h.prompts().length, 0);
    assert.equal(h.conns.length, 0, "no body connection is opened without content");
  });
});

describe("live handoff speakable output", () => {
  it("splits a 501-byte Korean answer into 498 + 3 UTF-8 bytes", { timeout: 10_000 }, async (t) => {
    const answer = "가".repeat(167);
    const h = await harness(t, { answer, completionAtMs: 1_000 });
    const pending = h.live.delegationCreated(created("dlg_500", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.clock.advance(1_000);
    const result = await pending;
    assert.equal(result.disposition, "delivered");
    assert.deepEqual(result.chunks.map((chunk) => Buffer.byteLength(chunk, "utf8")), [498, 3]);
    assert.equal(h.appended.length, 2);
    for (const event of h.appended) {
      assert.equal(event.channel, "speakable");
      assert.ok(Buffer.byteLength(event.content[0].text, "utf8") <= HANDOFF_LIMITS.speakableBytes);
    }
    assert.equal(h.appended.map((event) => event.content[0].text).join(""), answer);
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

  it("rejects a ninth outstanding delegation and never queues silently", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { connect: () => new Promise(() => {}) });
    for (let index = 0; index < HANDOFF_LIMITS.queue; index += 1) {
      void h.live.delegationCreated(created(`q-${index}`, "작업"), { callEpoch: 1, bodySession: `sess-${index}` });
    }
    const overflow = await h.live.delegationCreated(created("q-8", "작업"), { callEpoch: 1, bodySession: "sess-8" });
    assert.equal(overflow.disposition, "handoff_busy");
    assert.equal(h.prompts().length, 0);
  });

  it("answers busy instead of queueing behind an active body turn", { timeout: 10_000 }, async (t) => {
    const h = await harness(t, { completionAtMs: 60_000, publish: true });
    const first = h.live.delegationCreated(created("busy-1", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    const sameSession = await h.live.delegationCreated(created("busy-2", "상태"), { callEpoch: 1, bodySession: "sess" });
    assert.equal(sameSession.disposition, "body_busy");
    const otherSession = await h.live.delegationCreated(created("busy-3", "상태"), { callEpoch: 1, bodySession: "other" });
    assert.equal(otherSession.disposition, "body_busy");
    assert.equal(h.prompts().length, 1);
    h.live.close();
    assert.equal((await first).disposition, "closed");
  });

  it("never writes for an itemAdded handoff audit", { timeout: 10_000 }, async (t) => {
    const h = await harness(t);
    h.live.noteItemAdded({ type: "handoff_request", id: "item-1" });
    h.live.noteItemAdded({ type: "handoff_request", id: "item-2" });
    assert.equal(h.prompts().length, 0);
    assert.deepEqual(h.audit.map((row) => row.kind), ["item_added", "item_added"]);
  });
});

describe("live handoff teardown", () => {
  it("settles an empty-content binding closed inside the 750 ms window", { timeout: 10_000 }, async (t) => {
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
    h.live.noteOwnerUtterance({ text: "배포", callEpoch: 1 });
    const pending = h.live.delegationCreated(created("close-cap", ""), { callEpoch: 1, bodySession: "sess" });
    await tick();
    h.clock.advance(HANDOFF_LIMITS.utteranceSettleMs);
    h.live.noteOwnerUtterance({ text: "부분", callEpoch: 1, at: 2_900 });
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
    const h = await harness(t, { unansweredFirstPrompt: true });
    const pending = h.live.delegationCreated(created("close-admit", "배포"), { callEpoch: 1, bodySession: "sess" });
    await until(() => h.prompts().length === 1);
    h.live.close();
    const result = await guarded(pending);
    assert.equal(result.disposition, "closed");
    assert.equal(h.prompts().length, 1);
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
