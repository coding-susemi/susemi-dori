#!/usr/bin/env node
// Korean A/B/Fish comparison runner and owner-selection gate (Todo 6).
//
// Synthesis runs through separate `node voice/tts/index.mjs` child processes - the same
// path the production roundtrip and Todo 5 verification use. Keeping model workers out
// of this long-lived process avoids WSL stdio flaps observed with in-process spawns.
// Each child's WAV is re-read and verified (header, frames, duration, non-silence).
//
// Playback runs in a dedicated child (voice/tts/compare-ko-playback.mjs) so a Discord
// import problem cannot take down the synthesis matrix; the parent watches the child's
// startup and reports the exact missing precondition instead of hanging.
//
// --finalize-default writes voice/models/tts-default-engine.json only when the owner
// supplied both a choice and a decision reference. Missing either is
// PENDING_OWNER_TTS_CHOICE (exit 1); this runner never guesses a default.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readGpuVram } from "../resources/vram.mjs";
import { readWavInfo } from "./cosyvoice3_adapter.mjs";
import {
  DEFAULT_TTS_VOICE_STYLE,
  TTS_VOICE_STYLES,
  assertTtsVoiceStyle,
  ttsDefaultEnginePath,
} from "./engine-config.mjs";
import { TtsError } from "./reference.mjs";

export const COMPARE_SCHEMA = "susemi.voice.ko-compare/v1";
export const COMPARE_ENGINES = Object.freeze(["fish", "cosyvoice3", "supertonic3"]);
export const FINALIZE_ENGINES = Object.freeze(["cosyvoice3", "supertonic3"]);
export const LONG_DURATION_REQUIREMENT_MS = 60_000;

export const SHORT_TEXT = "안녕하세요. 수아미입니다. 오늘도 모든 작업이 정상적으로 완료되었습니다.";
export const LONG_TEXT = [
  "오늘은 수아미의 한국어 음성 합성 엔진을 비교합니다.",
  "기존 피시 스피치 일 점 오 엔진은 목소리 복제는 잘하지만 긴 문장에서 발음이 뭉개지고 합성 속도가 느렸습니다.",
  "새로 추가한 코지보이스 삼은 소유자의 목소리를 이어받으면서 문장을 짧게 나누어 합성한 뒤 이어 붙이기 때문에 긴 답변이 중간에 깨지지 않습니다.",
  "슈퍼토닉 삼은 그래픽 카드를 쓰지 않고 중앙 처리 장치만으로 동작하며 다섯 가지 기본 목소리를 제공합니다.",
  "이번 비교에서는 같은 문장을 세 엔진으로 읽게 하고 합성 시간과 음성 길이, 메모리 사용량을 측정했습니다.",
  "숫자와 영문이 섞인 문장도 자연스럽게 읽는지 확인했고 사 점이 기가바이트나 영 점일팔 같은 표현이 정확한지도 살펴보았습니다.",
  "결과는 상황판에 정리해 두었으니 직접 들어 보시고 기본 엔진을 선택해 주세요.",
  "선택이 확정되면 설정이 저장되고 다음 실행부터 자동으로 사용됩니다.",
  "감사합니다.",
].join(" ");
export const MIXED_TEXT = "RTX 4090에서 VRAM 4.2GB를 해제했고 2026년 11월 26일 테스트 3건이 0.18 RTF로 통과했습니다.";

export const COMPARE_GUILD_ID = "1471365369813008481";
export const COMPARE_CHANNEL_ID = "1471365370723176550";
const VOICE_DIR = fileURLToPath(new URL("../", import.meta.url));
const INDEX_CLI = fileURLToPath(new URL("./index.mjs", import.meta.url));
const PLAYBACK_CLI = fileURLToPath(new URL("./compare-ko-playback.mjs", import.meta.url));
const DEFAULT_OUT_DIR = join(VOICE_DIR, "e2e", "out");
const VRAM_SAMPLE_INTERVAL_MS = 300;
const SAMPLE_FILES = Object.freeze(["short", "mixed", "long"]);
const STYLE_WORDS = Object.freeze({
  F1: "에프 원",
  F2: "에프 투",
  F3: "에프 쓰리",
  F4: "에프 포",
  F5: "에프 파이브",
});
const SENTENCE_WORDS = Object.freeze({
  short: "단문",
  long: "장문",
  mixed: "숫자와 영문 혼합문",
});
const INTRO_LABEL = "한국어 음성 엔진 비교를 시작합니다. 에이, 코지보이스 쓰리부터 들려드립니다.";
const GROUP_B_LABEL = "다음은 비, 슈퍼토닉 쓰리입니다. 단문은 다섯 가지 목소리로 들려드리고, 장문과 혼합문은 에프 원과 에프 투로 들려드립니다.";

const USAGE = `Usage: node voice/tts/compare-ko.mjs --out-dir voice/e2e/out [options]

  --out-dir <dir>              Output directory (default: voice/e2e/out)
  --skip-playback              Synthesize and measure only; do not open Discord
  --stage <engine>             Synthesize one engine into a staged artifact (fish|cosyvoice3|supertonic3)
  --complete-run <run-id>      Compute gates and finish one staged artifact
  --run-id <id>                Run id shared by staged invocations
  --playback-only <json>       Replay an existing ko-compare artifact without re-synthesizing
  --finalize-default           Write voice/models/tts-default-engine.json after an owner choice
  --engine <cosyvoice3|supertonic3>   Owner-selected default engine (finalize only)
  --voice-style F1..F5         Supertonic 3 preset voice for the default (finalize only)
  --owner-choice-ref <id>      Situation-board decision reference (finalize only)
  --help                       Show this message`;

export function evaluationTexts() {
  return [
    { id: "short", role: "greeting-status", label: "단문 인사·상태", text: SHORT_TEXT, chars: SHORT_TEXT.length },
    { id: "long", role: "long-multi-sentence", label: "장문 다문장", text: LONG_TEXT, chars: LONG_TEXT.length },
    { id: "mixed", role: "numbers-units-english", label: "숫자·단위·영문 혼합", text: MIXED_TEXT, chars: MIXED_TEXT.length },
  ];
}

