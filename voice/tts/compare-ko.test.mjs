import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTtsConfig, ttsDefaultEnginePath } from "./engine-config.mjs";
import {
  LONG_TEXT,
  MIXED_TEXT,
  SHORT_TEXT,
  buildPlaybackPlan,
  evaluationTexts,
  finalizeDefault,
  main,
  parseCompareArgs,
  validateFinalizeRequest,
} from "./compare-ko.mjs";
import { TtsError } from "./reference.mjs";

const isTts = (code, pattern) => (error) => error instanceof TtsError
  && error.code === code && (pattern === undefined || pattern.test(error.message));

test("evaluation texts match the brief: ~40 char short, 450-600 char long, fixed mixed sentence", () => {
  const texts = evaluationTexts();
  assert.deepEqual(texts.map((text) => text.id), ["short", "long", "mixed"]);
  assert.equal(SHORT_TEXT.length, 40);
  assert.ok(SHORT_TEXT.length >= 30 && SHORT_TEXT.length <= 60);
  assert.ok(LONG_TEXT.length >= 450 && LONG_TEXT.length <= 600, `long is ${LONG_TEXT.length} chars`);
  assert.equal(MIXED_TEXT,
    "RTX 4090에서 VRAM 4.2GB를 해제했고 2026년 11월 26일 테스트 3건이 0.18 RTF로 통과했습니다.");
  assert.equal(texts[2].text, MIXED_TEXT);
});

test("parseCompareArgs defaults to synthesis + playback and rejects finalize-only flags elsewhere", () => {
  const parsed = parseCompareArgs(["--out-dir", "voice/e2e/out"]);
  assert.equal(parsed.skipPlayback, false);
  assert.equal(parsed.finalizeDefault, false);
  assert.equal(parsed.outDir, "voice/e2e/out");
  assert.equal(parseCompareArgs(["--skip-playback"]).skipPlayback, true);
  assert.equal(parseCompareArgs(["--playback-only", "x.json"]).playbackOnly, "x.json");
  assert.throws(() => parseCompareArgs(["--playback-only", "x.json", "--skip-playback"]),
    isTts("INVALID_ARGUMENT", /cannot be combined/u));
  assert.equal(parseCompareArgs(["--finalize-default", "--engine", "cosyvoice3",
    "--owner-choice-ref", "brief-1"]).finalizeDefault, true);
  assert.throws(() => parseCompareArgs(["--engine", "cosyvoice3"]),
    isTts("INVALID_ARGUMENT", /only valid with --finalize-default/u));
  assert.throws(() => parseCompareArgs(["--bogus"]), isTts("INVALID_ARGUMENT", /Unknown argument/u));
});

test("finalize is gated: a missing engine or owner reference is PENDING_OWNER_TTS_CHOICE", () => {
  assert.throws(() => validateFinalizeRequest({ engine: null, ownerChoiceRef: "brief-1" }),
    isTts("PENDING_OWNER_TTS_CHOICE", /--engine/u));
  assert.throws(() => validateFinalizeRequest({ engine: "cosyvoice3", ownerChoiceRef: null }),
    isTts("PENDING_OWNER_TTS_CHOICE", /--owner-choice-ref/u));
  assert.throws(() => validateFinalizeRequest({ engine: "cosyvoice3", ownerChoiceRef: "   " }),
    isTts("PENDING_OWNER_TTS_CHOICE"));
});

test("finalize rejects malformed engines, styles, and engines outside the A/B choice", () => {
  assert.throws(() => validateFinalizeRequest({ engine: "bogus", ownerChoiceRef: "brief-1" }),
    isTts("INVALID_ARGUMENT", /INVALID_ENGINE/u));
  assert.throws(() => validateFinalizeRequest({ engine: "fish", ownerChoiceRef: "brief-1" }),
    isTts("INVALID_ARGUMENT", /INVALID_ENGINE/u));
  assert.throws(() => validateFinalizeRequest({ engine: "cosyvoice3", voiceStyle: "F2", ownerChoiceRef: "brief-1" }),
    isTts("INVALID_ARGUMENT", /INVALID_VOICE_STYLE/u));
  assert.throws(() => validateFinalizeRequest({ engine: "supertonic3", voiceStyle: "Z9", ownerChoiceRef: "brief-1" }),
    isTts("INVALID_ARGUMENT", /INVALID_VOICE_STYLE/u));
  assert.deepEqual(validateFinalizeRequest({ engine: "supertonic3", ownerChoiceRef: "brief-1" }),
    { engine: "supertonic3", voiceStyle: "F1", ownerChoiceRef: "brief-1" });
});

test("main --finalize-default without engine or reference exits 1 with PENDING_OWNER_TTS_CHOICE", async () => {
  const original = process.stderr.write;
  let stderr = "";
  process.stderr.write = (chunk) => {
    stderr += String(chunk);
    return true;
  };
  try {
    assert.equal(await main(["--finalize-default"]), 1);
  } finally {
    process.stderr.write = original;
  }
  assert.match(stderr, /^PENDING_OWNER_TTS_CHOICE: /u);
});

