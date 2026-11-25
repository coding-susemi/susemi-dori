import test from "node:test";
import assert from "node:assert/strict";
import { parseGpuVram, readGpuVramMb } from "./vram.mjs";
import {
  createWmiGameWatch,
  matchGameProcesses,
  parseProcessNames,
  queryWin32ProcessNames,
} from "./wmi-game-watch.mjs";
import { deferred, flush, withTimeout } from "./resource-test-helpers.mjs";

test("readGpuVramMb parses a real nvidia-smi csv row and uses the injected exec", async () => {
  assert.deepEqual(parseGpuVram("5106, 24564, NVIDIA GeForce RTX 4090\n"), {
    usedMb: 5106,
    totalMb: 24564,
    name: "NVIDIA GeForce RTX 4090",
  });
  const usedMb = await readGpuVramMb({
    execFn: async () => ({ stdout: "123, 24564, NVIDIA GeForce RTX 4090", stderr: "" }),
    env: {},
  });
  assert.equal(usedMb, 123);
});

test("readGpuVramMb rejects unreadable rows and exec failures with GPU_UNAVAILABLE", async () => {
  assert.throws(() => parseGpuVram("N/A, 24564, NVIDIA GeForce RTX 4090"), (error) => error.code === "GPU_UNAVAILABLE");
  await assert.rejects(
    () => readGpuVramMb({ execFn: async () => { throw new Error("nvidia-smi missing"); }, env: {} }),
    (error) => error.code === "GPU_UNAVAILABLE" && /GPU/u.test(error.notice),
  );
});

test("readGpuVramMb honors VOICE_GPU_UNAVAILABLE without invoking nvidia-smi", async () => {
  let invoked = false;
  await assert.rejects(
    () => readGpuVramMb({ execFn: async () => { invoked = true; return { stdout: "" }; }, env: { VOICE_GPU_UNAVAILABLE: "1" } }),
    (error) => error.code === "GPU_UNAVAILABLE" && /GPU/u.test(error.notice),
  );
  assert.equal(invoked, false);
});

test("game process matching is case-insensitive and exact", () => {
  const cases = [
    [["CrimsonDesert.EXE", "explorer.exe"], ["crimsondesert.exe"], { active: true, matched: ["crimsondesert.exe"] }],
    [["crimsondesert.exe.bak", "explorer.exe"], ["crimsondesert.exe"], { active: false, matched: [] }],
    [["OBS64.exe", "obs64.exe"], ["obs64.exe"], { active: true, matched: ["obs64.exe"] }],
  ];
  for (const [names, wanted, expected] of cases) {
    assert.deepEqual(matchGameProcesses(names, wanted), expected);
  }
});

test("parseProcessNames accepts a JSON snapshot and rejects malformed output", () => {
  assert.deepEqual(parseProcessNames('{"names":["a.exe","b.exe"]}'), ["a.exe", "b.exe"]);
  assert.deepEqual(parseProcessNames('{"names":"a.exe"}'), ["a.exe"]);
  for (const bad of ["", "not json", '{"names":[]}', '{"names":[1]}']) {
    assert.throws(() => parseProcessNames(bad), (error) => error.code === "WMI_QUERY_FAILED");
  }
});

test("queryWin32ProcessNames honors VOICE_WMI_FAULT without spawning PowerShell", async () => {
  await assert.rejects(
    () => queryWin32ProcessNames({ env: { VOICE_WMI_FAULT: "1" } }),
    (error) => error.code === "WMI_QUERY_FAILED" && /WMI/u.test(error.notice),
  );
});

test("the watcher reports game start and exit snapshots and stops polling on close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let present = true;
  let queries = 0;
  const states = [];
  const watch = createWmiGameWatch({
    gameProcessNames: ["voice-qa-dummy-game.exe"],
    pollIntervalMs: 10,
    query: async () => {
      queries += 1;
      return present ? ["explorer.exe", "Voice-QA-Dummy-Game.EXE"] : ["explorer.exe"];
    },
    onState: (state) => { states.push(state); },
  });
  t.after(() => watch.close());

  t.mock.timers.tick(10);
  await flush();
  assert.deepEqual(states.map((state) => state.matched), [["voice-qa-dummy-game.exe"]]);

  present = false;
  t.mock.timers.tick(10);
  await flush();
  assert.deepEqual(states.map((state) => state.active), [true, false]);

  const beforeClose = queries;
  await watch.close();
  await watch.close();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(queries, beforeClose);
});

test("the watcher reports WMI_QUERY_FAILED on a failed poll and recovers", async (t) => {
  let failing = true;
  const failed = deferred();
  const recovered = deferred();
  const watch = createWmiGameWatch({
    gameProcessNames: ["crimsondesert.exe"],
    pollIntervalMs: 10,
    query: async () => {
      if (failing) throw new Error("injected WMI outage");
      return ["explorer.exe"];
    },
    onError: (error) => failed.resolve(error),
    onState: (state) => {
      if (state.ok && !failing) recovered.resolve(state);
    },
  });
  t.after(() => watch.close());
  const error = await withTimeout(failed.promise, 1_000, "WMI failure");
  assert.equal(error.code, "WMI_QUERY_FAILED");
  assert.match(error.notice, /WMI/u);
  failing = false;
  const state = await withTimeout(recovered.promise, 1_000, "WMI recovery");
  assert.equal(state.ok, true);
  assert.equal(state.active, false);
});