function round(value, digits = 1) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Per-step stderr progress: a long synthesis must never look idle or stalled. */
function progress(message) {
  process.stderr.write(`${new Date().toISOString()} progress: ${message}\n`);
}

function kstIso(date) {
  return `${new Date(date.getTime() + 9 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/u, "")}+09:00`;
}

function timestampForFile(date) {
  return date.toISOString().replace(/[:.]/gu, "-");
}

function gitHead() {
  const result = spawnSync("git", ["-C", VOICE_DIR, "rev-parse", "--short", "HEAD"],
    { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  return result.status === 0 ? result.stdout.trim() : null;
}

async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
  return path;
}

function readExistingDefault(voiceDir) {
  const path = ttsDefaultEnginePath(voiceDir);
  if (!existsSync(path)) return { path, present: false };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return {
      path,
      present: true,
      engine: parsed?.engine ?? null,
      voiceStyle: parsed?.voiceStyle ?? null,
      ownerChoiceRef: parsed?.ownerChoiceRef ?? null,
      confirmedByOwnerAt: parsed?.confirmedByOwnerAt ?? null,
      comparedAt: parsed?.comparedAt ?? null,
    };
  } catch (error) { // no-excuse-ok: catch - an unreadable default is reported, never a silent fallback.
    return { path, present: true, invalid: true, error: error.message };
  }
}

/** Latest written comparison artifact, read back for the finalize gate's comparedAt. */
export async function findLatestComparison(outDir) {
  let names;
  try {
    names = await readdir(outDir);
  } catch {
    return null;
  }
  const candidates = [];
  for (const name of names) {
    if (!/^ko-compare-.*\.json$/u.test(name)) continue;
    const path = join(outDir, name);
    try {
      const info = await stat(path);
      candidates.push({ path, mtimeMs: info.mtimeMs });
    } catch { // no-excuse-ok: catch - a vanished file is simply not a candidate.
      continue;
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const candidate of candidates) {
    try {
      const doc = JSON.parse(readFileSync(candidate.path, "utf8"));
      if (typeof doc?.generatedAt === "string") {
        return {
          path: candidate.path,
          generatedAt: doc.generatedAt,
          engines: doc?.engines && typeof doc.engines === "object" ? Object.keys(doc.engines) : [],
        };
      }
    } catch { // no-excuse-ok: catch - a corrupt artifact cannot supply comparedAt; the next one can.
      continue;
    }
  }
  return null;
}

export function validateFinalizeRequest({ engine, voiceStyle = null, ownerChoiceRef }) {
  const reference = typeof ownerChoiceRef === "string" ? ownerChoiceRef.trim() : "";
  if (engine === null || engine === undefined || engine === "") {
    throw new TtsError("PENDING_OWNER_TTS_CHOICE",
      "--engine (cosyvoice3|supertonic3) is required; the owner has not chosen");
  }
  if (reference === "") {
    throw new TtsError("PENDING_OWNER_TTS_CHOICE",
      "--owner-choice-ref is required; no owner decision reference was supplied");
  }
  if (!FINALIZE_ENGINES.includes(engine)) {
    throw new TtsError("INVALID_ARGUMENT",
      `INVALID_ENGINE: ${String(engine)} (allowed: ${FINALIZE_ENGINES.join("|")})`);
  }
  if (engine !== "supertonic3" && voiceStyle !== null && voiceStyle !== undefined && voiceStyle !== "") {
    throw new TtsError("INVALID_ARGUMENT",
      `INVALID_VOICE_STYLE: ${engine} has no preset voice styles`);
  }
  const style = engine === "supertonic3"
    ? assertTtsVoiceStyle(voiceStyle ?? DEFAULT_TTS_VOICE_STYLE)
    : null;
  return { engine, voiceStyle: style, ownerChoiceRef: reference };
}

/**
 * Write the owner-confirmed default. Both the engine and the decision reference must be
 * present; the comparison timestamp comes from the newest ko-compare artifact.
 */
export async function finalizeDefault({
  voiceDir = VOICE_DIR,
  outDir = join(voiceDir, "e2e", "out"),
  engine = null,
  voiceStyle = null,
  ownerChoiceRef = null,
  now = new Date(),
  comparison = undefined,
} = {}) {
  const choice = validateFinalizeRequest({ engine, voiceStyle, ownerChoiceRef });
  const compared = comparison === undefined ? await findLatestComparison(resolve(outDir)) : comparison;
  if (compared && Array.isArray(compared.engines) && compared.engines.length > 0
    && !compared.engines.includes(choice.engine)) {
    throw new TtsError("INVALID_ARGUMENT",
      `COMPARE_ENGINE_MISSING: ${compared.path} has no ${choice.engine} measurements`);
  }
  const target = ttsDefaultEnginePath(voiceDir);
  const config = {
    engine: choice.engine,
    voiceStyle: choice.voiceStyle,
    confirmedByOwnerAt: now.toISOString(),
    ownerChoiceRef: choice.ownerChoiceRef,
    comparedAt: compared?.generatedAt ?? null,
  };
  await writeJsonAtomic(target, config);
  return { path: target, config, comparedRun: compared?.path ?? null };
}

export function parseCompareArgs(argv) {
  const options = {
    outDir: null,
    skipPlayback: false,
    playbackOnly: null,
    finalizeDefault: false,
    engine: null,
    voiceStyle: null,
    ownerChoiceRef: null,
    stage: null,
    runId: null,
    completeRun: null,
    help: false,
  };
  const value = (index, flag) => {
    const next = argv[index];
    if (!next || next.startsWith("--")) {
      throw new TtsError("INVALID_ARGUMENT", `${flag} requires a value`);
    }
    return next;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--out-dir": options.outDir = value(++index, arg); break;
      case "--skip-playback": case "--no-playback": options.skipPlayback = true; break;
      case "--playback-only": options.playbackOnly = value(++index, arg); break;
      case "--finalize-default": options.finalizeDefault = true; break;
      case "--stage": options.stage = value(++index, arg); break;
      case "--run-id": options.runId = value(++index, arg); break;
      case "--complete-run": options.completeRun = value(++index, arg); break;
      case "--engine": options.engine = value(++index, arg); break;
      case "--voice-style": options.voiceStyle = value(++index, arg); break;
      case "--owner-choice-ref": options.ownerChoiceRef = value(++index, arg); break;
      case "--help": case "-h": options.help = true; break;
      default: throw new TtsError("INVALID_ARGUMENT", `Unknown argument: ${arg}`);
    }
  }
  if (!options.finalizeDefault
    && (options.engine !== null || options.voiceStyle !== null || options.ownerChoiceRef !== null)) {
    throw new TtsError("INVALID_ARGUMENT",
      "--engine/--voice-style/--owner-choice-ref are only valid with --finalize-default");
  }
  if (options.playbackOnly !== null && (options.finalizeDefault || options.skipPlayback)) {
    throw new TtsError("INVALID_ARGUMENT",
      "--playback-only cannot be combined with --finalize-default or --skip-playback");
  }
  if (options.stage !== null && !COMPARE_ENGINES.includes(options.stage)) {
    throw new TtsError("INVALID_ARGUMENT",
      `INVALID_ENGINE: --stage=${options.stage} (allowed: ${COMPARE_ENGINES.join("|")})`);
  }
  if (options.stage !== null && (options.finalizeDefault || options.playbackOnly !== null)) {
    throw new TtsError("INVALID_ARGUMENT", "--stage cannot be combined with finalize or playback modes");
  }
  if (options.completeRun !== null
    && (options.stage !== null || options.finalizeDefault || options.playbackOnly !== null)) {
    throw new TtsError("INVALID_ARGUMENT", "--complete-run cannot be combined with stage/finalize/playback");
  }
  return options;
}

