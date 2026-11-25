// Contract tests for the transcript -> body -> final-answer bridge (label: contract-fake). Every
// endpoint is the fake in support/fake-endpoint.mjs reached through an injected connect; nothing here
// touches the real PiOMO body.
import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { BodyEndpointError } from "../src/adapters/body-endpoint/errors.mjs";
import { BridgeError, sendTranscriptToBody } from "../bridge/index.mjs";
import { BODY, admission, message, registry, stateData } from "./support/bridge-fixtures.mjs";
import { connectPlain, feedEvent, startFakeEndpoint, success } from "./support/fake-endpoint.mjs";

const cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fakeWithRegistry(handlers) {
  const fake = await startFakeEndpoint(handlers);
  const entry = await registry(fake.path);
  cleanups.push(() => fake.close(), entry.remove);
  return { fake, agentDir: entry.agentDir };
}

function rejectsWithCode(promise, code) {
  return assert.rejects(promise, (error) => error instanceof BodyEndpointError && error.code === code);
}

describe("sendTranscriptToBody", () => {
  it("subscribes before prompting and returns the final answer verified in the entries", async () => {
    let promptCommand;
    const entries = () => [
      admission(promptCommand.clientMessageId, "turn-8"),
      message("u1", "user", [{ type: "text", text: "질문" }]),
      message("a1", "assistant", [{ type: "text", text: "진행 중 문구" }, { type: "toolCall", name: "eval" }], { stopReason: "toolUse" }),
      message("a2", "assistant", [{ type: "text", text: "BRIDGE_OK" }], { stopReason: "stop", model: "test-model" }),
    ];
    const { fake, agentDir } = await fakeWithRegistry({
      get_state: (command) => success(command, stateData()),
      subscribe: (command) => success(command, { cursor: 1 }),
      prompt: (command, peer) => {
        promptCommand = command;
        setImmediate(() => peer.send(feedEvent(2, "completion", { turn_epoch: 8 })));
        return success(command, { disposition: "started", clientMessageId: command.clientMessageId, turnId: "turn-8" });
      },
      get_entries: (command) => success(command, { entries: entries(), hasMore: false }),
    });

    const result = await sendTranscriptToBody({
      transcript: "  질문  ",
      bodySession: BODY,
      agentDir,
      timeoutMs: 2000,
      connect: () => connectPlain(fake.path),
    });

    assert.equal(result.answer, "BRIDGE_OK");
    assert.equal(result.transcript, "질문");
    assert.equal(result.verifiedInEntries, true);
    assert.equal(result.turnEpoch, 8);
    assert.equal(result.turnId, "turn-8");
    assert.equal(result.disposition, "started");
    assert.equal(result.entryAttempts[0].tail, 20);
    assert.deepEqual(fake.received.map((command) => command.type), [
      "get_state", "get_state", "subscribe", "get_state", "prompt", "get_entries", "get_entries",
    ]);
  });

  it("ignores a replayed completion from the turn before the prompt", async () => {
    let promptCommand;
    const entries = () => [
      admission(promptCommand.clientMessageId, "turn-8"),
      message("u1", "user", [{ type: "text", text: "질문" }]),
      message("a2", "assistant", [{ type: "text", text: "BRIDGE_OK" }], { stopReason: "stop" }),
    ];
    const { fake, agentDir } = await fakeWithRegistry({
      get_state: (command) => success(command, stateData()),
      subscribe: (command, peer) => {
        peer.send(feedEvent(1, "completion", { turn_epoch: 7 }));
        return success(command, { cursor: 1 });
      },
      prompt: (command, peer) => {
        promptCommand = command;
        setImmediate(() => peer.send(feedEvent(2, "completion", { turn_epoch: 8 })));
        return success(command, { disposition: "started", clientMessageId: command.clientMessageId, turnId: "turn-8" });
      },
      get_entries: (command) => success(command, { entries: entries(), hasMore: false }),
    });

    const result = await sendTranscriptToBody({
      transcript: "질문",
      bodySession: BODY,
      agentDir,
      timeoutMs: 2000,
      connect: () => connectPlain(fake.path),
    });

    assert.equal(result.turnEpoch, 8);
  });

  it("refuses a fresh read that only holds an older delivery's identical answer", async () => {
    let promptCommand;
    let reads = 0;
    const currentWindow = () => [
      admission(promptCommand.clientMessageId, "turn-8"),
      message("u1", "user", [{ type: "text", text: "질문" }]),
      message("a-new", "assistant", [{ type: "text", text: "BRIDGE_OK" }], { stopReason: "stop" }),
    ];
    const staleWindow = [
      admission("old-a", "turn-7"),
      message("u-old", "user", [{ type: "text", text: "이전 질문" }]),
      message("a-old", "assistant", [{ type: "text", text: "BRIDGE_OK" }], { stopReason: "stop" }),
    ];
    const { fake, agentDir } = await fakeWithRegistry({
      get_state: (command) => success(command, stateData()),
      subscribe: (command) => success(command, { cursor: 1 }),
      prompt: (command, peer) => {
        promptCommand = command;
        setImmediate(() => peer.send(feedEvent(2, "completion", { turn_epoch: 8 })));
        return success(command, { disposition: "started", clientMessageId: command.clientMessageId, turnId: "turn-8" });
      },
      get_entries: (command) => {
        reads += 1;
        return success(command, { entries: reads === 1 ? currentWindow() : staleWindow, hasMore: false });
      },
    });

    await assert.rejects(
      sendTranscriptToBody({ transcript: "질문", bodySession: BODY, agentDir, timeoutMs: 2000, connect: () => connectPlain(fake.path) }),
      (error) => error instanceof BridgeError
        && error.code === "BRIDGE_ANSWER_NOT_PERSISTED"
        && error.detail.attempts.every((attempt) => attempt.matched === false),
    );
    assert.ok(reads >= 2);
  });

  it("throws BRIDGE_TURN_ERROR for a terminal error or abort", async () => {
    for (const stopReason of ["error", "aborted"]) {
      let promptCommand;
      const entries = () => [
        admission(promptCommand.clientMessageId, "turn-8"),
        message("u1", "user", [{ type: "text", text: "질문" }]),
        message("e1", "assistant", [{ type: "text", text: "모델 오류" }], { stopReason, errorMessage: "provider failed" }),
      ];
      const { fake, agentDir } = await fakeWithRegistry({
        get_state: (command) => success(command, stateData()),
        subscribe: (command) => success(command, { cursor: 1 }),
        prompt: (command, peer) => {
          promptCommand = command;
          setImmediate(() => peer.send(feedEvent(2, "completion", { turn_epoch: 8 })));
          return success(command, { disposition: "started", clientMessageId: command.clientMessageId, turnId: "turn-8" });
        },
        get_entries: (command) => success(command, { entries: entries(), hasMore: false }),
      });

      await assert.rejects(
        sendTranscriptToBody({ transcript: "질문", bodySession: BODY, agentDir, timeoutMs: 2000, connect: () => connectPlain(fake.path) }),
        (error) => error instanceof BridgeError
          && error.code === "BRIDGE_TURN_ERROR"
          && error.detail.stopReason === stopReason
          && error.detail.errorMessage === "provider failed",
      );
    }
  });

  it("surfaces BODY_ENDPOINT_CLOSED when the endpoint drops the prompt", async () => {
    const { fake, agentDir } = await fakeWithRegistry({
      get_state: (command) => success(command, stateData()),
      subscribe: (command) => success(command, { cursor: 1 }),
      prompt: (_command, peer) => {
        peer.drop();
        return null;
      },
    });
    await rejectsWithCode(
      sendTranscriptToBody({ transcript: "질문", bodySession: BODY, agentDir, timeoutMs: 2000, connect: () => connectPlain(fake.path) }),
      "BODY_ENDPOINT_CLOSED",
    );
  });

  it("surfaces BODY_ENDPOINT_TIMEOUT when the endpoint holds the prompt open", async () => {
    const { fake, agentDir } = await fakeWithRegistry({
      get_state: (command) => success(command, stateData()),
      subscribe: (command) => success(command, { cursor: 1 }),
      prompt: () => null,
    });
    await rejectsWithCode(
      sendTranscriptToBody({ transcript: "질문", bodySession: BODY, agentDir, timeoutMs: 200, connect: () => connectPlain(fake.path) }),
      "BODY_ENDPOINT_TIMEOUT",
    );
  });

  it("refuses a paused body before prompting", async () => {
    const { fake, agentDir } = await fakeWithRegistry({ get_state: (command) => success(command, stateData({ paused: true })) });
    await assert.rejects(
      sendTranscriptToBody({ transcript: "질문", bodySession: BODY, agentDir, timeoutMs: 2000, connect: () => connectPlain(fake.path) }),
      (error) => error instanceof BridgeError && error.code === "BRIDGE_BODY_PAUSED",
    );
    assert.deepEqual(fake.received.map((command) => command.type), ["get_state", "get_state"]);
  });
});
