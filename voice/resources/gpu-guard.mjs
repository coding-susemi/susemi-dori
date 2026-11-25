// GPU resource lifecycle: idle unload, read-only game detection, and reload gating.
import { createOpsEmitter, failureRecord, wmiFailureRecord } from "./guard-reporting.mjs";
import {
  DEFAULT_GAME_PROCESS_NAMES,
  createWmiGameWatch,
  normalizeGameProcessNames,
} from "./wmi-game-watch.mjs";
import { GpuUnavailableError, readGpuVramMb } from "./vram.mjs";

export const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
export const GAME_ACTIVE_NOTICE = "게임 실행 중 GPU 절전";
export const RELOAD_BLOCKED_GAME = "gpu_reload_blocked: game_active";
export const RELOAD_BLOCKED_WMI = "gpu_reload_blocked: wmi_query_failed";
export const WMI_UNKNOWN_NOTICE = "게임 실행 여부를 확인할 수 없어 GPU 재로드를 보류합니다.";

export function createGpuResourceGuard(options = {}) {
  // startWatch is a factory: ({ gameProcessNames, pollIntervalMs, onState, onError }) => { checkNow, close }.
  const {
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    gameProcessNames = DEFAULT_GAME_PROCESS_NAMES,
    onUnload,
    readVram = readGpuVramMb,
    startWatch = createWmiGameWatch,
    opsLog,
    pollIntervalMs,
  } = options;
  if (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs <= 0) {
    throw new TypeError("idleTimeoutMs must be a positive integer");
  }
  normalizeGameProcessNames(gameProcessNames);
  for (const [name, value] of [["onUnload", onUnload], ["readVram", readVram], ["startWatch", startWatch]]) {
    if (typeof value !== "function") throw new TypeError(`${name} must be a function`);
  }
  const emit = createOpsEmitter(opsLog);

  let loaded = false;
  let gameActive = false;
  let baselineVramMb = null;
  let loadedVramMb = null;
  let lastUnloadReason = null;
  let lastVramAfterMb = null;
  let lastError = null;
  let closed = false;
  let idleTimer = null;
  let inFlightUnload = null;
  let unloadEpoch = 0;
  let watcher = null;
  let baselinePromise = null;
  let closePromise = null;

  function clearIdleTimer() {
    if (!idleTimer) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  function armIdleTimer() {
    clearIdleTimer();
    if (closed || !loaded) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      safeUnload("idle_timeout");
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  async function readUsedMb() {
    const value = await readVram();
    const usedMb = typeof value === "number" ? value : value?.usedMb;
    if (!Number.isFinite(usedMb) || usedMb < 0) throw new GpuUnavailableError("readVram returned an invalid VRAM value");
    return usedMb;
  }

  async function captureBaseline() {
    try {
      baselineVramMb = await readUsedMb();
      emit("gpu_baseline", { baselineVramMb });
      return baselineVramMb;
    } catch (error) {
      const failure = failureRecord(error);
      lastError = { ...failure, event: "gpu_vram_read_failed", phase: "baseline" };
      emit("gpu_vram_read_failed", { ...failure, phase: "baseline" });
      return null;
    }
  }

  function handleWatchState(state) {
    if (closed) return;
    gameActive = state.active;
    if (state.active && loaded) safeUnload("game_active");
  }

  function handleWatchError(error) {
    if (closed) return;
    const failure = wmiFailureRecord(error);
    lastError = { ...failure, event: "wmi_query_failed", phase: "watch" };
    emit("wmi_query_failed", { ...failure, phase: "watch" });
  }

  function safeUnload(reason) {
    void unload(reason).catch((error) => {
      const failure = failureRecord(error);
      lastError = { ...failure, event: "gpu_unload_failed", reason };
      emit("gpu_unload_failed", { ...failure, reason });
    });
  }

  async function unload(reason) {
    if (closed) return { ok: false, reason, skipped: "closed" };
    if (inFlightUnload) return inFlightUnload;
    if (!loaded) return { ok: true, reason, skipped: "not_loaded" };

    loaded = false;
    clearIdleTimer();
    unloadEpoch += 1;
    inFlightUnload = (async () => {
      let unloadFailure = null;
      try {
        await onUnload(reason);
      } catch (error) {
        unloadFailure = failureRecord(error);
      }
      let vramAfterMb = null;
      let vramFailure = null;
      try {
        vramAfterMb = await readUsedMb();
      } catch (error) {
        vramFailure = failureRecord(error);
      }
      if (unloadFailure) {
        loaded = true;
        lastError = { ...unloadFailure, event: "gpu_unload_failed", reason };
        emit("gpu_unload_failed", { ...unloadFailure, reason });
        if (!gameActive) armIdleTimer();
      } else {
        lastUnloadReason = reason;
        lastVramAfterMb = vramAfterMb;
        emit(`gpu_unloaded: ${reason}`, {
          reason, ok: true, vramAfterMb, baselineVramMb,
          ...(vramFailure ? { vramError: vramFailure } : {}),
        });
      }
      return { ok: unloadFailure === null, reason, vramAfterMb, unloadError: unloadFailure, vramError: vramFailure };
    })();
    try {
      return await inFlightUnload;
    } finally {
      inFlightUnload = null;
    }
  }

  async function start() {
    if (closed) throw new Error("GPU resource guard is closed");
    await baselinePromise;
    return getState();
  }

  async function markLoaded() {
    if (closed) throw new Error("GPU resource guard is closed");
    await baselinePromise;
    loaded = true;
    try {
      loadedVramMb = await readUsedMb();
      emit("gpu_loaded", { vramBeforeMb: loadedVramMb, baselineVramMb });
    } catch (error) {
      const failure = failureRecord(error);
      lastError = { ...failure, event: "gpu_vram_read_failed", phase: "loaded" };
      emit("gpu_vram_read_failed", { ...failure, phase: "loaded" });
    }
    if (gameActive) await unload("game_active");
    else armIdleTimer();
    return getState();
  }

  function markActivity() {
    if (!closed && loaded) armIdleTimer();
    return getState();
  }

  async function ensureCanLoad() {
    if (closed) throw new Error("GPU resource guard is closed");
    await baselinePromise;

    let checked;
    let checkFailure = null;
    for (;;) {
      if (closed) throw new Error("GPU resource guard is closed");
      // A reload may only be authorized once every unload has released GPU memory;
      // otherwise gpu_reloaded is reported while CUDA memory is still freeing.
      // unload() records its own failure; this gate only needs each release to settle.
      while (inFlightUnload) await Promise.allSettled([inFlightUnload]);
      if (closed) throw new Error("GPU resource guard is closed");

      const epochBefore = unloadEpoch;
      const loadedBefore = loaded;
      try {
        checked = await watcher.checkNow();
        checkFailure = null;
      } catch (error) {
        checkFailure = error;
      }
      if (closed) throw new Error("GPU resource guard is closed");
      // An unload can start (idle_timeout, or a game_active transition) while checkNow()
      // is awaiting; its answer is stale then, so settle the unload and query WMI again.
      if (inFlightUnload || unloadEpoch !== epochBefore || loaded !== loadedBefore) continue;
      break;
    }

    if (checkFailure) {
      const failure = wmiFailureRecord(checkFailure);
      lastError = { ...failure, event: "wmi_query_failed", phase: "ensure" };
      emit("wmi_query_failed", { ...failure, phase: "ensure" });
      if (loaded) {
        armIdleTimer();
        return { allowed: true, reloaded: false, event: "gpu_ready", warning: { code: failure.code, notice: failure.notice } };
      }
      emit("gpu_reload_blocked: wmi_query_failed", {
        code: "WMI_QUERY_FAILED", reason: RELOAD_BLOCKED_WMI, notice: WMI_UNKNOWN_NOTICE,
      });
      return {
        allowed: false, code: "WMI_QUERY_FAILED", reason: RELOAD_BLOCKED_WMI,
        notice: WMI_UNKNOWN_NOTICE, error: failure,
      };
    }

    gameActive = checked.active;
    if (gameActive) {
      if (loaded) await unload("game_active");
      emit("gpu_reload_blocked: game_active", {
        code: "GPU_BUSY_GAME_ACTIVE", reason: RELOAD_BLOCKED_GAME,
        notice: GAME_ACTIVE_NOTICE, matched: checked.matched,
      });
      return {
        allowed: false, code: "GPU_BUSY_GAME_ACTIVE", reason: RELOAD_BLOCKED_GAME,
        notice: GAME_ACTIVE_NOTICE, matched: checked.matched,
      };
    }

    const wasLoaded = loaded;
    if (!wasLoaded) {
      loaded = true;
      loadedVramMb = null;
      emit("gpu_reloaded", { baselineVramMb, after: lastUnloadReason });
    }
    armIdleTimer();
    return { allowed: true, reloaded: !wasLoaded, event: wasLoaded ? "gpu_ready" : "gpu_reloaded" };
  }

  function getState() {
    return {
      loaded, gameActive, baselineVramMb, loadedVramMb,
      lastUnloadReason, lastVramAfterMb, idleTimeoutMs,
      started: watcher !== null, closed, lastError,
    };
  }

  function close() {
    if (!closePromise) closePromise = doClose();
    return closePromise;
  }

  async function doClose() {
    closed = true;
    clearIdleTimer();
    await Promise.allSettled([baselinePromise, inFlightUnload].filter(Boolean));
    await watcher.close();
    emit("gpu_guard_closed", { baselineVramMb, lastUnloadReason });
  }

  watcher = startWatch({ gameProcessNames, pollIntervalMs, onState: handleWatchState, onError: handleWatchError });
  if (!watcher || typeof watcher.checkNow !== "function" || typeof watcher.close !== "function") {
    throw new TypeError("startWatch must return a watcher with checkNow() and close()");
  }
  baselinePromise = captureBaseline();

  return {
    start, close, getState, markLoaded, markActivity,
    ensureCanLoad, beforeInference: ensureCanLoad,
  };
}
