import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createTtsClient, main, parseArgv, TtsError } from "./index.mjs";
import { resolveTtsConfig, ttsDefaultEnginePath } from "./engine-config.mjs";
import { createXttsAdapter, wavFromPcmChunks } from "./xtts_adapter.mjs";

const pcmChunk = (bytes) => Buffer.alloc(bytes);

async function sandbox() {
  const dir = await mkdtemp(join(tmpdir(), "voice-tts-"));
  const approved = join(dir, "models", "fish-speech", "reference-owner.wav");
  const alternate = join(dir, "alternate-owner.wav");
  let spawned = 0;
  const spawnFn = () => {
    spawned += 1;
    throw new Error("no worker may be spawned before the owner gate passes");
  };
  const clients = [];
  const makeClient = (referenceWav = approved) => {
    const client = createTtsClient({
      voiceDir: dir,
      modelDir: join(dir, "1.5"),
      referenceWav,
      outDir: join(dir, "out"),
      spawnFn,
      xttsLaunch: spawnFn,
    });
    clients.push(client);
    return client;
  };
  return {
    dir,
    approved,
    alternate,
    spawnFn,
    makeClient,
    spawned: () => spawned,
    async cleanup() {
      for (const client of clients) await client.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("a missing approved owner reference fails closed before any worker starts", async () => {
  const box = await sandbox();
  try {
    const client = box.makeClient();
    await assert.rejects(client.synthesizeFish("안녕하세요", join(box.dir, "out", "fish.wav")),
      (error) => error instanceof TtsError && error.code === "PENDING_OWNER_VOICE_SAMPLE" &&
        /REFERENCE_AUDIO_MISSING/u.test(error.message));
    await assert.rejects(client.synthesizeXtts("안녕하세요", join(box.dir, "out", "xtts.wav")),
      (error) => error instanceof TtsError && error.code === "PENDING_OWNER_VOICE_SAMPLE");
    await assert.rejects(client.synthesizeComparison(["첫 문장", "둘째 문장"], join(box.dir, "out")),
      (error) => error instanceof TtsError && error.code === "PENDING_OWNER_VOICE_SAMPLE");
    assert.equal(box.spawned(), 0);
  } finally {
    await box.cleanup();
  }
});

test("an approved reference that is not RIFF/WAVE is rejected at the boundary", async () => {
  const box = await sandbox();
  try {
    await mkdir(join(box.dir, "models", "fish-speech"), { recursive: true });
    await writeFile(box.approved, Buffer.alloc(2048, 7));
    await assert.rejects(box.makeClient().synthesizeFish("안녕하세요", join(box.dir, "out", "fish.wav")),
      (error) => error instanceof TtsError && error.code === "REFERENCE_AUDIO_INVALID");
    assert.equal(box.spawned(), 0);
  } finally {
    await box.cleanup();
  }
});

test("an alternate valid WAV is rejected before any worker starts", async () => {
  const box = await sandbox();
  try {
    await writeFile(box.alternate, wavFromPcmChunks([pcmChunk(4800)]));
    const client = box.makeClient(box.alternate);
    const rejected = (error) => error instanceof TtsError && error.code === "REFERENCE_PATH_NOT_APPROVED" &&
      /REFERENCE_PATH_NOT_APPROVED/u.test(error.message);
    await assert.rejects(client.synthesizeFish("안녕하세요", join(box.dir, "out", "fish.wav")), rejected);
    await assert.rejects(client.synthesizeXtts("안녕하세요", join(box.dir, "out", "xtts.wav")), rejected);
    await assert.rejects(client.synthesizeComparison(["첫 문장", "둘째 문장"], join(box.dir, "out")), rejected);
    assert.equal(box.spawned(), 0);
  } finally {
    await box.cleanup();
  }
});

test("the XTTS adapter rejects an alternate valid WAV before launch", async () => {
  const box = await sandbox();
  try {
    await writeFile(box.alternate, wavFromPcmChunks([pcmChunk(4800)]));
    const adapter = createXttsAdapter({
      voiceDir: box.dir,
      referenceWav: box.alternate,
      launch: box.spawnFn,
    });
    try {
      await assert.rejects(adapter.synthesize("안녕하세요", join(box.dir, "out", "xtts.wav")),
        (error) => error instanceof TtsError && error.code === "REFERENCE_PATH_NOT_APPROVED");
      assert.equal(box.spawned(), 0);
    } finally {
      await adapter.close();
    }
  } finally {
    await box.cleanup();
  }
});

test("XTTS PCM chunks become a consistent 24 kHz mono PCM16 WAV", () => {
  const wav = wavFromPcmChunks([pcmChunk(4800), pcmChunk(2400)]);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.toString("ascii", 12, 16), "fmt ");
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 24_000);
  assert.equal(wav.readUInt32LE(28), 48_000);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), 7200);
  assert.equal(wav.readUInt32LE(4), 36 + 7200);
  assert.equal(wav.length, 44 + 7200);
  assert.throws(() => wavFromPcmChunks([pcmChunk(3)]), (error) => error.code === "XTTS_INVALID_PCM");
});