async function readVramSafe() {
  try {
    const reading = await readGpuVram();
    return { ok: true, usedMb: reading.usedMb, totalMb: reading.totalMb, name: reading.name };
  } catch (error) { // no-excuse-ok: catch - VRAM is measured data; a reading failure is recorded, not fatal.
    return { ok: false, error: error.message };
  }
}

/** Background nvidia-smi sampler: the peak is the max of this step's own samples. */
function createVramSampler({ intervalMs = VRAM_SAMPLE_INTERVAL_MS, read = readVramSafe } = {}) {
  let active = false;
  let timer = null;
  let loop = null;
  let readError = null;
  const samples = [];
  const tick = async () => {
    if (!active) return;
    const reading = await read();
    if (reading.ok) samples.push({ atMs: Date.now(), usedMb: reading.usedMb });
    else readError ??= reading.error;
    if (!active) return;
    await new Promise((done) => {
      timer = setTimeout(done, intervalMs);
      timer.unref?.();
    });
    if (active) loop = tick();
  };
  return {
    start() {
      if (active) return;
      active = true;
      loop = tick();
    },
    async stop() {
      active = false;
      if (timer) clearTimeout(timer);
      await loop?.catch(() => {});
      const values = samples.map((sample) => sample.usedMb);
      return {
        samples: samples.slice(),
        peakMb: values.length > 0 ? Math.max(...values) : null,
        firstMb: values.length > 0 ? values[0] : null,
        lastMb: values.length > 0 ? values[values.length - 1] : null,
        error: readError,
      };
    },
  };
}

function findPcmData(buffer) {
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > buffer.length) return null;
    if (id === "data") return { offset: body, length: size };
    offset = body + size + (size % 2);
  }
  return null;
}

/** Decode the PCM16 frames and prove the clip carries speech, not digital silence. */
async function readPcmStats(path) {
  const bytes = await readFile(path);
  const data = findPcmData(bytes);
  if (!data) throw new TtsError("TTS_OUTPUT_INVALID", `No data chunk in ${path}`);
  const frames = Math.floor(data.length / 2);
  if (frames === 0) throw new TtsError("TTS_OUTPUT_INVALID", `Empty data chunk in ${path}`);
  let peak = 0;
  let sumSquares = 0;
  let clipped = 0;
  for (let index = 0; index < frames; index += 1) {
    const sample = bytes.readInt16LE(data.offset + index * 2);
    const magnitude = sample < 0 ? -sample : sample;
    if (magnitude > peak) peak = magnitude;
    sumSquares += sample * sample;
    if (magnitude >= 32_000) clipped += 1;
  }
  const rms = Math.sqrt(sumSquares / frames);
  const rmsDb = 20 * Math.log10(Math.max(rms, 1) / 32_768);
  const peakDb = 20 * Math.log10(Math.max(peak, 1) / 32_768);
  return {
    frames,
    peak,
    rms: round(rms, 1),
    rmsDb: round(rmsDb, 2),
    peakDb: round(peakDb, 2),
    clippedRatio: round(clipped / frames, 6),
    nonSilent: peak >= 500 && rms >= 50,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function assertSample({ wavPath, info, stats, result }) {
  if (!(info.durationMs > 0)) {
    throw new TtsError("TTS_OUTPUT_TOO_SHORT", `${wavPath} is ${info.durationMs} ms`);
  }
  if (info.channels !== 1 || info.bitsPerSample !== 16) {
    throw new TtsError("TTS_OUTPUT_INVALID",
      `${wavPath} is ${info.channels}ch/${info.bitsPerSample}bit; expected mono PCM16`);
  }
  if (stats.frames !== info.frames) {
    throw new TtsError("TTS_OUTPUT_INVALID",
      `${wavPath} data chunk has ${stats.frames} frames; header analysis says ${info.frames}`);
  }
  if (typeof result?.durationMs === "number" && Math.abs(info.durationMs - result.durationMs) > 25) {
    throw new TtsError("TTS_OUTPUT_DURATION_MISMATCH",
      `${wavPath} header is ${info.durationMs} ms; engine reported ${result.durationMs} ms`);
  }
  if (!stats.nonSilent) {
    throw new TtsError("TTS_OUTPUT_SILENT",
      `${wavPath} is silent (peak=${stats.peak}, rms=${stats.rms}, rmsDb=${stats.rmsDb})`);
  }
}

/** Run one voice/tts/index.mjs invocation and capture its JSON contract. */
function runNodeCli(args, { timeoutMs = 900_000, logPath = null } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [INDEX_CLI, ...args], {
      cwd: VOICE_DIR,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.once("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ code: -1, stdout, stderr, timedOut, error });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (logPath) {
        try {
          appendFileSync(logPath, stderr);
        } catch { // no-excuse-ok: catch - the child log is evidence, not the contract.
          // A log write failure must not discard a successful synthesis.
        }
      }
      resolvePromise({ code: timedOut ? -2 : code, stdout, stderr, timedOut });
    });
  });
}

