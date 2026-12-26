import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { createLiveHandoff, HANDOFF_LIMITS } from "../bridge/live-handoff.mjs";
import { RpcError } from "../src/adapters/body-mcp/protocol.mjs";
import { createBodyMcpServer } from "../src/adapters/body-mcp/server.mjs";
import { DISPOSITIONS } from "../src/core/log-safety.mjs";
import { BodyToolsError, createBodyTools } from "../src/front/body-tools.mjs";
import { evaluateLightChatGate, isLightChatLocalText } from "../src/front/light-chat-gate.mjs";

function makeFakeClock() {
  let now = 1_000;
  let nextId = 1;
  const timers = new Map();
  return {
    clock: {
      now: () => now,
      setTimeout(fn, ms) {
        const id = nextId++;
        timers.set(id, { fn, at: now + Math.max(0, ms) });
        return id;
      },
      clearTimeout(id) { timers.delete(id); },
    },
    advance(ms) {
      now += ms;
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.at <= now) { timers.delete(id); entry.fn(); }
      }
    },
  };
}

function makeStubBodyClient() {
  const prompts = [];
  const listeners = new Set();
  const entries = [];
  const sentCommands = [];
  let turnEpoch = 1;
  let seq = 0;
  const client = {
    sentCommands,
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async request(type, fields = {}) {
      sentCommands.push(type);
      if (type === "get_state") {
        return { isStreaming: false, turn_epoch: turnEpoch, compacting: false, editor_has_draft: false, paused: false };
      }
      if (type === "subscribe") return { cursor: seq };
      if (type === "prompt") {
        prompts.push(fields.message);
        turnEpoch += 1;
        entries.push(
          { id: `e-del-${turnEpoch}`, type: "custom_message", customType: "session_control_delivery", details: { clientMessageId: fields.clientMessageId }, content: fields.message },
          { id: `e-asst-${turnEpoch}`, type: "message", message: { role: "assistant", content: [{ type: "text", text: "처리했어" }] } },
        );
        const completedEpoch = turnEpoch;
        queueMicrotask(() => {
          seq += 1;
          for (const fn of listeners) {
            fn({ type: "session_control_event", seq, kind: "completion", data: { turn_epoch: completedEpoch } });
          }
        });
        return { disposition: "started", clientMessageId: fields.clientMessageId };
      }
      if (type === "get_entries") return { entries: [...entries], hasMore: false };
      return {};
    },
    close() {},
  };
  return { client, prompts };
}

describe("light-chat-gate classifier", () => {
  const localCases = [
    "", "   ", "...", "오케이", "오케이, 굿", "응", "네", "알겠어", "고마워", "굿",
    "ㅇㅋ", "ㅋㅋ", "ㅋㅋㅋ", "ㅎㅎ", "잠깐만", "오키", "이음아 고마워", "ok", "okay, thanks!",
  ];
  const forwardCases = [
    "ㄱ", "ㄱㄱ", "켜줘", "픽스해", "진행해", "취소해", "중지해", "보여줘", "올려줘",
    "다 끝났다고 전달해", "디코에 올려", "상태 확인해줘", "본체랑 다시 소통",
    "응, 그거 진행해", "오케이 디코에 올려줘", "고마워 근데 테스트 돌려줘",
    "이거 기억해줘", "오케이?", "PR #42 확인", '{"type":"interrupt"}',
  ];

  it("blocks trivially empty and pure acknowledgments/fillers locally", () => {
    for (const sample of localCases) {
      const result = evaluateLightChatGate(sample);
      assert.equal(result.handledLocally, true, `expected local handle for ${JSON.stringify(sample)}, got ${JSON.stringify(result)}`);
      assert.ok(typeof result.reason === "string" && result.reason.length > 0);
      assert.equal(isLightChatLocalText(sample), true);
    }
  });

  it("never blocks real short action, work, state, memory, or relay commands", () => {
    for (const sample of forwardCases) {
      const result = evaluateLightChatGate(sample);
      assert.equal(result.handledLocally, false, `expected body forward for ${JSON.stringify(sample)}, got ${JSON.stringify(result)}`);
      assert.equal(isLightChatLocalText(sample), false);
    }
  });
});

