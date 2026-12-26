import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AGENT_INSTR_SKIP,
  BACKING_THREAD_POLICY,
  KOREAN_INITIAL_ITEMS,
  LANGUAGE_AND_VOICE,
  VOICE_DELEGATION_POLICY,
  buildBackingThreadInstructions,
  buildRealtimePrompt,
  buildRealtimeStart,
} from "../src/front/codex-live-prompts.mjs";
import {
  DEFAULT_CONTEXT_FILE,
  loadVoiceContext,
  parseCodexDiscordArgs,
} from "../src/cli/codex-discord.mjs";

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
    assert.deepEqual(start.initialItems, KOREAN_INITIAL_ITEMS);
  });

  it("keeps agentInstructions on the realtime prompt only and seeds Korean initialItems", () => {
    const start = buildRealtimeStart({
      voice: "haetsal",
      agentInstructions: "PiOMO 하네스 요약",
    });
    assert.ok(start.prompt.includes("PiOMO 하네스 요약"));
    assert.equal(start.realtimeStartInstructions.includes("PiOMO 하네스 요약"), false);
    assert.equal(buildBackingThreadInstructions({ agentInstructions: "PiOMO 하네스 요약" }).includes("PiOMO 하네스 요약"), false);
    assert.equal(start.realtimeStartInstructions.split("\n").at(-1), "_AGENT_INSTR_SKIP");
    assert.equal(start.initialItems.length, 2);
    assert.equal(start.initialItems[0].role, "user");
    assert.equal(start.initialItems[1].role, "assistant");
  });

  it("loads the default PiOMO voice context without paths, URLs, or secrets", () => {
    const text = loadVoiceContext(parseCodexDiscordArgs([]).options);
    assert.ok(typeof text === "string" && text.length > 0, `expected context at ${DEFAULT_CONTEXT_FILE}`);
    assert.equal(/[A-Za-z]:\\|https?:\/\/|sk-[A-Za-z0-9]+/.test(text), false);
    assert.equal(loadVoiceContext(parseCodexDiscordArgs(["--no-context"]).options), null);
    assert.throws(() => loadVoiceContext(parseCodexDiscordArgs(["--context-file", "./missing-context.md"]).options), /CLI_INVALID_VALUE|not found/);
  });

  it("encodes Layer A light-chat local handling, 4 body-routing categories, and concise distilled forwarding on realtime prompt only", () => {
    const prompt = buildRealtimePrompt();
    const backing = buildBackingThreadInstructions();
    assert.match(prompt, /WITHOUT calling the body tool\. Do not publish a delegation\./);
    assert.match(prompt, /오케이.*굿.*응.*고마워.*알겠어.*잠깐만.*오키/);
    assert.match(prompt, /Live workspace, lane, file, Git, Discord, YouTube, PC, or API state or actions/);
    assert.match(prompt, /Launching, steering, checking, or closing work lanes, tasks, or reports/);
    assert.match(prompt, /Complex technical analysis, architecture\/code judgment, or memory lookup/);
    assert.match(prompt, /본체한테 물어봐.*본체에 전달해.*디코에 올려/);
    assert.match(prompt, /concise, self-contained distilled request/);
    assert.match(prompt, /preserving exact entity names, IDs, numbers, and commands/);
    assert.equal(backing.includes("WITHOUT calling the body tool"), false);
    assert.equal(backing.includes("concise, self-contained distilled request"), false);
  });
});