async function configDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "voice-engine-config-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeDefaultConfig(dir, value) {
  const path = ttsDefaultEnginePath(dir);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
  return path;
}

test("resolveTtsConfig prioritises explicit > env > owner-confirmed default and keeps metadata", async (t) => {
  const dir = await configDir(t);
  await writeDefaultConfig(dir, {
    engine: "supertonic3",
    voiceStyle: "F3",
    confirmedByOwnerAt: "2026-11-26T07:00:00.000Z",
    ownerChoiceRef: "brief-42",
    comparedAt: "2026-11-26T06:00:00.000Z",
  });

  const saved = resolveTtsConfig({ voiceDir: dir, env: {} });
  assert.equal(saved.engine, "supertonic3");
  assert.equal(saved.voiceStyle, "F3");
  assert.equal(saved.usesGpu, false);
  assert.equal(saved.source, "default-config");
  assert.equal(saved.isDefaultConfirmed, true);
  assert.equal(saved.confirmedByOwnerAt, "2026-11-26T07:00:00.000Z");
  assert.equal(saved.ownerChoiceRef, "brief-42");
  assert.equal(saved.comparedAt, "2026-11-26T06:00:00.000Z");

  const fromEnv = resolveTtsConfig({ voiceDir: dir, env: { VOICE_TTS_ENGINE: "fish" } });
  assert.equal(fromEnv.engine, "fish");
  assert.equal(fromEnv.usesGpu, true);
  assert.equal(fromEnv.source, "env");

  const explicit = resolveTtsConfig({ voiceDir: dir, engine: "xtts", env: { VOICE_TTS_ENGINE: "fish" } });
  assert.equal(explicit.engine, "xtts");
  assert.equal(explicit.source, "explicit");

  const explicitStyle = resolveTtsConfig({ voiceDir: dir, engine: "supertonic3", voiceStyle: "F5", env: {} });
  assert.equal(explicitStyle.voiceStyle, "F5");
});

test("resolveTtsConfig reports the unconfirmed cosyvoice3/F1 default without a file", async (t) => {
  const dir = await configDir(t);
  const config = resolveTtsConfig({ voiceDir: dir, env: {} });
  assert.deepEqual(
    { engine: config.engine, voiceStyle: config.voiceStyle, usesGpu: config.usesGpu,
      isDefaultConfirmed: config.isDefaultConfirmed, source: config.source },
    { engine: "cosyvoice3", voiceStyle: "F1", usesGpu: true,
      isDefaultConfirmed: false, source: "unconfirmed-default" },
  );
});

test("resolveTtsConfig rejects unknown engines and voice styles", async (t) => {
  const dir = await configDir(t);
  const rejects = (code, pattern) => (error) => error instanceof TtsError && error.code === code && pattern.test(error.message);
  assert.throws(() => resolveTtsConfig({ voiceDir: dir, engine: "bogus", env: {} }),
    rejects("INVALID_ARGUMENT", /INVALID_ENGINE/u));
  assert.throws(() => resolveTtsConfig({ voiceDir: dir, engine: "supertonic3", voiceStyle: "Z9", env: {} }),
    rejects("INVALID_ARGUMENT", /INVALID_VOICE_STYLE/u));
  assert.throws(() => resolveTtsConfig({ voiceDir: dir, env: { VOICE_TTS_ENGINE: "invalid" } }),
    rejects("INVALID_ARGUMENT", /INVALID_ENGINE/u));
  await writeDefaultConfig(dir, { engine: "bogus", voiceStyle: "F1" });
  assert.throws(() => resolveTtsConfig({ voiceDir: dir, env: {} }),
    rejects("INVALID_ARGUMENT", /INVALID_ENGINE/u));
  await writeFile(ttsDefaultEnginePath(dir), "{not json");
  assert.throws(() => resolveTtsConfig({ voiceDir: dir, env: {} }),
    rejects("INVALID_ARGUMENT", /DEFAULT_ENGINE_CONFIG_INVALID/u));
});

