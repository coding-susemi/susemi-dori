import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { connectPlain, refusal, startFakeEndpoint, success } from "./support/fake-endpoint.mjs";
import { createClient } from "../src/adapters/body-endpoint/client.mjs";
import { createBodyMcpServer } from "../src/adapters/body-mcp/server.mjs";
import { sanitizeForSpeech, scrubSecrets } from "../src/adapters/body-mcp/speakable.mjs";
import { toSpeech } from "../src/front/speech-chunks.mjs";

const build = "fixture-build";
const writes = (fake) => fake.received.filter(({ type }) => ["prompt", "follow_up", "steer", "interrupt"].includes(type));
const rpc = (server, name, args, id = 1) => server.dispatch("tools/call", { name, arguments: args }, id);
const call = async (...args) => JSON.parse((await rpc(...args)).content[0].text);
const stateFixture = { isStreaming: false, turn_epoch: 8, compacting: false, editor_has_draft: false, paused: false };

async function fixture(t, options = {}) {
  const state = { ...stateFixture, ...options.state };
  let opened = 0;
  let latestSocket;
  let now = 0;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimeout(fn, ms) { const key = Symbol(); timers.set(key, { fn, at: now + ms }); return key; },
    clearTimeout: (key) => timers.delete(key),
  };
  const fake = await startFakeEndpoint({
    get_state: (command) => success(command, state),
    subscribe: (command) => success(command, {}),
    prompt: (command) => success(command, { disposition: "started" }),
    follow_up: (command) => success(command, { disposition: "queued" }),
    steer: (command) => success(command, { disposition: "queued" }),
    ...options.handlers,
  });
  const audit = [];
  const server = createBodyMcpServer({
    clock,
    auditOut: (row) => audit.push(row),
    expectedSteerBuild: options.trusted ? () => opened === 1 ? build : undefined : undefined,
    connectBody: async () => {
      const socket = await connectPlain(fake.path);
      latestSocket = socket;
      opened += 1;
      return { client: createClient(socket, { timeoutMs: options.timeoutMs }), socket };
    },
  });
  t.after(async () => { await server.close(); await fake.close(); });
  return {
    state, fake, server, audit, opened: () => opened,
    async disconnect() {
      const closed = once(latestSocket, "close");
      fake.dropClients();
      await closed;
    },
    advance(ms) {
      now += ms;
      for (const [key, timer] of timers) if (timer.at <= now) { timers.delete(key); timer.fn(); }
    },
  };
}

for (const [name, line] of [
  ["drive with spaces", String.raw`저장 C:\기타 작업\보고서`],
  ["one-component POSIX", "저장 위치 /tmp"],
  ["ordinary UNC", String.raw`저장 \\server\한국어 공유\보고서`],
  ["extended UNC", String.raw`저장 \\?\UNC\server\한국어 공유\보고서`],
  ["forward UNC", "저장 //server/한국어 공유/보고서"],
  ["decomposed UNC", "//server/공유/보고서".normalize("NFD")],
]) {
  test(`speech excludes ${name} before paths can split`, () => {
    const spoken = sanitizeForSpeech(`For you: 일이 끝났어.\n${line}`);
    assert.deepEqual(spoken.sentences, ["일이 끝났어.", "자세한 건 화면에 적어 뒀어"]);
  });
}

test("speech drops dashboard, code, table, and symbol-only lines", () => {
  const spoken = sanitizeForSpeech("준비됐어.\n상황판: https://example.invalid/board\n~~~js\n표시하면 안 돼\n~~~\n| 가 | 나 |\n!!!");
  assert.deepEqual(spoken.sentences, ["준비됐어.", "자세한 건 화면에 적어 뒀어"]);
});

test("speech counts secret sentences before punctuation can split them", () => {
  const spoken = sanitizeForSpeech("준비됐어.\npassword=sample.value\nsk-fixturevalue\n이어서 할게.");
  assert.equal(spoken.redactedSecrets, 2);
  assert.doesNotMatch(spoken.speechText, /sample|value|password/);
  assert.match(spoken.speechText, /이어서 할게/);
});

