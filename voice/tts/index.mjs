#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCosyVoice3Adapter } from "./cosyvoice3_adapter.mjs";
import {
  DEFAULT_TTS_VOICE_STYLE,
  TTS_ENGINES,
  TTS_VOICE_STYLES,
  assertTtsEngine,
  assertTtsVoiceStyle,
  engineUsesGpu,
  resolveTtsConfig,
} from "./engine-config.mjs";
import { FISH_PYTHON, FishWorker, WSL_DISTRO, toWslPath } from "./fish_client.mjs";
import {
  TtsError,
  approvedReferencePath,
  assertApprovedReferencePath,
  requireOwnerReference,
} from "./reference.mjs";
import { createSupertonic3Adapter } from "./supertonic3_adapter.mjs";
import { createXttsAdapter } from "./xtts_adapter.mjs";

export { TtsError } from "./reference.mjs";
export { TTS_ENGINES, TTS_VOICE_STYLES } from "./engine-config.mjs";

const VOICE_DIR = fileURLToPath(new URL("../", import.meta.url));
const DEFAULT_OUT_DIR = join(VOICE_DIR, "e2e", "out");
const MIN_REPLY_MS = 1000;
const CLI_ENGINES = Object.freeze([...TTS_ENGINES, "both"]);

const USAGE = `Usage: node voice/tts/index.mjs --text "..." --out-dir voice/e2e/out [options]

  --text <sentence>      Text to synthesize; repeat for several clips (required)
  --out-dir <dir>        Output directory (default: voice/e2e/out)
  --reference <wav>      Must be <voice>/models/fish-speech/reference-owner.wav; any other WAV is rejected
  --engine <name>        cosyvoice3 | supertonic3 | fish | xtts | both (default: unconfirmed cosyvoice3,
                         VOICE_TTS_ENGINE, then voice/models/tts-default-engine.json)
  --voice-style F1..F5   Supertonic 3 preset voice (default: F1)
  --check-offline        Load the selected engine offline and exit
  --help                 Show this message`;

