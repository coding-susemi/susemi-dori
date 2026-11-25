#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FISH_PYTHON, FishWorker, WSL_DISTRO, toWslPath } from "./fish_client.mjs";
import {
  TtsError,
  approvedReferencePath,
  assertApprovedReferencePath,
  requireOwnerReference,
} from "./reference.mjs";
import { createXttsAdapter } from "./xtts_adapter.mjs";

export { TtsError } from "./reference.mjs";

const VOICE_DIR = fileURLToPath(new URL("../", import.meta.url));
const DEFAULT_OUT_DIR = join(VOICE_DIR, "e2e", "out");
const MIN_REPLY_MS = 1000;

const USAGE = `Usage: node voice/tts/index.mjs --text "..." --out-dir voice/e2e/out [options]

  --text <sentence>      Text to synthesize; repeat for an A/B pair (required)
  --out-dir <dir>        Output directory (default: voice/e2e/out)
  --reference <wav>      Must be <voice>/models/fish-speech/reference-owner.wav; any other WAV is rejected
  --engine <name>        both (default) | fish | xtts
  --check-offline        Load the Fish-Speech 1.5 weights offline on CUDA and exit
  --help                 Show this message`;

export function createTtsClient({
  voiceDir = VOICE_DIR,
  modelDir = join(voiceDir, "models", "fish-speech", "1.5"),
  referenceWav = approvedReferencePath(voiceDir),
  outDir = join(voiceDir, "e2e", "out"),
  pythonPath = FISH_PYTHON,
  distro = WSL_DISTRO,
  device = "cuda",
  spawnFn = spawn,
  xttsLaunch = spawn,
  timeoutMs = 300_000,
} = {}) {
  const fish = new FishWorker({ pythonPath, distro, modelDir, referenceWav, device, spawnFn, timeoutMs });
  const xtts = createXttsAdapter({ voiceDir, referenceWav, distro, launch: xttsLaunch, timeoutMs });
  let closed = false;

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

  async function checkOffline() {
    guard();
    assertApprovedReferencePath(referenceWav, voiceDir);
    return {
      engine: "fish-speech-1.5",
      modelDir,
      referencePresent: existsSync(referenceWav),
      status: await fish.call("check"),
    };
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
    return xtts.synthesize(text, target);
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

  async function unload() {
    const unloaded = {};
    if (fish.running) unloaded.fish = await fish.call("unload", {}, 60_000);
    unloaded.xtts = await xtts.unload();
    return unloaded;
  }

  return {
    checkOffline,
    synthesizeFish,
    synthesizeXtts,
    synthesizeComparison,
    unload,
    async close() {
      if (closed) return;
      closed = true;
      try {
        if (fish.running) await fish.call("shutdown", {}, 30_000);
      } finally {
        fish.stop();
        await xtts.close();
      }
    },
  };
}

function parseArgv(argv) {
  const options = { texts: [], outDir: null, reference: null, engine: "both", checkOffline: false, help: false };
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
      case "--check-offline": options.checkOffline = true; break;
      case "--help": case "-h": options.help = true; break;
      default: throw new TtsError("INVALID_ARGUMENT", `Unknown argument: ${argv[i]}`);
    }
  }
  if (!["both", "fish", "xtts"].includes(options.engine)) {
    throw new TtsError("INVALID_ARGUMENT", `Unknown engine: ${options.engine}`);
  }
  return options;
}

async function main(argv) {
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
  let client;
  try {
    client = createTtsClient({
      ...(options.outDir ? { outDir: options.outDir } : {}),
      ...(options.reference ? { referenceWav: options.reference } : {}),
    });
    if (options.checkOffline) {
      const result = await client.checkOffline();
      process.stdout.write(`${JSON.stringify({ ok: true, checkOffline: result }, null, 2)}\n`);
      return 0;
    }
    if (options.texts.length === 0) throw new TtsError("INVALID_ARGUMENT", "--text is required");
    const target = resolve(options.outDir ?? DEFAULT_OUT_DIR);
    if (options.engine === "fish") {
      const results = [];
      for (const [index, text] of options.texts.entries()) {
        results.push(await client.synthesizeFish(text, join(target, `tts-fish-${index + 1}.wav`)));
      }
      process.stdout.write(`${JSON.stringify({ ok: true, engine: "fish-speech-1.5", results }, null, 2)}\n`);
      return 0;
    }
    if (options.engine === "xtts") {
      const results = [];
      for (const [index, text] of options.texts.entries()) {
        results.push(await client.synthesizeXtts(text, join(target, `tts-xtts-${index + 1}.wav`)));
      }
      process.stdout.write(`${JSON.stringify({ ok: true, engine: "xtts2", results }, null, 2)}\n`);
      return 0;
    }
    const comparison = await client.synthesizeComparison(options.texts, target);
    process.stdout.write(`${JSON.stringify({ ok: true, ...comparison }, null, 2)}\n`);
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