function parseCliJson(stdout, label) {
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new TtsError("TTS_CLI_OUTPUT_INVALID",
      `${label}: ${error.message}; stdout=${stdout.slice(-500)}`);
  }
}

async function measureColdLoad(engine, voiceStyle, runDir) {
  const tag = `${engine}${voiceStyle ? `-${voiceStyle}` : ""}`;
  const logPath = join(runDir, `cli-check-${tag}.stderr.log`);
  progress(`${tag}: cold-load check start`);
  const started = Date.now();
  const result = await runNodeCli([
    "--check-offline",
    "--engine", engine,
    ...(voiceStyle ? ["--voice-style", voiceStyle] : []),
  ], { timeoutMs: 240_000, logPath });
  const coldLoadMs = Date.now() - started;
  if (result.code !== 0) {
    throw new TtsError("ENGINE_CHECK_FAILED",
      `${tag}: exit ${result.code}${result.timedOut ? " (timeout)" : ""}: ${result.stderr.slice(-800)}`);
  }
  const doc = parseCliJson(result.stdout, `${tag} check-offline`);
  await writeFile(join(runDir, `cli-check-${tag}.json`), result.stdout, "utf8");
  progress(`${tag}: cold-load check done ms=${coldLoadMs}`);
  return { coldLoadMs, check: doc.checkOffline ?? doc };
}

async function synthBatch({ engine, voiceStyle, texts, batchDir, runDir, coldLoadMs, timeoutMs = 900_000 }) {
  const tag = `${engine}${voiceStyle ? `-${voiceStyle}` : ""}`;
  await mkdir(batchDir, { recursive: true });
  const args = [];
  for (const text of texts) args.push("--text", text.text);
  args.push("--engine", engine, "--out-dir", batchDir);
  if (voiceStyle) args.push("--voice-style", voiceStyle);
  const logPath = join(runDir, `cli-synth-${tag}.stderr.log`);
  progress(`${tag}: synth start texts=${texts.map((text) => text.id).join(",")}`);
  const sampler = createVramSampler();
  sampler.start();
  const started = Date.now();
  const result = await runNodeCli(args, { timeoutMs, logPath });
  const wallMs = Date.now() - started;
  const vram = await sampler.stop();
  if (result.code !== 0) {
    throw new TtsError("SYNTH_CLI_FAILED",
      `${tag}: exit ${result.code}${result.timedOut ? " (timeout)" : ""}: ${result.stderr.slice(-1000)}`);
  }
  const doc = parseCliJson(result.stdout, tag);
  if (doc.ok !== true || !Array.isArray(doc.results)) {
    throw new TtsError("TTS_CLI_OUTPUT_INVALID", `${tag}: missing ok/results`);
  }
  if (doc.results.length !== texts.length) {
    throw new TtsError("TTS_CLI_OUTPUT_INVALID",
      `${tag}: ${doc.results.length} results for ${texts.length} texts`);
  }
  await writeFile(join(runDir, `cli-synth-${tag}.json`), result.stdout, "utf8");
  progress(`${tag}: synth done wallMs=${wallMs} peakVramMb=${vram.peakMb}`);
  return { doc, wallMs, vram, coldLoadMs };
}

async function rowsFromBatch({ engine, voiceStyle, texts, batch, runDir }) {  const rows = [];
  for (const [index, text] of texts.entries()) {
    const result = batch.doc.results[index];
    const wavPath = resolve(result.wavPath);
    const info = await readWavInfo(wavPath);
    const stats = await readPcmStats(wavPath);
    assertSample({ wavPath, info, stats, result });
    const synthElapsedMs = typeof result.elapsedMs === "number" ? result.elapsedMs : null;
    rows.push({
      sentenceId: text.id,
      voiceStyle: voiceStyle ?? null,
      textChars: text.chars,
      wavPath,
      wavRelativePath: wavPath.slice(VOICE_DIR.length).replaceAll("\\", "/"),
      durationMs: info.durationMs,
      synthElapsedMs,
      synthWallMs: batch.wallMs,
      coldLoadMs: batch.coldLoadMs,
      rtf: synthElapsedMs === null ? null : round(synthElapsedMs / info.durationMs, 4),
      vramPeakMb: batch.vram.peakMb,
      vramAfterUnloadMb: null,
      workerElapsedMs: synthElapsedMs,
      chunks: typeof result.chunks === "number" ? result.chunks : null,
      characters: typeof result.characters === "number" ? result.characters : null,
      speakerSource: result.speakerSource ?? null,
      sampleRate: info.sampleRate,
      channels: info.channels,
      bitsPerSample: info.bitsPerSample,
      frames: info.frames,
      bytes: info.bytes,
      wav: {
        headerDurationMs: info.durationMs,
        headerDurationMatchesResultMs: typeof result.durationMs === "number"
          ? Math.abs(info.durationMs - result.durationMs) <= 25
          : null,
        dataBytes: info.dataBytes,
        peak: stats.peak,
        rms: stats.rms,
        rmsDb: stats.rmsDb,
        peakDb: stats.peakDb,
        clippedRatio: stats.clippedRatio,
        nonSilent: stats.nonSilent,
        sha256: stats.sha256,
      },
    });
  }
  return rows;
}