test("screenAvailable suppresses the screen notice while preserving secret/code/path suppression", () => {
  const SCREEN = "자세한 건 화면에 적어 뒀어";
  const SECRET = "비밀값처럼 보이는 내용은 읽지 않았어";

  const boardOff = sanitizeForSpeech("상황판: 화면 링크", { screenAvailable: false });
  assert.equal(boardOff.sentences.includes(SCREEN), false);
  assert.equal(boardOff.speechText, "");

  const boardOn = sanitizeForSpeech("상황판: 화면 링크", { screenAvailable: true });
  assert.deepEqual(boardOn.sentences, [SCREEN]);

  const secretInput = "token=sk-abcdefghijklmnop\n상황판: C:/x";
  const secretOff = sanitizeForSpeech(secretInput, { screenAvailable: false });
  assert.deepEqual(secretOff.sentences, [SECRET]);
  assert.equal(secretOff.sentences.includes(SCREEN), false);
  assert.doesNotMatch(secretOff.speechText, /sk-abcdefghijklmnop|C:\/x/);

  const secretOn = sanitizeForSpeech(secretInput, { screenAvailable: true });
  assert.deepEqual(secretOn.sentences, [SCREEN, SECRET]);
  assert.doesNotMatch(secretOn.speechText, /sk-abcdefghijklmnop|C:\/x/);

  for (const body of ["`npm test`", "`npm test` 실행해"]) {
    const sanOff = sanitizeForSpeech(body, { screenAvailable: false });
    const sanOn = sanitizeForSpeech(body, { screenAvailable: true });
    const tsOff = toSpeech(body, { screenAvailable: false });
    const tsOn = toSpeech(body, { screenAvailable: true });

    assert.equal(sanOff.sentences.filter((s) => s === SCREEN).length, 0);
    assert.equal(sanOn.sentences.filter((s) => s === SCREEN).length, 1);
    assert.equal(tsOff.filter((s) => s === SCREEN).length, 0);
    assert.equal(tsOn.filter((s) => s === SCREEN).length, 1);

    for (const out of [sanOff.speechText, sanOn.speechText, tsOff.join(" "), tsOn.join(" ")]) {
      assert.doesNotMatch(out, /npm test/);
    }
  }

  for (const bad of [null, undefined, 123, {}]) {
    assert.deepEqual(sanitizeForSpeech(bad, { screenAvailable: false }), { speechText: "", sentences: [], redactedSecrets: 0 });
    assert.deepEqual(toSpeech(bad, { screenAvailable: false }), []);
  }
});

test("toSpeech hides dashboard lines while respecting screenAvailable and keeping normal sentences", () => {
  const SCREEN = "자세한 건 화면에 적어 뒀어";

  for (const [body, expectedSpeech] of [
    ["상황판: 화면 링크", []],
    ["  상황판 : C:/x/board", []],
    ["준비가 끝났어.\n상황판: C:/x/board", ["준비가 끝났어."]],
  ]) {
    const off = toSpeech(body, { screenAvailable: false });
    const on = toSpeech(body, { screenAvailable: true });
    const omitted = toSpeech(body);

    assert.deepEqual(off, expectedSpeech);
    assert.deepEqual(on, [...expectedSpeech, SCREEN]);
    assert.deepEqual(omitted, [...expectedSpeech, SCREEN]);
    assert.equal(off.filter((x) => x === SCREEN).length, 0);
    assert.equal(on.filter((x) => x === SCREEN).length, 1);
    assert.equal(omitted.filter((x) => x === SCREEN).length, 1);

    for (const out of [off, on, omitted]) {
      const joined = out.join("\n");
      assert.doesNotMatch(joined, /상황판|화면 링크|C:\/x\/board/);
    }
  }

  for (const opts of [{ screenAvailable: false }, { screenAvailable: true }, undefined]) {
    const plain = toSpeech("준비가 끝났어.", opts);
    assert.deepEqual(plain, ["준비가 끝났어."]);
    assert.equal(plain.includes(SCREEN), false);
  }

  for (const body of ["`npm test`", "`npm test` 실행해"]) {
    const off = toSpeech(body, { screenAvailable: false });
    const on = toSpeech(body, { screenAvailable: true });
    const omitted = toSpeech(body);

    assert.equal(off.filter((x) => x === SCREEN).length, 0);
    assert.equal(on.filter((x) => x === SCREEN).length, 1);
    assert.equal(omitted.filter((x) => x === SCREEN).length, 1);
    for (const out of [off, on, omitted]) {
      assert.doesNotMatch(out.join(" "), /npm test/);
    }
  }

  for (const bad of [null, undefined, 123, {}]) {
    for (const opts of [{ screenAvailable: false }, { screenAvailable: true }, undefined]) {
      assert.deepEqual(toSpeech(bad, opts), []);
    }
  }
});

