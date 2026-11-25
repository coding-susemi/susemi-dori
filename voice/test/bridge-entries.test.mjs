// Pure correlation tests for the bridge: transcript parsing and final-answer extraction. No endpoint
// and no body are involved; entry objects are the engine's transcript shapes.
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BridgeError,
  extractFinalAnswerFromEntries,
  extractTurnOutcomeFromEntries,
  parseTranscriptText,
} from "../bridge/index.mjs";
import { admission, message } from "./support/bridge-fixtures.mjs";

describe("transcript parsing", () => {
  it("accepts text and Todo 4 JSON, trims it, and refuses empty text", () => {
    assert.equal(parseTranscriptText("  안녕  "), "안녕");
    assert.equal(parseTranscriptText({ text: " 문장 ", segments: [], elapsedMs: 3 }), "문장");
    assert.equal(parseTranscriptText({ text: " ", segments: [{ text: "첫" }, { text: " 둘째 " }] }), "첫 둘째");
    assert.throws(() => parseTranscriptText("   "), (error) => error instanceof BridgeError && error.code === "BRIDGE_EMPTY_TEXT");
    assert.throws(() => parseTranscriptText(42), (error) => error instanceof BridgeError && error.code === "BRIDGE_BAD_TRANSCRIPT");
  });
});

describe("final answer extraction", () => {
  it("returns the terminal answer after the matching delivery, never tool progress", () => {
    const entries = [
      admission("cid-1", "turn-8"),
      message("u1", "user", [{ type: "text", text: "질문" }]),
      message("a1", "assistant", [{ type: "text", text: "진행 중 문구" }, { type: "toolCall", name: "eval" }], { stopReason: "toolUse" }),
      message("t1", "toolResult", [{ type: "text", text: "도구 출력" }]),
      message("a2", "assistant", [{ type: "text", text: "BRIDGE_OK" }], { stopReason: "stop", model: "test-model" }),
      admission("cid-2", "turn-9"),
      message("a3", "assistant", [{ type: "text", text: "다음 턴 답" }], { stopReason: "stop" }),
    ];
    const found = extractFinalAnswerFromEntries(entries, "cid-1");
    assert.equal(found.text, "BRIDGE_OK");
    assert.equal(found.entryId, "a2");
    assert.equal(found.turnId, "turn-8");
    assert.equal(found.deliveryKind, "admission");
  });

  it("matches a session_control_delivery record and stops at the next delivery", () => {
    const entries = [
      { type: "custom_message", customType: "session_control_delivery", id: "s1", details: { delivery_id: "cid-x" } },
      message("a1", "assistant", [{ type: "text", text: "첫 답" }], { stopReason: "stop" }),
      { type: "custom_message", customType: "session_control_delivery", id: "s2", details: { delivery_id: "other" } },
      message("a2", "assistant", [{ type: "text", text: "이전 답" }], { stopReason: "stop" }),
    ];
    const found = extractFinalAnswerFromEntries(entries, "cid-x");
    assert.equal(found.text, "첫 답");
    assert.equal(found.deliveryKind, "session_control_delivery");
  });

  it("treats a terminal error or abort as a turn failure, not an answer", () => {
    for (const stopReason of ["error", "aborted"]) {
      const entries = [
        admission("cid-e", "turn-8"),
        message("u1", "user", [{ type: "text", text: "질문" }]),
        message("e1", "assistant", [{ type: "text", text: "모델 오류" }], { stopReason, errorMessage: "provider failed" }),
      ];
      assert.equal(extractFinalAnswerFromEntries(entries, "cid-e"), undefined);
      const outcome = extractTurnOutcomeFromEntries(entries, "cid-e");
      assert.equal(outcome.kind, "turn_error");
      assert.equal(outcome.stopReason, stopReason);
      assert.equal(outcome.errorMessage, "provider failed");
    }
    const failedWithPartialTool = [
      admission("cid-et", "turn-8"),
      message("et1", "assistant", [{ type: "text", text: "실패" }, { type: "toolCall", name: "eval" }], { stopReason: "error" }),
    ];
    assert.equal(extractTurnOutcomeFromEntries(failedWithPartialTool, "cid-et").kind, "turn_error");
    assert.equal(extractFinalAnswerFromEntries(failedWithPartialTool, "cid-et"), undefined);
  });

  it("returns undefined when no delivery or no terminal answer exists", () => {
    const noDelivery = [message("a1", "assistant", [{ type: "text", text: "답" }], { stopReason: "stop" })];
    assert.equal(extractFinalAnswerFromEntries(noDelivery, "cid-1"), undefined);
    const noAnswer = [admission("cid-1"), message("a1", "assistant", [{ type: "toolCall" }], { stopReason: "toolUse" })];
    assert.equal(extractFinalAnswerFromEntries(noAnswer, "cid-1"), undefined);
    const progressOnly = [
      admission("cid-p"),
      message("p1", "assistant", [{ type: "text", text: "진행 중" }, { type: "toolCall", name: "eval" }], { stopReason: "toolUse" }),
    ];
    assert.equal(extractFinalAnswerFromEntries(progressOnly, "cid-p"), undefined);
  });
});