async function readVramAfterChildren(baselineMb) {
  const limitMb = baselineMb === null ? null : baselineMb + 1024;
  const started = Date.now();
  let reading = await readVramSafe();
  while (limitMb !== null && reading.ok && reading.usedMb >= limitMb && Date.now() - started < 15_000) {
    await new Promise((done) => setTimeout(done, 500));
    reading = await readVramSafe();
  }
  return reading;
}

async function measureEngine({ engine, texts, runDir }) {
  const byId = new Map(texts.map((text) => [text.id, text]));
  const baseline = await readVramSafe();
  const { coldLoadMs, check } = await measureColdLoad(engine, null, runDir);
  const batches = [];
  if (engine === "supertonic3") {
    const all = SAMPLE_FILES.map((id) => byId.get(id));
    for (const style of TTS_VOICE_STYLES) {
      const selected = style === "F1" || style === "F2"
        ? all
        : [byId.get("short")];
      const batch = await synthBatch({
        engine,
        voiceStyle: style,
        texts: selected,
        batchDir: join(runDir, engine, style),
        runDir,
        coldLoadMs,
      });
      batches.push({ voiceStyle: style, texts: selected, batch });
    }
  } else {
    const selected = SAMPLE_FILES.map((id) => byId.get(id));
    const batch = await synthBatch({
      engine,
      voiceStyle: null,
      texts: selected,
      batchDir: join(runDir, engine),
      runDir,
      coldLoadMs,
    });
    batches.push({ voiceStyle: null, texts: selected, batch });
  }

  const afterUnload = await readVramAfterChildren(baseline.ok ? baseline.usedMb : null);
  const afterUnloadMb = afterUnload.ok ? afterUnload.usedMb : null;
  const rows = [];
  for (const entry of batches) {
    const batchRows = await rowsFromBatch({
      engine,
      voiceStyle: entry.voiceStyle,
      texts: entry.texts,
      batch: entry.batch,
      runDir,
    });
    for (const row of batchRows) row.vramAfterUnloadMb = afterUnloadMb;
    rows.push(...batchRows);
  }
  const peaks = [baseline.ok ? baseline.usedMb : null,
    ...batches.map((entry) => entry.batch.vram.peakMb)]
    .filter((value) => typeof value === "number");
  const rtfValues = rows.map((row) => row.rtf).filter((value) => typeof value === "number");
  progress(`${engine}: engine complete rows=${rows.length} vramAfterUnloadMb=${afterUnloadMb}`);
  return {
    engine,
    usesGpu: engine !== "supertonic3",
    coldLoadMs,
    coldLoadSource: "wall clock around child node voice/tts/index.mjs --check-offline (worker spawn + model load)",
    synthElapsedSource: "worker-reported warm synthesis (model load excluded); synthWallMs is the whole child",
    check,
    vram: {
      baselineMb: baseline.ok ? baseline.usedMb : null,
      peakMb: peaks.length > 0 ? Math.max(...peaks) : null,
      afterUnloadMb,
      deltaMb: peaks.length > 0 && baseline.ok ? round(Math.max(...peaks) - baseline.usedMb) : null,
      device: baseline.ok ? baseline.name : null,
      totalMb: baseline.ok ? baseline.totalMb : null,
      unloadReadingError: afterUnload.ok ? null : afterUnload.error,
    },
    unload: {
      mode: "child-process-exit",
      detail: "each index.mjs child unloads and closes its worker before exit; VRAM is re-read afterwards",
    },
    statistics: {
      warmRtfMax: rtfValues.length > 0 ? Math.max(...rtfValues) : null,
      warmRtfMedian: rtfValues.length > 0
        ? round([...rtfValues].sort((a, b) => a - b)[Math.floor(rtfValues.length / 2)])
        : null,
      synthElapsedTotalMs: rows.reduce((total, row) => total + (row.synthElapsedMs ?? 0), 0),
      synthWallTotalMs: batches.reduce((total, entry) => total + entry.batch.wallMs, 0),
      durationTotalMs: rows.reduce((total, row) => total + row.durationMs, 0),
    },
    batches: batches.map((entry) => ({
      voiceStyle: entry.voiceStyle,
      texts: entry.texts.map((text) => text.id),
      wallMs: entry.batch.wallMs,
      vramPeakMb: entry.batch.vram.peakMb,
    })),
    samples: rows,
  };
}

function buildLongDurationGate(artifact) {
  const rows = [];
  for (const [engine, data] of Object.entries(artifact.engines)) {
    for (const row of data.samples.filter((sample) => sample.sentenceId === "long")) {
      rows.push({
        engine,
        voiceStyle: row.voiceStyle,
        durationMs: row.durationMs,
        pass: row.durationMs >= LONG_DURATION_REQUIREMENT_MS,
      });
    }
  }
  return {
    requiredMs: LONG_DURATION_REQUIREMENT_MS,
    rows,
    pass: rows.length > 0 && rows.every((row) => row.pass),
  };
}

function buildSpeedGate(artifact) {
  const fishRows = artifact.engines.fish?.samples ?? [];
  const primaryRows = (engine) => {
    const rows = artifact.engines[engine]?.samples ?? [];
    return engine === "supertonic3" ? rows.filter((row) => row.voiceStyle === "F1") : rows;
  };
  const candidates = {};
  for (const engine of ["cosyvoice3", "supertonic3"]) {
    const rows = primaryRows(engine);
    const comparisons = artifact.texts.map((text) => {
      const row = rows.find((sample) => sample.sentenceId === text.id) ?? null;
      const fish = fishRows.find((sample) => sample.sentenceId === text.id) ?? null;
      const faster = typeof row?.synthElapsedMs === "number" && typeof fish?.synthElapsedMs === "number"
        ? row.synthElapsedMs < fish.synthElapsedMs
        : null;
      return {
        sentenceId: text.id,
        engineSynthElapsedMs: row?.synthElapsedMs ?? null,
        fishSynthElapsedMs: fish?.synthElapsedMs ?? null,
        deltaMs: typeof row?.synthElapsedMs === "number" && typeof fish?.synthElapsedMs === "number"
          ? row.synthElapsedMs - fish.synthElapsedMs
          : null,
        fasterThanFish: faster,
      };
    });
    const rtfValues = rows.map((row) => row.rtf).filter((value) => typeof value === "number");
    const warmRtfMax = rtfValues.length > 0 ? Math.max(...rtfValues) : null;
    candidates[engine] = {
      primaryStyle: engine === "supertonic3" ? "F1" : null,
      warmRtfMax,
      warmRtfPass: typeof warmRtfMax === "number" ? warmRtfMax < 1 : null,
      allFasterThanFish: comparisons.length > 0 && comparisons.every((entry) => entry.fasterThanFish === true),
      comparisons,
    };
  }
  return {
    baselineEngine: "fish",
    rtfDefinition: "synthElapsedMs (worker warm time) / durationMs; cold load excluded",
    candidates,
    anyCandidatePasses: Object.values(candidates)
      .some((candidate) => candidate.warmRtfPass === true && candidate.allFasterThanFish === true),
  };
}

