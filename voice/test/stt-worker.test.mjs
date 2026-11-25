import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createSttClient, wslPath } from "../stt/index.mjs";

const work = mkdtempSync(join(tmpdir(), "susemi-stt-"));
const fixture = join(work, "worker-fixture.mjs");
writeFileSync(fixture, `
import { createInterface } from "node:readline";
const mode = process.argv[2];
if (mode === "missing") {
  console.log(JSON.stringify({ type: "fatal", code: "MODEL_PATH_MISSING",
    reason: "required model artifacts are missing", missing: ["/x/model.bin"] }));
  process.exit(1);
}
if (mode === "crash") {
  process.stderr.write("fixture boom\\n");
  process.exit(3);
}
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.op === "shutdown") {
    console.log(JSON.stringify({ id: request.id, type: "result", result: { shutdown: true } }));
    process.exit(0);
  }
  if (request.op === "transcribe") {
    console.log(JSON.stringify({ id: request.id, type: "result", result: {
      segments: [{ text: "reply-" + request.id, startMs: 0, endMs: 500, confidence: 0.9 }],
      text: "reply-" + request.id, elapsedMs: 1 } }));
    return;
  }
  console.log(JSON.stringify({ id: request.id, type: "result", result: { unloaded: true } }));
});
`);
after(() => rmSync(work, { recursive: true, force: true }));

function fakeSpawn(calls, state, mode = "normal") {
  return (command, args) => {
    calls.push({ command, args });
    const child = spawn(process.execPath, [fixture, mode], { stdio: ["pipe", "pipe", "pipe"] });
    child.kill = () => {
      state.kills += 1;
      return true;
    };
    return child;
  };
}

function client(calls, state, extra = {}) {
  return createSttClient({
    modelDir: join(work, "large-v3"),
    vadDir: join(work, "silero-vad"),
    spawnFn: fakeSpawn(calls, state, extra.mode),
    ...extra.options,
  });
}

test("transcribeWav speaks the worker protocol and converts paths for WSL", async () => {
  const calls = [];
  const state = { kills: 0 };
  const stt = client(calls, state);
  try {
    const [first, second] = await Promise.all([
      stt.transcribeWav(join(work, "first.wav")),
      stt.transcribeWav(join(work, "second.wav")),
    ]);
    assert.equal(first.text, "reply-1");
    assert.deepEqual(first.segments[0],
      { text: "reply-1", startMs: 0, endMs: 500, confidence: 0.9 });
    assert.equal(first.elapsedMs, 1);
    assert.equal(second.text, "reply-2");
    assert.equal(calls.length, 1, "one persistent worker serves every request");
    const { command, args } = calls[0];
    assert.equal(command, "wsl.exe");
    assert.deepEqual(args.slice(0, 3), ["-d", "SusemiVoice-W1", "--"]);
    assert.equal(args[3], "/opt/voice-envs/stt-v2/bin/python");
    assert.equal(args[4], "-B");
    assert.match(args[5], /^\/mnt\/c\/.*\/voice\/stt\/worker\.py$/u);
    assert.equal(args[args.indexOf("--model-dir") + 1], `${wslPath(join(work, "large-v3"))}`);
    assert.equal(args[args.indexOf("--vad-dir") + 1], `${wslPath(join(work, "silero-vad"))}`);
  } finally {
    await stt.close();
  }
});

test("MODEL_PATH_MISSING surfaces the missing artifacts and stays fatal", async () => {
  const calls = [];
  const state = { kills: 0 };
  const stt = client(calls, state, { mode: "missing" });
  await assert.rejects(stt.transcribeWav("/nonexistent/in.wav"), (error) => {
    assert.equal(error.code, "MODEL_PATH_MISSING");
    assert.deepEqual(error.missing, ["/x/model.bin"]);
    return true;
  });
  await assert.rejects(stt.ping(), (error) => error.code === "MODEL_PATH_MISSING");
  assert.equal(calls.length, 1, "a fatal worker is never redispatched");
  await stt.close();
});

test("an exiting worker rejects in flight work with its stderr tail", async () => {
  const calls = [];
  const state = { kills: 0 };
  const stt = client(calls, state, { mode: "crash" });
  await assert.rejects(stt.transcribeWav(join(work, "in.wav")), (error) => {
    assert.equal(error.code, "STT_WORKER_EXIT");
    assert.match(error.message, /fixture boom/u);
    return true;
  });
  await stt.close();
});

test("unload reports the release and close shuts the worker down without killing it", async () => {
  const calls = [];
  const state = { kills: 0 };
  const stt = client(calls, state);
  assert.deepEqual(await stt.unload(), { unloaded: true });
  await stt.close();
  assert.equal(state.kills, 0);
  assert.equal(calls.length, 1);
});

test("wslPath converts Windows drives and preserves already POSIX paths", () => {
  assert.equal(wslPath("C:\\Users\\USER\\a b\\in.wav"), "/mnt/c/Users/USER/a b/in.wav");
  assert.equal(wslPath("d:/voice/out.wav"), "/mnt/d/voice/out.wav");
  assert.equal(wslPath("/nonexistent/in.wav"), "/nonexistent/in.wav");
  assert.match(wslPath("relative.wav"), /^\/mnt\/c\//u);
});