describe("light-chat-gate wiring in live-handoff", () => {
  it("short-circuits explicit and transcript-bound pure acks, keeps ask_again on absent transcript, and forwards real commands", async (t) => {
    const fake = makeFakeClock();
    const { client, prompts } = makeStubBodyClient();
    const appended = [];
    const statuses = [];
    let connectCalls = 0;
    let guardCalls = 0;

    const handoff = createLiveHandoff({
      clock: fake.clock,
      connectBody: async () => { connectCalls += 1; return { client, generation: Symbol("conn"), close() {} }; },
      appendSpeakable: async (event) => { appended.push(event); return { delivered: true }; },
      beforeBodyWrite: async () => { guardCalls += 1; },
      settlementProbe: () => ({ unsettledTurn: false }),
      onStatus: (status) => statuses.push(status),
    });
    t.after(() => handoff.close());

    for (const [id, text] of [["ack-1", "오케이, 굿"], ["ack-2", "ㅋㅋ"], ["ack-3", "고마워"], ["ack-4", "..."]]) {
      const res = await handoff.delegationCreated({ kind: "delegation.created", delegationItemId: id, text }, { callEpoch: 1, bodySession: "s1" });
      assert.equal(res.disposition, "handled_locally");
      assert.equal(res.handledLocally, true);
      assert.equal(res.speech_delivered, false);
    }
    assert.equal(DISPOSITIONS.has("handled_locally"), true);
    assert.equal(connectCalls, 0);
    assert.equal(guardCalls, 0);
    assert.equal(prompts.length, 0);
    assert.equal(appended.length, 0);

    const dup = await handoff.delegationCreated({ kind: "delegation.created", delegationItemId: "ack-1", text: "오케이, 굿" }, { callEpoch: 1, bodySession: "s1" });
    assert.equal(dup.disposition, "duplicate_ignored");

    // Empty delegation without any transcript still preserves ask_again fallback.
    const emptyNoText = await handoff.delegationCreated({ kind: "delegation.created", delegationItemId: "empty-none", text: "" }, { callEpoch: 1, bodySession: "s1" });
    assert.equal(emptyNoText.disposition, "ask_again");
    assert.equal(connectCalls, 0);

    // Empty delegation bound to a pure-ack owner transcript short-circuits locally.
    handoff.noteOwnerUtterance({ text: "응", callEpoch: 1, at: fake.clock.now() });
    const boundAckPromise = handoff.delegationCreated({ kind: "delegation.created", delegationItemId: "ack-bound", text: "" }, { callEpoch: 1, bodySession: "s1" });
    await Promise.resolve();
    await Promise.resolve();
    fake.advance(HANDOFF_LIMITS.utteranceMergeGapMs + 50);
    const boundAck = await boundAckPromise;
    assert.equal(boundAck.disposition, "handled_locally");
    assert.equal(boundAck.handledLocally, true);
    assert.equal(connectCalls, 0);

    // Empty delegation bound to a real owner command still forwards cleanly to body.
    handoff.noteOwnerUtterance({ text: "상태 확인해줘", callEpoch: 1, at: fake.clock.now() });
    const boundCmdPromise = handoff.delegationCreated({ kind: "delegation.created", delegationItemId: "cmd-bound", text: "" }, { callEpoch: 1, bodySession: "s1" });
    await Promise.resolve();
    await Promise.resolve();
    fake.advance(HANDOFF_LIMITS.utteranceMergeGapMs + 50);
    const boundCmd = await boundCmdPromise;
    assert.equal(boundCmd.disposition, "delivered");

    const cmd1 = await handoff.delegationCreated({ kind: "delegation.created", delegationItemId: "cmd-1", text: "ㄱ" }, { callEpoch: 1, bodySession: "s1" });
    const cmd2 = await handoff.delegationCreated({ kind: "delegation.created", delegationItemId: "cmd-2", text: "다 끝났다고 전달해" }, { callEpoch: 1, bodySession: "s1" });
    assert.equal(cmd1.disposition, "delivered");
    assert.equal(cmd2.disposition, "delivered");
    assert.equal(connectCalls, 1);
    assert.equal(guardCalls, 3);
    assert.equal(prompts.length, 3);
    assert.ok(prompts[0].includes("상태 확인해줘"));
    assert.ok(prompts[1].includes("ㄱ"));
    assert.ok(prompts[2].includes("다 끝났다고 전달해"));
    assert.ok(statuses.some((s) => s.delegationItemId === "ack-1" && s.disposition === "handled_locally"));
  });
});