function labelForSample(engine, sentenceId, voiceStyle) {
  const sentence = SENTENCE_WORDS[sentenceId];
  if (engine === "cosyvoice3") return `에이, 코지보이스 쓰리. ${sentence}.`;
  return `비, 슈퍼토닉 쓰리, ${STYLE_WORDS[voiceStyle]}. ${sentence}.`;
}

/** 12 sample clips: 3 x A, then B's 5 short styles, 2 long styles, 2 mixed styles. */
export function buildPlaybackPlan(artifact) {
  const findRow = (engine, sentenceId, voiceStyle) => {
    const rows = artifact?.engines?.[engine]?.samples;
    if (!Array.isArray(rows)) throw new TtsError("INVALID_ARGUMENT", `Missing engine samples: ${engine}`);
    const row = rows.find((sample) => sample.sentenceId === sentenceId
      && (sample.voiceStyle ?? null) === (voiceStyle ?? null));
    if (!row) {
      throw new TtsError("INVALID_ARGUMENT",
        `Missing sample ${engine}/${sentenceId}/${voiceStyle ?? "clone-or-baseline"}`);
    }
    return row;
  };
  const items = [{ kind: "label", text: INTRO_LABEL }];
  const pushSample = (engine, sentenceId, voiceStyle) => {
    const row = findRow(engine, sentenceId, voiceStyle);
    const labelText = labelForSample(engine, sentenceId, voiceStyle);
    items.push({ kind: "label", text: labelText });
    items.push({
      kind: "sample",
      engine,
      voiceStyle: voiceStyle ?? null,
      sentenceId,
      labelText,
      wavPath: row.wavPath,
      durationMs: row.durationMs,
    });
  };
  for (const sentenceId of ["short", "long", "mixed"]) pushSample("cosyvoice3", sentenceId, null);
  items.push({ kind: "label", text: GROUP_B_LABEL });
  for (const style of TTS_VOICE_STYLES) pushSample("supertonic3", "short", style);
  for (const style of ["F1", "F2"]) pushSample("supertonic3", "long", style);
  for (const style of ["F1", "F2"]) pushSample("supertonic3", "mixed", style);
  return items;
}

/**
 * Playback runs in its own process: one Discord login/join, sequential clips, one close.
 * The parent watches for the first real session line; if the Discord import hangs, the
 * child is killed and the exact precondition is reported instead of blocking the run.
 */
function runPlaybackChild(artifactPath, { timeoutMs = 900_000, startupTimeoutMs = 150_000 } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [PLAYBACK_CLI, "--artifact", artifactPath], {
      cwd: VOICE_DIR,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let started = false;
    let killedReason = null;
    const overall = setTimeout(() => {
      killedReason ??= "PLAYBACK_CHILD_TIMEOUT";
      child.kill();
    }, timeoutMs);
    overall.unref?.();
    const startup = setTimeout(() => {
      if (started) return;
      killedReason = "PLAYBACK_STARTUP_TIMEOUT";
      child.kill();
    }, startupTimeoutMs);
    startup.unref?.();
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => {
      stderr += data;
      if (!started && /discord: logged-in|voice: joined|playback: start/u.test(stderr)) {
        started = true;
        clearTimeout(startup);
      }
    });
    const finish = (code, error = null) => {
      clearTimeout(overall);
      clearTimeout(startup);
      let receipt = null;
      try {
        receipt = stdout.trim() === "" ? null : JSON.parse(stdout);
      } catch { // no-excuse-ok: catch - a killed child has no receipt; the reason below is the evidence.
        receipt = null;
      }
      resolvePromise({
        code: killedReason ? -2 : (error ? -1 : code),
        receipt,
        stderrTail: stderr.slice(-4000),
        killedReason,
        error: error ? error.message : null,
      });
    };
    child.once("error", (error) => finish(-1, error));
    child.once("close", (code) => finish(code));
  });
}

function createArtifact({ generatedAt, outDir, runId, runDir }) {
  return {
    schema: COMPARE_SCHEMA,
    task: "susemi-voice-tts-ko-v2-20261126/todo-6",
    generatedAt: generatedAt.toISOString(),
    generatedAtKst: kstIso(generatedAt),
    host: process.env.COMPUTERNAME ?? null,
    worktree: VOICE_DIR,
    gitHead: gitHead(),
    outDir,
    runId,
    runDir,
    texts: evaluationTexts(),
    longDurationRequirementMs: LONG_DURATION_REQUIREMENT_MS,
    defaultEngineFile: readExistingDefault(VOICE_DIR),
    engines: {},
    longDurationGate: null,
    speedGate: null,
    pendingOwnerChoice: true,
    playback: { status: "NOT_ATTEMPTED", usedLiveGateway: false, clips: [] },
    status: "SYNTHESIZING",
    failure: null,
  };
}

