import test from "node:test";
import assert from "node:assert/strict";
import {
  GAME_ACTIVE_NOTICE,
  RELOAD_BLOCKED_GAME,
  RELOAD_BLOCKED_WMI,
  WMI_UNKNOWN_NOTICE,
  createGpuResourceGuard,
} from "./gpu-guard.mjs";
import { GpuUnavailableError } from "./vram.mjs";
import { WmiQueryFailedError } from "./wmi-game-watch.mjs";
import {
  createHarness,
  createPendingUnloadHarness,
  deferred,
  flush,
  withTimeout,
} from "./resource-test-helpers.mjs";

test("an idle grace expiry unloads once and records gpu_unloaded: idle_timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { guard, events, unloads } = createHarness({ guard: { idleTimeoutMs: 150 } });
  t.after(() => guard.close());
  await guard.start();
  await guard.markLoaded();
  t.mock.timers.tick(149);
  await flush();
  assert.deepEqual(unloads, []);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual(unloads, ["idle_timeout"]);
  const record = events.find((entry) => entry.event === "gpu_unloaded: idle_timeout");
  assert.equal(record.reason, "idle_timeout");
  assert.equal(record.vramAfterMb, 5_000);
  assert.equal(record.baselineVramMb, 5_000);
  assert.equal(guard.getState().loaded, false);
  assert.equal(guard.getState().lastUnloadReason, "idle_timeout");
});

test("markActivity resets the idle grace before it expires", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { guard, unloads } = createHarness({ guard: { idleTimeoutMs: 150 } });
  t.after(() => guard.close());
  await guard.start();
  await guard.markLoaded();
  t.mock.timers.tick(100);
  guard.markActivity();
  t.mock.timers.tick(100);
  await flush();
  assert.deepEqual(unloads, []);
  t.mock.timers.tick(50);
  await flush();
  assert.deepEqual(unloads, ["idle_timeout"]);
});

test("a detected game unloads immediately without waiting for the idle grace", async (t) => {
  const unloaded = deferred();
  const { guard, events, watch } = createHarness({
    guard: { onUnload: async (reason) => { unloaded.resolve(reason); } },
  });
  t.after(() => guard.close());
  await guard.start();
  await guard.markLoaded();
  watch.emitState({ ok: true, active: true, matched: ["crimsondesert.exe"], checkedAt: null });
  assert.equal(await withTimeout(unloaded.promise, 1_000, "game unload"), "game_active");
  await flush();
  assert.equal(events.some((entry) => entry.event === "gpu_unloaded: game_active"), true);
  assert.equal(guard.getState().gameActive, true);
  assert.equal(guard.getState().loaded, false);
});

test("a request while the game is active is blocked with the game-active notice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { guard, events, watch } = createHarness();
  t.after(() => guard.close());
  await guard.start();
  watch.emitState({ ok: true, active: true, matched: ["crimsondesert.exe"], checkedAt: null });
  watch.setCheck({ active: true, matched: ["crimsondesert.exe"] });
  const verdict = await guard.beforeInference();
  assert.deepEqual(
    { allowed: verdict.allowed, code: verdict.code, reason: verdict.reason, notice: verdict.notice },
    { allowed: false, code: "GPU_BUSY_GAME_ACTIVE", reason: RELOAD_BLOCKED_GAME, notice: GAME_ACTIVE_NOTICE },
  );
  assert.equal(events.some((entry) => entry.event === "gpu_reload_blocked: game_active"), true);
  assert.equal(guard.getState().loaded, false);
});

test("a request after the game exits permits a reload and records gpu_reloaded", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { guard, events, watch, unloads } = createHarness();
  t.after(() => guard.close());
  await guard.start();
  await guard.markLoaded();
  watch.setCheck({ active: true, matched: ["crimsondesert.exe"] });
  const blocked = await guard.ensureCanLoad();
  assert.equal(blocked.allowed, false);
  assert.deepEqual(unloads, ["game_active"]);
  watch.setCheck({ active: false, matched: [] });
  const verdict = await guard.ensureCanLoad();
  assert.deepEqual(verdict, { allowed: true, reloaded: true, event: "gpu_reloaded" });
  assert.equal(events.some((entry) => entry.event === "gpu_reloaded"), true);
  assert.equal(guard.getState().loaded, true);
  assert.equal(guard.getState().gameActive, false);
});

test("a reload waits for an in-flight unload before reporting gpu_reloaded", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { guard, events, watch, release } = createPendingUnloadHarness();
  t.after(async () => { release.resolve(); await guard.close(); });
  await guard.start();
  await guard.markLoaded();

  watch.emitState({ ok: true, active: true, matched: ["crimsondesert.exe"], checkedAt: null });
  await flush();
  watch.emitState({ ok: true, active: false, matched: [], checkedAt: null });
  watch.setCheck({ active: false, matched: [] });

  let settled = false;
  const verdictPromise = guard.ensureCanLoad().then((verdict) => {
    settled = true;
    return verdict;
  });
  await flush();
  assert.equal(settled, false, "reload must wait for the unload that is still freeing GPU memory");
  assert.equal(events.some((entry) => entry.event === "gpu_unloaded: game_active"), false);
  assert.equal(events.some((entry) => entry.event === "gpu_reloaded"), false);

  release.resolve();
  assert.deepEqual(await verdictPromise, { allowed: true, reloaded: true, event: "gpu_reloaded" });
  const unloadedAt = events.findIndex((entry) => entry.event === "gpu_unloaded: game_active");
  const reloadedAt = events.findIndex((entry) => entry.event === "gpu_reloaded");
  assert.ok(unloadedAt >= 0, "gpu_unloaded must be recorded");
  assert.ok(reloadedAt > unloadedAt, "gpu_reloaded must follow gpu_unloaded");
  assert.equal(guard.getState().loaded, true);
});

