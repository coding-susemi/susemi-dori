// Shared scaffolding for the voice/resources tests. Production code never imports this module.
import { createGpuResourceGuard } from "./gpu-guard.mjs";

export const flush = () => new Promise((resolve) => setImmediate(resolve));

export function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

export async function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function createFakeWatch(initial = { active: false, matched: [] }) {
  const handlers = {};
  let result = { ...initial, checkedAt: null };
  let failure = null;
  let checks = 0;
  let gate = null;
  const watcher = {
    async checkNow() {
      checks += 1;
      if (gate) await gate.promise;
      if (failure) throw failure;
      return result;
    },
    async close() { watcher.closed = true; },
    getState() { return result; },
  };
  return {
    watcher,
    startWatch: (nextHandlers) => {
      Object.assign(handlers, nextHandlers);
      return watcher;
    },
    emitState(state) { handlers.onState?.(state); },
    emitError(error) { handlers.onError?.(error); },
    setCheck(next) { result = { ...next, checkedAt: null }; },
    setFailure(next) { failure = next; },
    checkCount: () => checks,
    holdChecks() { gate = deferred(); },
    releaseChecks() {
      if (!gate) return;
      const pending = gate;
      gate = null;
      pending.resolve();
    },
  };
}

export function createHarness(overrides = {}) {
  const events = [];
  const unloads = [];
  const watch = createFakeWatch();
  const guard = createGpuResourceGuard({
    idleTimeoutMs: 600_000,
    gameProcessNames: ["crimsondesert.exe"],
    onUnload: async (reason) => { unloads.push(reason); },
    readVram: async () => 5_000,
    startWatch: watch.startWatch,
    opsLog: (record) => events.push(record),
    ...overrides.guard,
  });
  return { guard, events, unloads, watch };
}

export function createPendingUnloadHarness() {
  const release = deferred();
  const harness = createHarness({
    guard: { onUnload: async (reason) => { if (reason === "game_active") await release.promise; } },
  });
  return { ...harness, release };
}