function summaryOf(artifact, artifactPath) {
  return {
    ok: artifact.status === "PENDING_OWNER_TTS_CHOICE",
    status: artifact.status,
    artifact: artifactPath,
    pendingOwnerChoice: artifact.status === "PENDING_OWNER_TTS_CHOICE",
    playback: {
      status: artifact.playback?.status ?? "NOT_ATTEMPTED",
      usedLiveGateway: artifact.playback?.usedLiveGateway ?? false,
      clipCount: artifact.playback?.clipCount ?? 0,
      missingPrecondition: artifact.playback?.missingPrecondition ?? null,
    },
    engines: Object.fromEntries(Object.entries(artifact.engines).map(([engine, data]) => [engine, {
      coldLoadMs: data.coldLoadMs,
      warmRtfMax: data.statistics?.warmRtfMax ?? null,
      synthElapsedTotalMs: data.statistics?.synthElapsedTotalMs ?? null,
      durationTotalMs: data.statistics?.durationTotalMs ?? null,
      vramPeakMb: data.vram?.peakMb ?? null,
      vramAfterUnloadMb: data.vram?.afterUnloadMb ?? null,
      sampleCount: data.samples?.length ?? 0,
    }])),
    longDurationGate: artifact.longDurationGate,
    speedGate: artifact.speedGate,
    failure: artifact.failure,
    next: "Owner listens via the situation board, then: node voice/tts/compare-ko.mjs --finalize-default --engine <cosyvoice3|supertonic3> [--voice-style F1..F5] --owner-choice-ref <id>",
  };
}

async function runStaged(options, { now }) {
  const outDir = resolve(options.outDir ?? DEFAULT_OUT_DIR);
  const runId = options.runId ?? `ko-compare-${timestampForFile(now())}`;
  const runDir = join(outDir, runId);
  const artifactPath = join(outDir, `${runId}.json`);
  await mkdir(runDir, { recursive: true });
  const artifact = existsSync(artifactPath)
    ? JSON.parse(readFileSync(artifactPath, "utf8"))
    : createArtifact({ generatedAt: now(), outDir, runId, runDir });
  artifact.longDurationGate = null;
  artifact.speedGate = null;
  artifact.status = "STAGED";
  try {
    artifact.engines[options.stage] = await measureEngine({
      engine: options.stage,
      texts: artifact.texts,
      runDir,
    });
    if (COMPARE_ENGINES.every((engine) => artifact.engines[engine])) {
      artifact.longDurationGate = buildLongDurationGate(artifact);
      artifact.speedGate = buildSpeedGate(artifact);
    }
    await writeJsonAtomic(artifactPath, artifact);
    process.stdout.write(`${JSON.stringify(summaryOf(artifact, artifactPath), null, 2)}\n`);
    return 0;
  } catch (error) { // no-excuse-ok: catch - the staged artifact keeps the exact failure.
    artifact.status = "FAILED";
    artifact.failure = {
      stage: error?.stage ?? `engine:${options.stage}`,
      code: error?.code ?? "COMPARE_FAILED",
      message: error?.message ?? String(error),
    };
    await writeJsonAtomic(artifactPath, artifact).catch(() => {});
    process.stderr.write(`${artifact.failure.code}: ${artifact.failure.message}\n`);
    return 1;
  }
}

async function runCompletedRun(options, { now }) {
  const outDir = resolve(options.outDir ?? DEFAULT_OUT_DIR);
  const runId = options.completeRun;
  const artifactPath = join(outDir, `${runId}.json`);
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));
  const missing = COMPARE_ENGINES.filter((engine) => !artifact.engines?.[engine]);
  if (missing.length > 0) {
    throw new TtsError("INCOMPLETE_RUN", `${runId} is missing engines: ${missing.join(", ")}`);
  }
  artifact.longDurationGate = buildLongDurationGate(artifact);
  artifact.speedGate = buildSpeedGate(artifact);
  artifact.completedAt = now().toISOString();
  if (!artifact.longDurationGate.pass) {
    artifact.status = "FAILED_LONG_DURATION";
    artifact.failure = {
      stage: "long-duration-gate",
      code: "LONG_DURATION_TOO_SHORT",
      message: `long sentence audio must be >= ${LONG_DURATION_REQUIREMENT_MS} ms for every engine/style`,
    };
    await writeJsonAtomic(artifactPath, artifact);
    process.stderr.write(`LONG_DURATION_TOO_SHORT: ${artifact.failure.message}\n`);
    return 1;
  }
  artifact.status = "PENDING_OWNER_TTS_CHOICE";
  artifact.pendingOwnerChoice = true;
  await writeJsonAtomic(artifactPath, artifact);
  process.stdout.write(`${JSON.stringify(summaryOf(artifact, artifactPath), null, 2)}\n`);
  return 0;
}