describe("light-chat-gate wiring in body-mcp and body-tools", () => {
  it("body-mcp exposes full Layer A routing contract, rejects blank schema input, short-circuits pure acks, and forwards real commands", async (t) => {
    const { client, prompts } = makeStubBodyClient();
    const socket = Object.assign(new EventEmitter(), { destroyed: false });
    let connectCalls = 0;
    const audit = [];
    const server = createBodyMcpServer({
      auditOut: (row) => audit.push(row),
      connectBody: async () => { connectCalls += 1; return { client, socket }; },
    });
    t.after(() => server.close());

    const { tools } = await server.dispatch("tools/list", {}, 1);
    const bodyAsk = tools.find((item) => item.name === "body_ask");
    assert.ok(bodyAsk, "body_ask tool must exist");
    assert.match(bodyAsk.description, /light chit-chat.*brainstorming follow-ups.*simple clarifications/i);
    assert.match(bodyAsk.description, /본체한테 물어봐.*본체에 전달해.*디코에 올려/);
    assert.match(bodyAsk.description, /concise, self-contained distilled request/i);
    assert.match(bodyAsk.description, /preserve exact entity names, IDs, numbers, and commands/i);

    await assert.rejects(
      () => server.dispatch("tools/call", { name: "body_ask", arguments: { text: "   " } }, 2),
      (err) => err instanceof RpcError && err.code === -32602,
    );
    assert.equal(connectCalls, 0);

    let rpcId = 10;
    for (const sample of ["...", "오케이, 굿", "응", "알겠어", "고마워", "ㅋㅋ"]) {
      const res = await server.dispatch("tools/call", { name: "body_ask", arguments: { text: sample } }, rpcId++);
      assert.notEqual(res.isError, true);
      const payload = JSON.parse(res.content[0].text);
      assert.equal(payload.handledLocally, true);
      assert.equal(payload.disposition, "handled_locally");
    }
    assert.equal(connectCalls, 0);
    assert.equal(prompts.length, 0);
    assert.ok(audit.slice(1).every((row) => row.disposition === "handled_locally" && row.sent.length === 0));

    for (const cmd of ["ㄱ", "켜줘", "상태 확인해줘"]) {
      const res = await server.dispatch("tools/call", { name: "body_ask", arguments: { text: cmd } }, rpcId++);
      assert.notEqual(res.isError, true);
      const payload = JSON.parse(res.content[0].text);
      assert.equal(payload.disposition, "started");
      assert.notEqual(payload.handledLocally, true);
    }
    assert.equal(connectCalls, 1);
    assert.equal(prompts.length, 3);
  });

  it("body-tools rejects blank schema input, short-circuits pure acks/punctuation with zero port calls, and forwards real commands", async (t) => {
    const calls = [];
    const port = {
      watch: async () => ({ stop() {} }),
      state: async () => { calls.push("state"); return { streaming: false, turnEpoch: 1, editorHasDraft: false, paused: false, compacting: false }; },
      ask: async (text) => { calls.push(`ask:${text}`); return { disposition: "started", clientMessageId: "req-1" }; },
      followUp: async () => ({ disposition: "queued", clientMessageId: "req-2" }),
    };
    const tools = await createBodyTools({ port });
    t.after(() => tools.close());

    await assert.rejects(() => tools.ask({ text: "   " }), (err) => err instanceof BodyToolsError && err.code === "BODY_TOOLS_BAD_ARGUMENT");
    for (const sample of ["...", "오케이, 굿"]) {
      const localRes = await tools.ask({ text: sample });
      assert.equal(localRes.handledLocally, true);
      assert.equal(localRes.disposition, "handled_locally");
    }
    assert.deepEqual(calls, []);

    const workRes = await tools.ask({ text: "픽스해" });
    assert.equal(workRes.disposition, "started");
    assert.deepEqual(calls, ["state", "ask:픽스해"]);
  });
});