test("resolveTtsConfig re-reads the default file so a config change is not stale", async (t) => {
  const dir = await configDir(t);
  assert.equal(resolveTtsConfig({ voiceDir: dir, env: {} }).engine, "cosyvoice3");
  await writeDefaultConfig(dir, { engine: "supertonic3", voiceStyle: "F2" });
  const reloaded = resolveTtsConfig({ voiceDir: dir, env: {} });
  assert.equal(reloaded.engine, "supertonic3");
  assert.equal(reloaded.voiceStyle, "F2");
});

test("createTtsClient reports the resolved engine and Supertonic 3 style", async (t) => {
  const dir = await configDir(t);
  const clients = [];
  const make = (options = {}) => {
    const client = createTtsClient({ voiceDir: dir, outDir: join(dir, "out"), ...options });
    clients.push(client);
    return client;
  };
  t.after(async () => { for (const client of clients) await client.close(); });

  assert.deepEqual(make().getEngineInfo(), { engine: "cosyvoice3", usesGpu: true, voiceStyle: "F1" });
  await writeDefaultConfig(dir, { engine: "supertonic3", voiceStyle: "F2" });
  assert.deepEqual(make().getEngineInfo(), { engine: "supertonic3", usesGpu: false, voiceStyle: "F2" });
  assert.deepEqual(make({ engine: "fish" }).getEngineInfo(), { engine: "fish", usesGpu: true, voiceStyle: "F1" });
});

test("synthesize routes the configured engine and fails closed before any worker", async () => {
  const box = await sandbox();
  try {
    const client = box.makeClient();
    await assert.rejects(client.synthesize("안녕하세요", join(box.dir, "out", "cosy.wav")),
      (error) => error instanceof TtsError && error.code === "PENDING_OWNER_VOICE_SAMPLE");
    await assert.rejects(client.synthesize("안녕하세요", join(box.dir, "out", "bad.wav"), { engine: "bogus" }),
      (error) => error instanceof TtsError && error.code === "INVALID_ARGUMENT" && /INVALID_ENGINE/u.test(error.message));
    await assert.rejects(client.synthesize("안녕하세요", join(box.dir, "out", "style.wav"), { voiceStyle: "F2" }),
      (error) => error instanceof TtsError && error.code === "INVALID_ARGUMENT" && /INVALID_VOICE_STYLE/u.test(error.message));
    assert.equal(box.spawned(), 0);
  } finally {
    await box.cleanup();
  }
});

test("checkOffline for supertonic3 never requires the owner reference", async (t) => {
  const dir = await configDir(t);
  let spawned = 0;
  const spawnFn = () => {
    spawned += 1;
    const error = new Error("test spawn blocked");
    error.code = "TEST_SPAWN";
    throw error;
  };
  const client = createTtsClient({ voiceDir: dir, engine: "supertonic3", voiceStyle: "F1", outDir: join(dir, "out"), spawnFn });
  try {
    assert.deepEqual(client.getEngineInfo(), { engine: "supertonic3", usesGpu: false, voiceStyle: "F1" });
    // The worker launch is reached only because no reference gate exists for a preset CPU voice.
    await assert.rejects(client.checkOffline(), (error) => error.code === "TEST_SPAWN");
    assert.equal(spawned, 1);
  } finally {
    await client.close();
  }
});

test("parseArgv defaults --engine to null and accepts the engine/style allowlists", () => {
  assert.equal(parseArgv(["--check-offline"]).engine, null);
  assert.equal(parseArgv(["--check-offline"]).voiceStyle, null);
  const parsed = parseArgv(["--text", "안녕", "--engine", "supertonic3", "--voice-style", "F2"]);
  assert.equal(parsed.engine, "supertonic3");
  assert.equal(parsed.voiceStyle, "F2");
  assert.equal(parseArgv(["--engine", "both"]).engine, "both");
  assert.throws(() => parseArgv(["--engine", "bogus"]),
    (error) => error instanceof TtsError && error.code === "INVALID_ARGUMENT" && /INVALID_ENGINE/u.test(error.message));
  assert.throws(() => parseArgv(["--voice-style", "Z9"]),
    (error) => error instanceof TtsError && error.code === "INVALID_ARGUMENT" && /INVALID_VOICE_STYLE/u.test(error.message));
});

test("main refuses --check-offline --engine both with USAGE_INVALID_VALUE", async () => {
  const original = process.stderr.write;
  let stderr = "";
  process.stderr.write = (chunk) => {
    stderr += String(chunk);
    return true;
  };
  try {
    assert.equal(await main(["--check-offline", "--engine", "both"]), 1);
  } finally {
    process.stderr.write = original;
  }
  assert.match(stderr, /USAGE_INVALID_VALUE/u);
});