export function createTtsClient({
  voiceDir = VOICE_DIR,
  modelDir = join(voiceDir, "models", "fish-speech", "1.5"),
  fishModelDir = modelDir,
  cosyvoice3ModelDir = null,
  supertonicModelDir = null,
  referenceWav = approvedReferencePath(voiceDir),
  outDir = join(voiceDir, "e2e", "out"),
  pythonPath = FISH_PYTHON,
  distro = WSL_DISTRO,
  device = "cuda",
  spawnFn = spawn,
  xttsLaunch = spawn,
  timeoutMs = 300_000,
  engine = null,
  voiceStyle = null,
  env = process.env,
} = {}) {
  const config = resolveTtsConfig({ voiceDir, engine, voiceStyle, env });
  const activeEngine = config.engine;
  const fish = new FishWorker({
    pythonPath, distro, modelDir: fishModelDir, referenceWav, device, spawnFn, timeoutMs,
  });
  const adapters = new Map();
  let closed = false;
  let closePromise = null;

  const guard = () => {
    if (closed) throw new TtsError("TTS_CLOSED", "The TTS client is closed");
  };
  const requireText = (text) => {
    if (typeof text !== "string" || !text.trim()) throw new TtsError("INVALID_TEXT", "text is required");
  };
  // Approved-path check first: an alternate WAV must never reach an existence check or a worker.
  const requireReference = async () => {
    assertApprovedReferencePath(referenceWav, voiceDir);
    return requireOwnerReference(referenceWav);
  };
  const requireWavPath = (outWav) => {
    if (typeof outWav !== "string" || !outWav) throw new TtsError("INVALID_PATH", "outWav is required");
    return resolve(outWav);
  };

  const lazily = (name, create) => {
    let adapter = adapters.get(name);
    if (adapter === undefined) {
      adapter = create();
      adapters.set(name, adapter);
    }
    return adapter;
  };
  const cosyvoice3 = () => lazily("cosyvoice3", () => createCosyVoice3Adapter({
    voiceDir,
    referenceWav,
    distro,
    launch: spawnFn,
    timeoutMs,
    ...(cosyvoice3ModelDir ? { modelDir: cosyvoice3ModelDir } : {}),
  }));
  const supertonic3 = () => lazily("supertonic3", () => createSupertonic3Adapter({
    voiceDir,
    distro,
    launch: spawnFn,
    timeoutMs,
    voiceStyle: config.voiceStyle ?? DEFAULT_TTS_VOICE_STYLE,
    ...(supertonicModelDir ? { modelDir: supertonicModelDir } : {}),
  }));
  const xtts = () => lazily("xtts", () => createXttsAdapter({
    voiceDir, referenceWav, distro, launch: xttsLaunch, timeoutMs,
  }));

  /** An explicit engine/style applies to one call only; the configured engine stays the default. */
  function selectTarget({ engine: engineOverride = null, voiceStyle: styleOverride = null } = {}) {
    const wantsStyle = styleOverride !== null && styleOverride !== undefined && styleOverride !== "";
    if (engineOverride === null || engineOverride === undefined || engineOverride === "") {
      if (!wantsStyle) return { engine: activeEngine, voiceStyle: config.voiceStyle };
      const style = assertTtsVoiceStyle(styleOverride);
      if (activeEngine !== "supertonic3") {
        throw new TtsError("INVALID_ARGUMENT",
          `INVALID_VOICE_STYLE: ${activeEngine} has no preset voice styles`);
      }
      return { engine: activeEngine, voiceStyle: style };
    }
    const selected = assertTtsEngine(engineOverride);
    if (selected !== "supertonic3") {
      if (wantsStyle) {
        throw new TtsError("INVALID_ARGUMENT", `INVALID_VOICE_STYLE: ${selected} has no preset voice styles`);
      }
      return { engine: selected, voiceStyle: null };
    }
    return {
      engine: selected,
      voiceStyle: wantsStyle
        ? assertTtsVoiceStyle(styleOverride)
        : config.voiceStyle ?? DEFAULT_TTS_VOICE_STYLE,
    };
  }

  function getEngineInfo() {
    return {
      engine: activeEngine,
      usesGpu: engineUsesGpu(activeEngine),
      voiceStyle: config.voiceStyle,
    };
  }

  async function checkOffline(options = {}) {
    guard();
    const target = selectTarget(options);
    if (target.engine === "cosyvoice3") return cosyvoice3().check();
    if (target.engine === "supertonic3") return supertonic3().check();
    if (target.engine === "fish") {
      assertApprovedReferencePath(referenceWav, voiceDir);
      return {
        engine: "fish",
        modelDir: fishModelDir,
        referencePresent: existsSync(referenceWav),
        status: await fish.call("check"),
      };
    }
    throw new TtsError("INVALID_ARGUMENT", "check-offline is not supported for engine xtts");
  }

  async function synthesizeFish(text, outWav) {
    guard();
    requireText(text);
    const target = requireWavPath(outWav);
    const reference = await requireReference();
    await mkdir(dirname(target), { recursive: true });
    const result = await fish.call("synth", {
      text,
      referenceWav: toWslPath(reference),
      outWav: toWslPath(target),
    });
    return { ...result, engine: "fish-speech-1.5", wavPath: target, referenceWav: resolve(reference) };
  }

  async function synthesizeXtts(text, outWav) {
    guard();
    requireText(text);
    const target = requireWavPath(outWav);
    await requireReference();
    return xtts().synthesize(text, target);
  }

  /** The single routing entry point: engine + Supertonic 3 style for this text. */
  async function synthesize(text, outWav, options = {}) {
    guard();
    requireText(text);
    const target = requireWavPath(outWav);
    const selected = selectTarget(options);
    await mkdir(dirname(target), { recursive: true });
    switch (selected.engine) {
      case "cosyvoice3":
        return cosyvoice3().synthesize(text, target);
      case "supertonic3":
        return supertonic3().synthesize(text, target, { voiceStyle: selected.voiceStyle });
      case "fish":
        return synthesizeFish(text, target);
      case "xtts":
        return synthesizeXtts(text, target);
      default:
        throw new TtsError("INVALID_ARGUMENT", `Unknown engine: ${selected.engine}`);
    }
  }

  async function synthesizeComparison(texts, dir = outDir) {
    guard();
    const list = Array.isArray(texts) ? texts : [texts];
    if (list.length === 0) throw new TtsError("INVALID_TEXT", "At least one text is required");
    list.forEach(requireText);
    const reference = await requireReference(); // Fail closed before any GPU work.
    const target = resolve(dir);
    await mkdir(target, { recursive: true });
    const results = [];
    for (const [index, text] of list.entries()) {
      const n = index + 1;
      const fishResult = await synthesizeFish(text, join(target, `tts-fish-${n}.wav`));
      const xttsResult = await synthesizeXtts(text, join(target, `tts-xtts-${n}.wav`));
      for (const result of [fishResult, xttsResult]) {
        if (result.durationMs <= MIN_REPLY_MS) {
          throw new TtsError("TTS_OUTPUT_TOO_SHORT",
            `${result.wavPath} is ${result.durationMs} ms; acceptance requires more than ${MIN_REPLY_MS} ms`);
        }
      }
      results.push({ index: n, text, fish: fishResult, xtts: xttsResult });
    }
    return { outDir: target, referenceWav: resolve(reference), results };
  }

  /** GPU engines only. Supertonic 3 is CPU-bound and lives until close(). */
  async function unload() {
    const unloaded = {};
    if (adapters.has("cosyvoice3")) unloaded.cosyvoice3 = await adapters.get("cosyvoice3").unload();
    if (fish.running) unloaded.fish = await fish.call("unload", {}, 60_000);
    if (adapters.has("xtts")) unloaded.xtts = await adapters.get("xtts").unload();
    if (Object.keys(unloaded).length > 0) return unloaded;
    return {
      unloaded: false,
      engine: activeEngine,
      usesGpu: engineUsesGpu(activeEngine),
      reason: engineUsesGpu(activeEngine) ? "not_running" : "cpu-engine-kept",
    };
  }

  async function doClose() {
    closed = true;
    const errors = [];
    try {
      if (fish.running) await fish.call("shutdown", {}, 30_000);
    } catch (error) { // no-excuse-ok: catch - every worker still gets closed; the first error is rethrown.
      errors.push(error);
    } finally {
      fish.stop();
    }
    for (const adapter of adapters.values()) {
      try {
        await adapter.close();
      } catch (error) { // no-excuse-ok: catch - teardown keeps going; the first failure is preserved.
        errors.push(error);
      }
    }
    if (errors.length > 0) throw errors[0];
  }

  return {
    getEngineInfo,
    checkOffline,
    synthesize,
    synthesizeFish,
    synthesizeXtts,
    synthesizeComparison,
    unload,
    close() {
      return (closePromise ??= doClose());
    },
  };
}