test("a reload re-checks WMI when an unload starts while checkNow is pending", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const releaseUnload = deferred();
  const { guard, events, watch } = createHarness({
    guard: {
      idleTimeoutMs: 150,
      onUnload: async (reason) => { if (reason === "idle_timeout") await releaseUnload.promise; },
    },
  });
  t.after(async () => { watch.releaseChecks(); releaseUnload.resolve(); await guard.close(); });
  await guard.start();
  await guard.markLoaded();
  watch.holdChecks();

  let settled = false;
  const verdictPromise = guard.ensureCanLoad().then((verdict) => {
    settled = true;
    return verdict;
  });
  await flush();
  assert.equal(watch.checkCount(), 1);

  t.mock.timers.tick(150);
  await flush();
  watch.releaseChecks();
  await flush();
  assert.equal(settled, false, "the reload must wait for the unload that started during checkNow");
  assert.equal(events.some((entry) => entry.event === "gpu_reloaded"), false);
  assert.equal(events.some((entry) => entry.event === "gpu_unloaded: idle_timeout"), false);

  releaseUnload.resolve();
  await flush();
  assert.equal(watch.checkCount(), 2, "WMI must be re-queried once the unload settles");
  assert.deepEqual(await verdictPromise, { allowed: true, reloaded: true, event: "gpu_reloaded" });
  const unloadedAt = events.findIndex((entry) => entry.event === "gpu_unloaded: idle_timeout");
  const reloadedAt = events.findIndex((entry) => entry.event === "gpu_reloaded");
  assert.ok(unloadedAt >= 0, "gpu_unloaded must be recorded");
  assert.ok(reloadedAt > unloadedAt, "gpu_reloaded must follow gpu_unloaded");
  assert.equal(guard.getState().loaded, true);
});

test("a reload is blocked when the game becomes active during an in-flight unload", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { guard, events, watch, release } = createPendingUnloadHarness();
  t.after(async () => { release.resolve(); await guard.close(); });
  await guard.start();
  await guard.markLoaded();

  watch.emitState({ ok: true, active: true, matched: ["crimsondesert.exe"], checkedAt: null });
  await flush();
  watch.setCheck({ active: true, matched: ["crimsondesert.exe"] });

  let settled = false;
  const verdictPromise = guard.ensureCanLoad().then((verdict) => {
    settled = true;
    return verdict;
  });
  await flush();
  assert.equal(settled, false);

  release.resolve();
  const verdict = await verdictPromise;
  assert.deepEqual(
    { allowed: verdict.allowed, code: verdict.code, reason: verdict.reason, notice: verdict.notice },
    { allowed: false, code: "GPU_BUSY_GAME_ACTIVE", reason: RELOAD_BLOCKED_GAME, notice: GAME_ACTIVE_NOTICE },
  );
  assert.equal(events.some((entry) => entry.event === "gpu_reloaded"), false);
  assert.equal(guard.getState().loaded, false);
});

test("a WMI query failure blocks a reload with the WMI_QUERY_FAILED notice", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { guard, events, watch } = createHarness();
  t.after(() => guard.close());
  await guard.start();
  watch.emitError(new WmiQueryFailedError("injected watch failure"));
  watch.setFailure(new WmiQueryFailedError("injected check failure"));
  const verdict = await guard.ensureCanLoad();
  assert.deepEqual(
    { allowed: verdict.allowed, code: verdict.code, reason: verdict.reason, notice: verdict.notice },
    { allowed: false, code: "WMI_QUERY_FAILED", reason: RELOAD_BLOCKED_WMI, notice: WMI_UNKNOWN_NOTICE },
  );
  const records = events.filter((entry) => entry.event === "wmi_query_failed");
  assert.equal(records.some((entry) => entry.phase === "watch" && entry.code === "WMI_QUERY_FAILED"), true);
  assert.equal(records.some((entry) => entry.phase === "ensure" && entry.code === "WMI_QUERY_FAILED"), true);
});

test("GPU unavailable is recorded as a typed failure notice without hanging", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { guard, events } = createHarness({
    guard: { readVram: async () => { throw new GpuUnavailableError("injected GPU outage"); } },
  });
  t.after(() => guard.close());
  const state = await guard.start();
  assert.equal(state.baselineVramMb, null);
  const baseline = events.find((entry) => entry.event === "gpu_vram_read_failed" && entry.phase === "baseline");
  assert.equal(baseline.code, "GPU_UNAVAILABLE");
  assert.match(baseline.notice, /GPU/u);
  await guard.markLoaded();
  const loaded = events.find((entry) => entry.event === "gpu_vram_read_failed" && entry.phase === "loaded");
  assert.equal(loaded.code, "GPU_UNAVAILABLE");
  assert.equal(guard.getState().loadedVramMb, null);
});