async function finalizeSandbox(t, comparison) {
  const voiceDir = await mkdtemp(join(tmpdir(), "voice-compare-ko-"));
  t.after(() => rm(voiceDir, { recursive: true, force: true }));
  const outDir = join(voiceDir, "out");
  await mkdir(outDir, { recursive: true });
  if (comparison) {
    await writeFile(join(outDir, "ko-compare-2026-11-26T06-00-00-000Z.json"),
      JSON.stringify(comparison), "utf8");
  }
  return { voiceDir, outDir };
}

const COMPARISON = {
  generatedAt: "2026-11-26T06:00:00.000Z",
  engines: { fish: {}, cosyvoice3: {}, supertonic3: {} },
};

test("finalize writes the five owner-decision fields and the stored default is selected arg-lessly", async (t) => {
  const { voiceDir, outDir } = await finalizeSandbox(t, COMPARISON);
  const result = await finalizeDefault({
    voiceDir,
    outDir,
    engine: "supertonic3",
    voiceStyle: "F3",
    ownerChoiceRef: "brief-99",
    now: new Date("2026-11-26T08:00:00.000Z"),
  });
  const doc = JSON.parse(await readFile(ttsDefaultEnginePath(voiceDir), "utf8"));
  assert.deepEqual(doc, {
    engine: "supertonic3",
    voiceStyle: "F3",
    confirmedByOwnerAt: "2026-11-26T08:00:00.000Z",
    ownerChoiceRef: "brief-99",
    comparedAt: "2026-11-26T06:00:00.000Z",
  });
  assert.deepEqual(result.config, doc);
  assert.equal(result.comparedRun, join(outDir, "ko-compare-2026-11-26T06-00-00-000Z.json"));

  const resolved = resolveTtsConfig({ voiceDir, env: {} });
  assert.equal(resolved.engine, "supertonic3");
  assert.equal(resolved.voiceStyle, "F3");
  assert.equal(resolved.isDefaultConfirmed, true);
  assert.equal(resolved.source, "default-config");
  assert.equal(resolved.ownerChoiceRef, "brief-99");
});

test("finalize for cosyvoice3 stores no preset style and still resolves the stored default", async (t) => {
  const { voiceDir, outDir } = await finalizeSandbox(t, COMPARISON);
  await finalizeDefault({
    voiceDir,
    outDir,
    engine: "cosyvoice3",
    ownerChoiceRef: "brief-100",
    now: new Date("2026-11-26T08:05:00.000Z"),
  });
  const doc = JSON.parse(await readFile(ttsDefaultEnginePath(voiceDir), "utf8"));
  assert.equal(doc.voiceStyle, null);
  const resolved = resolveTtsConfig({ voiceDir, env: {} });
  assert.equal(resolved.engine, "cosyvoice3");
  assert.equal(resolved.voiceStyle, "F1");
  assert.equal(resolved.isDefaultConfirmed, true);
});

test("finalize refuses an engine that the latest comparison never measured", async (t) => {
  const onlyFish = { generatedAt: "2026-11-26T06:00:00.000Z", engines: { fish: {} } };
  const { voiceDir, outDir } = await finalizeSandbox(t, onlyFish);
  await assert.rejects(
    finalizeDefault({ voiceDir, outDir, engine: "supertonic3", ownerChoiceRef: "brief-101" }),
    isTts("INVALID_ARGUMENT", /COMPARE_ENGINE_MISSING/u));
  assert.equal(resolveTtsConfig({ voiceDir, env: {} }).isDefaultConfirmed, false);
});

function fakeArtifact() {
  const row = (sentenceId, voiceStyle = null) => ({
    sentenceId,
    voiceStyle,
    wavPath: `C:/tmp/${sentenceId}-${voiceStyle ?? "clone"}.wav`,
    durationMs: 1000,
  });
  return {
    engines: {
      fish: { samples: [row("short"), row("long"), row("mixed")] },
      cosyvoice3: { samples: [row("short"), row("long"), row("mixed")] },
      supertonic3: {
        samples: [
          ...["F1", "F2", "F3", "F4", "F5"].map((style) => row("short", style)),
          row("long", "F1"),
          row("long", "F2"),
          row("mixed", "F1"),
          row("mixed", "F2"),
        ],
      },
    },
  };
}

test("playback plan is A's three sentences then B's F1..F5 short and F1/F2 long+mixed", () => {
  const plan = buildPlaybackPlan(fakeArtifact());
  const samples = plan.filter((item) => item.kind === "sample");
  assert.deepEqual(samples.map((item) => `${item.engine}:${item.sentenceId}:${item.voiceStyle ?? "-"}`), [
    "cosyvoice3:short:-",
    "cosyvoice3:long:-",
    "cosyvoice3:mixed:-",
    "supertonic3:short:F1",
    "supertonic3:short:F2",
    "supertonic3:short:F3",
    "supertonic3:short:F4",
    "supertonic3:short:F5",
    "supertonic3:long:F1",
    "supertonic3:long:F2",
    "supertonic3:mixed:F1",
    "supertonic3:mixed:F2",
  ]);
  assert.equal(samples.length, 12);
  assert.equal(plan.filter((item) => item.kind === "label").length, 14);
  for (const [index, item] of plan.entries()) {
    if (item.kind !== "sample") continue;
    assert.equal(plan[index - 1].kind, "label", `sample ${item.engine}/${item.sentenceId} needs a label`);
    assert.equal(plan[index - 1].text, item.labelText);
  }
});