export function parseArgv(argv) {
  const options = {
    texts: [],
    outDir: null,
    reference: null,
    engine: null,
    voiceStyle: null,
    checkOffline: false,
    help: false,
  };
  const value = (index, flag) => {
    const next = argv[index];
    if (!next || next.startsWith("--")) throw new TtsError("INVALID_ARGUMENT", `${flag} requires a value`);
    return next;
  };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--text": options.texts.push(value(++i, "--text")); break;
      case "--out-dir": options.outDir = value(++i, "--out-dir"); break;
      case "--reference": options.reference = value(++i, "--reference"); break;
      case "--engine": options.engine = value(++i, "--engine"); break;
      case "--voice-style": options.voiceStyle = value(++i, "--voice-style"); break;
      case "--check-offline": options.checkOffline = true; break;
      case "--help": case "-h": options.help = true; break;
      default: throw new TtsError("INVALID_ARGUMENT", `Unknown argument: ${argv[i]}`);
    }
  }
  if (options.engine !== null && !CLI_ENGINES.includes(options.engine)) {
    throw new TtsError("INVALID_ARGUMENT",
      `INVALID_ENGINE: --engine=${options.engine} (allowed: ${CLI_ENGINES.join("|")})`);
  }
  if (options.voiceStyle !== null) assertTtsVoiceStyle(options.voiceStyle);
  return options;
}

export async function main(argv) {
  let options;
  try {
    options = parseArgv(argv);
  } catch (error) {
    process.stderr.write(`${error.code}: ${error.message}\n${USAGE}\n`);
    return 1;
  }
  if (options.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (options.checkOffline && options.engine === "both") {
    process.stderr.write(`USAGE_INVALID_VALUE: --check-offline does not accept --engine both\n${USAGE}\n`);
    return 1;
  }
  let client;
  try {
    client = createTtsClient({
      ...(options.outDir ? { outDir: options.outDir } : {}),
      ...(options.reference ? { referenceWav: options.reference } : {}),
      // "both" is a comparison mode, never a loadable engine: an unset engine keeps env/json priority.
      ...(options.engine && options.engine !== "both" ? { engine: options.engine } : {}),
      ...(options.voiceStyle ? { voiceStyle: options.voiceStyle } : {}),
    });
    if (options.checkOffline) {
      const result = await client.checkOffline();
      process.stdout.write(`${JSON.stringify({ ok: true, checkOffline: result }, null, 2)}\n`);
      return 0;
    }
    if (options.texts.length === 0) throw new TtsError("INVALID_ARGUMENT", "--text is required");
    const target = resolve(options.outDir ?? DEFAULT_OUT_DIR);
    if (options.engine === "both") {
      const comparison = await client.synthesizeComparison(options.texts, target);
      process.stdout.write(`${JSON.stringify({ ok: true, ...comparison }, null, 2)}\n`);
      return 0;
    }
    const info = client.getEngineInfo();
    const results = [];
    for (const [index, text] of options.texts.entries()) {
      results.push(await client.synthesize(text, join(target, `tts-${info.engine}-${index + 1}.wav`)));
    }
    process.stdout.write(`${JSON.stringify({ ok: true, ...info, results }, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`${error.code ?? "TTS_FAILED"}: ${error.message}\n`);
    return 1;
  } finally {
    if (client) {
      await client.unload().catch(() => {});
      await client.close().catch(() => {});
    }
  }
}

const entry = process.argv[1] ? resolve(process.argv[1]) : null;
if (entry === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, (error) => {
    process.stderr.write(`TTS_FAILED: ${error?.stack ?? error}\n`);
    process.exitCode = 1;
  });
}
