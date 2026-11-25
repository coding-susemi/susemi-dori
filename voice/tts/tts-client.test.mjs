import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTtsClient, TtsError } from "./index.mjs";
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