test("audit scrub covers nested keys and values without obscuring fixed receipt IDs", () => {
  const receipt = "voice-12345678-1234-4123-8123-123456789012";
  const safe = scrubSecrets({ requestId: receipt, args: { "sk-fixturekey": "token=fixturevalue", text: receipt } });
  assert.equal(safe.requestId, receipt);
  assert.doesNotMatch(JSON.stringify(safe.args), /fixturekey|fixturevalue|12345678/);
});

test("ask with an explicitly repeated ID is delivered once, then conflicting text fails", async (t) => {
  const f = await fixture(t);
  const a = await call(f.server, "body_ask", { text: "첫 요청", id: "stable" });
  const b = await call(f.server, "body_ask", { text: "첫 요청", id: "stable" }, 2);
  const conflict = await rpc(f.server, "body_ask", { text: "다른 요청", id: "stable" }, 3);
  assert.equal(a.disposition, "started");
  assert.equal(b.requestId, a.requestId);
  assert.equal(b.duplicate, true);
  assert.equal(conflict.isError, true);
  assert.deepEqual(writes(f.fake).map(({ type }) => type), ["prompt"]);
});

test("paused ask sends no write", async (t) => {
  const f = await fixture(t, { state: { paused: true, isStreaming: true } });
  assert.equal((await call(f.server, "body_ask", { text: "지금은 보류" })).disposition, "body_paused");
  assert.deepEqual(writes(f.fake), []);
});

test("a known busy refusal can fall back once, with an accurate per-call audit", async (t) => {
  const f = await fixture(t, { handlers: { prompt: (cmd) => refusal(cmd, "session_busy", "busy", "prompt") } });
  assert.equal((await call(f.server, "body_ask", { text: "다음에 해 줘" })).disposition, "queued");
  assert.deepEqual(writes(f.fake).map(({ type }) => type), ["prompt", "follow_up"]);
  assert.deepEqual(f.audit.at(-1).sent, f.fake.received.map(({ type }) => type));
});

for (const [name, turn, streaming, disposition] of [
  ["idle", 8, false, "no_running_work"],
  ["stale", 7, true, "turn_conflict"],
]) {
  test(`cancel prepare rejects ${name} without a write`, async (t) => {
    const f = await fixture(t, { state: { isStreaming: streaming } });
    assert.equal((await call(f.server, "body_cancel_prepare", { turn })).disposition, disposition);
    assert.deepEqual(writes(f.fake), []);
  });
}

for (const [delay, disposition] of [[0, "owner_confirmation_required"], [15000, "owner_confirmation_required"], [30000, "expired"]]) {
  test(`cancel commit after ${delay}ms is ${disposition} and single use`, async (t) => {
    const f = await fixture(t, { state: { isStreaming: true } });
    const token = await call(f.server, "body_cancel_prepare", { turn: 8 });
    assert.equal(token.expiresInMs, 30000);
    f.advance(delay);
    const args = { confirmationId: token.confirmationId };
    assert.equal((await call(f.server, "body_cancel_commit", args)).disposition, disposition);
    assert.equal((await call(f.server, "body_cancel_commit", args)).disposition, "confirmation_unavailable");
    assert.deepEqual(writes(f.fake), []);
  });
}

test("re-prepare makes the earlier confirmation unavailable", async (t) => {
  const f = await fixture(t, { state: { isStreaming: true } });
  const token = await call(f.server, "body_cancel_prepare", { turn: 8 });
  await call(f.server, "body_cancel_prepare", { turn: 8 });
  assert.equal((await call(f.server, "body_cancel_commit", { confirmationId: token.confirmationId })).disposition,
    "confirmation_unavailable");
  assert.deepEqual(writes(f.fake), []);
});

