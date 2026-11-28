import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AGENT_INSTR_SKIP,
  BACKING_THREAD_POLICY,
  LANGUAGE_AND_VOICE,
  VOICE_DELEGATION_POLICY,
  buildBackingThreadInstructions,
  buildRealtimePrompt,
  buildRealtimeStart,
} from "../src/front/codex-live-prompts.mjs";

const SENTENCE_ONE_DELEGATION =
  "Publish at most one delegation for the owner's current request. If the owner is still speaking or adding detail, wait and include it in the same request instead of publishing a second delegation.";
const SENTENCE_NO_REPUBLISH =
  "If the bridge reports that work is queued or running, do not publish the same delegation again; keep the conversation going.";
const SENTENCE_SAY_ONCE =
  "When the bridge appends a status or result, say it once in Korean and continue. Never invent progress or a result.";

const MODULE_PATH = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
  "front",
  "codex-live-prompts.mjs",
);

describe("codex-live-prompts", () => {
  it("buildRealtimePrompt() includes all three async delegation policy sentences verbatim", () => {
    const prompt = buildRealtimePrompt();
    assert.ok(prompt.includes(LANGUAGE_AND_VOICE));
    assert.ok(prompt.includes(VOICE_DELEGATION_POLICY));
    assert.ok(prompt.includes(SENTENCE_ONE_DELEGATION));
    assert.ok(prompt.includes(SENTENCE_NO_REPUBLISH));
    assert.ok(prompt.includes(SENTENCE_SAY_ONCE));
  });

  it("buildBackingThreadInstructions() omits the realtime delegation sentences and ends with _AGENT_INSTR_SKIP", () => {
    const backing = buildBackingThreadInstructions();
    assert.equal(AGENT_INSTR_SKIP, "_AGENT_INSTR_SKIP");
    assert.ok(backing.includes(BACKING_THREAD_POLICY));
    assert.equal(backing.includes(SENTENCE_ONE_DELEGATION), false);
    assert.equal(backing.includes(SENTENCE_NO_REPUBLISH), false);
    assert.equal(backing.includes(SENTENCE_SAY_ONCE), false);
    assert.equal(backing.includes("Publish at most one delegation"), false);
    assert.equal(backing.includes("do not publish the same delegation again"), false);
    assert.equal(backing.includes("say it once in Korean"), false);

    const lines = backing.split("\n");
    assert.equal(lines[lines.length - 1], "_AGENT_INSTR_SKIP");
  });

  it("is deterministic with no os/env access or absolute paths", () => {
    const source = readFileSync(MODULE_PATH, "utf8");
    assert.equal(/process\.env|\bos\b|node:os|import\.meta\.env/.test(source), false);

    const promptA = buildRealtimePrompt();
    const promptB = buildRealtimePrompt();
    const backingA = buildBackingThreadInstructions();
    const backingB = buildBackingThreadInstructions();
    assert.equal(promptA, promptB);
    assert.equal(backingA, backingB);

    for (const surface of [promptA, backingA]) {
      assert.equal(/[A-Za-z]:\\/.test(surface), false);
      assert.equal(/[A-Za-z]:\//.test(surface), false);
      assert.equal(/(?:^|\s)\/(?:Users|home|tmp|var|etc|opt)\//.test(surface), false);
    }

    const start = buildRealtimeStart({ voice: "alloy", model: "gpt-realtime" });
    assert.equal(start.prompt, promptA);
    assert.equal(start.realtimeStartInstructions, backingA);
  });
});