async function runComparison(options, { now }) {
  const generatedAt = now();
  const stamp = timestampForFile(generatedAt);
  const outDir = resolve(options.outDir ?? DEFAULT_OUT_DIR);
  const runId = `ko-compare-${stamp}`;
  const runDir = join(outDir, runId);
  const artifactPath = join(outDir, `${runId}.json`);
  await mkdir(runDir, { recursive: true });
  const artifact = createArtifact({ generatedAt, outDir, runId, runDir });

  let stage = "init";
  try {
    for (const engine of COMPARE_ENGINES) {
      stage = `engine:${engine}`;
      artifact.engines[engine] = await measureEngine({ engine, texts: artifact.texts, runDir });
    }
    artifact.longDurationGate = buildLongDurationGate(artifact);
    artifact.speedGate = buildSpeedGate(artifact);

    if (!artifact.longDurationGate.pass) {
      artifact.status = "FAILED_LONG_DURATION";
      artifact.failure = {
        stage: "long-duration-gate",
        code: "LONG_DURATION_TOO_SHORT",
        message: `long sentence audio must be >= ${LONG_DURATION_REQUIREMENT_MS} ms for every engine/style`,
      };
      await writeJsonAtomic(artifactPath, artifact);
      process.stderr.write(`LONG_DURATION_TOO_SHORT: ${artifact.failure.message}\n`);
      return 1;
    }

    artifact.status = "PENDING_OWNER_TTS_CHOICE";
    await writeJsonAtomic(artifactPath, artifact);

    if (options.skipPlayback) {
      artifact.playback = { status: "SKIPPED_BY_FLAG", usedLiveGateway: false, clips: [] };
    } else {
      stage = "playback";
      const playback = await runPlaybackChild(artifactPath);
      if (playback.receipt) {
        artifact.playback = playback.receipt;
      } else {
        artifact.playback = {
          status: playback.killedReason ? "UNAVAILABLE" : "FAILED",
          usedLiveGateway: false,
          missingPrecondition: {
            code: playback.killedReason ?? "PLAYBACK_CHILD_FAILED",
            reason: playback.error
              ?? "The playback child did not reach a live Discord session; the matrix is intact.",
          },
          stderrTail: playback.stderrTail,
          clips: [],
        };
      }
    }
    if (artifact.playback.status === "FAILED") artifact.status = "PLAYBACK_FAILED";
    await writeJsonAtomic(artifactPath, artifact);

    const summary = {
      ok: artifact.status === "PENDING_OWNER_TTS_CHOICE",
      status: artifact.status,
      artifact: artifactPath,
      pendingOwnerChoice: artifact.status === "PENDING_OWNER_TTS_CHOICE",
      playback: {
        status: artifact.playback.status,
        usedLiveGateway: artifact.playback.usedLiveGateway ?? false,
        clipCount: artifact.playback.clipCount ?? 0,
        missingPrecondition: artifact.playback.missingPrecondition ?? null,
      },
      engines: Object.fromEntries(Object.entries(artifact.engines).map(([engine, data]) => [engine, {
        coldLoadMs: data.coldLoadMs,
        warmRtfMax: data.statistics.warmRtfMax,
        synthElapsedTotalMs: data.statistics.synthElapsedTotalMs,
        durationTotalMs: data.statistics.durationTotalMs,
        vramPeakMb: data.vram.peakMb,
        vramAfterUnloadMb: data.vram.afterUnloadMb,
        sampleCount: data.samples.length,
      }])),
      longDurationGate: artifact.longDurationGate,
      speedGate: artifact.speedGate,
      next: "Owner listens via the situation board, then: node voice/tts/compare-ko.mjs --finalize-default --engine <cosyvoice3|supertonic3> [--voice-style F1..F5] --owner-choice-ref <id>",
    };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return artifact.playback.status === "FAILED" ? 1 : 0;
  } catch (error) { // no-excuse-ok: catch - a partial artifact with the exact failure is the evidence.
    artifact.status = "FAILED";
    artifact.failure = {
      stage: error?.stage ?? stage,
      code: error?.code ?? "COMPARE_FAILED",
      message: error?.message ?? String(error),
    };
    await writeJsonAtomic(artifactPath, artifact).catch(() => {});
    process.stderr.write(`${artifact.failure.code}: ${artifact.failure.message} (stage=${artifact.failure.stage})\n`);
    return 1;
  }
}

async function runPlaybackOnly(options) {
  const artifactPath = resolve(options.playbackOnly);
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));
  const outDir = resolve(artifact.outDir ?? dirname(artifactPath));
  const playback = await runPlaybackChild(artifactPath);
  if (playback.receipt) {
    artifact.playback = playback.receipt;
  } else {
    artifact.playback = {
      status: playback.killedReason ? "UNAVAILABLE" : "FAILED",
      usedLiveGateway: false,
      missingPrecondition: {
        code: playback.killedReason ?? "PLAYBACK_CHILD_FAILED",
        reason: playback.error ?? "The playback child did not reach a live Discord session.",
      },
      stderrTail: playback.stderrTail,
      clips: [],
    };
  }
  artifact.status = artifact.playback.status === "FAILED" ? "PLAYBACK_FAILED" : "PENDING_OWNER_TTS_CHOICE";
  await writeJsonAtomic(artifactPath, artifact);
  process.stdout.write(`${JSON.stringify({
    ok: artifact.status === "PENDING_OWNER_TTS_CHOICE",
    artifact: artifactPath,
    outDir,
    status: artifact.status,
    playback: {
      status: artifact.playback.status,
      usedLiveGateway: artifact.playback.usedLiveGateway ?? false,
      clipCount: artifact.playback.clipCount ?? 0,
      missingPrecondition: artifact.playback.missingPrecondition ?? null,
    },
  }, null, 2)}\n`);
  return artifact.status === "PLAYBACK_FAILED" ? 1 : 0;
}

export async function main(argv, { now = () => new Date() } = {}) {
  let options;
  try {
    options = parseCompareArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.code ?? "INVALID_ARGUMENT"}: ${error.message}\n${USAGE}\n`);
    return 1;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (options.stage !== null) {
    return runStaged(options, { now });
  }
  if (options.completeRun !== null) {
    try {
      return await runCompletedRun(options, { now });
    } catch (error) {
      process.stderr.write(`${error.code ?? "COMPLETE_RUN_FAILED"}: ${error.message}\n`);
      return 1;
    }
  }
  if (options.playbackOnly !== null) {
    try {
      return await runPlaybackOnly(options);
    } catch (error) {
      process.stderr.write(`${error.code ?? "PLAYBACK_ONLY_FAILED"}: ${error.message}\n`);
      return 1;
    }
  }
  if (options.finalizeDefault) {
    try {
      const result = await finalizeDefault({
        voiceDir: VOICE_DIR,
        outDir: resolve(options.outDir ?? DEFAULT_OUT_DIR),
        engine: options.engine,
        voiceStyle: options.voiceStyle,
        ownerChoiceRef: options.ownerChoiceRef,
        now: now(),
      });
      process.stdout.write(`${JSON.stringify({ ok: true, finalized: true, ...result }, null, 2)}\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`${error.code ?? "FINALIZE_FAILED"}: ${error.message}\n`);
      return 1;
    }
  }
  return runComparison(options, { now });
}

const entry = process.argv[1] ? resolve(process.argv[1]) : null;
if (entry === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    process.stderr.write(`COMPARE_FAILED: ${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