for (const [name, state, trusted, turn, disposition] of [
  ["self-report alone", { voiceStrictSteerVersion: 1, voiceStrictSteerBuild: build }, false, 8, "BLOCKED_BODY_STEER_ADMISSION"],
  ["wrong build", { voiceStrictSteerVersion: 1, voiceStrictSteerBuild: "different" }, true, 8, "BLOCKED_BODY_STEER_ADMISSION"],
  ["wrong version", { voiceStrictSteerVersion: 2, voiceStrictSteerBuild: build }, true, 8, "BLOCKED_BODY_STEER_ADMISSION"],
  ["stale", { voiceStrictSteerVersion: 1, voiceStrictSteerBuild: build }, true, 7, "turn_conflict"],
  ["active and exact", { voiceStrictSteerVersion: 1, voiceStrictSteerBuild: build }, true, 8, "queued"],
  ["idle", { voiceStrictSteerVersion: 1, voiceStrictSteerBuild: build, isStreaming: false }, true, 8, "no_running_work"],
]) {
  test(`redirect gates ${name} using the connection's current state`, async (t) => {
    const f = await fixture(t, { state: { isStreaming: true, ...state }, trusted });
    assert.equal((await call(f.server, "body_redirect", { text: "방향 바꿔", turn })).disposition, disposition);
    if (disposition === "queued") {
      assert.equal(writes(f.fake).length, 1);
      const [command] = writes(f.fake);
      assert.equal(command.type, "steer");
      assert.equal(command.expected_turn_id, 8);
      assert.equal(command.whenIdle, "reject");
      assert.match(command.clientMessageId, /^voice-/);
    } else assert.deepEqual(writes(f.fake), []);
  });
}

test("reconnect invalidates both the old cancel token and the old generation's redirect trust", async (t) => {
  const dropped = Promise.withResolvers();
  const f = await fixture(t, {
    state: { isStreaming: true, voiceStrictSteerVersion: 1, voiceStrictSteerBuild: build },
    trusted: true,
    handlers: { steer: (_cmd, peer) => { peer.drop(); dropped.resolve(); return null; } },
  });
  const token = await call(f.server, "body_cancel_prepare", { turn: 8 });
  const attempt = call(f.server, "body_redirect", { text: "방향 바꿔", turn: 8 }, 2);
  await dropped.promise;
  assert.equal((await attempt).disposition, "WRITE_OUTCOME_UNKNOWN");
  assert.equal((await call(f.server, "body_cancel_commit", { confirmationId: token.confirmationId }, 3)).disposition,
    "confirmation_unavailable");
  assert.equal((await call(f.server, "body_redirect", { text: "방향 바꿔", turn: 8 }, 4)).disposition, "BLOCKED_BODY_STEER_ADMISSION");
  assert.equal(f.opened(), 2);
  assert.deepEqual(writes(f.fake).map(({ type }) => type), ["steer"]);
});

test("a lost prompt response neither retries on timeout nor starts a duplicate after reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const arrived = Promise.withResolvers();
  const f = await fixture(t, { timeoutMs: 100, handlers: { prompt: () => { arrived.resolve(); return null; } } });
  const args = { text: "한 번만", id: "lost-write" };
  const first = call(f.server, "body_ask", args, 7);
  await arrived.promise;
  const duplicate = call(f.server, "body_ask", args, 7);
  t.mock.timers.tick(100);
  assert.equal((await first).disposition, "WRITE_OUTCOME_UNKNOWN");
  assert.equal((await duplicate).duplicate, true);
  await f.disconnect();
  await call(f.server, "body_status", {}, 8);
  await call(f.server, "body_ask", args, 9);
  assert.equal(f.opened(), 2);
  assert.deepEqual(writes(f.fake).map(({ type }) => type), ["prompt"]);
  assert.deepEqual(f.audit.filter((row) => row.sent.includes("prompt")).map((row) => row.disposition), ["WRITE_OUTCOME_UNKNOWN"]);
});
