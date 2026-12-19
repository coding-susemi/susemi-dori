export const SPEECH_DRAIN_DEFAULTS = Object.freeze({
  startGraceMs: 2_000,
  drainTimeoutMs: 15_000,
});

function finiteNonNegative(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative finite number`);
  }
  return value;
}

function finitePositive(value, name) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive finite number`);
  }
  return value;
}

/** Parse and freeze sequential speech-drain configuration at the boundary. */
export function normalizeSpeechDrainConfig(input) {
  if (input === undefined || input === null || input === false) {
    return Object.freeze({ ...SPEECH_DRAIN_DEFAULTS, enabled: false });
  }
  if (input === true) {
    return Object.freeze({ ...SPEECH_DRAIN_DEFAULTS, enabled: true });
  }
  if (typeof input !== "object") throw new TypeError("speechDrain must be a boolean or config object");
  const enabled = input.enabled !== false;
  const startGraceMs = input.startGraceMs === undefined
    ? SPEECH_DRAIN_DEFAULTS.startGraceMs
    : finiteNonNegative(input.startGraceMs, "speechDrain.startGraceMs");
  const drainTimeoutMs = input.drainTimeoutMs === undefined
    ? SPEECH_DRAIN_DEFAULTS.drainTimeoutMs
    : finitePositive(input.drainTimeoutMs, "speechDrain.drainTimeoutMs");
  return Object.freeze({ enabled, startGraceMs, drainTimeoutMs });
}

/**
 * Coordinates queued spoken announcements (e.g. a queued job's "running" status) against the
 * active playback generation so a new status frame does not overwrite a completed answer before
 * `playbackDrained`.
 *
 * Guarantees:
 * - If playback is active, waits for `playbackDrained` (or `bargeIn` / `close` / bounded timeout).
 * - If a completed answer was just appended and playback has not started yet, waits up to
 *   `startGraceMs` (when enabled or after playback has been observed in the call) for
 *   `playbackStarted`, then waits for `playbackDrained` within the same `drainTimeoutMs` budget.
 * - Never hangs or leaks timers: every waiter has a bounded timeout and settles on close().
 */
export function createSpeechDrainQueue({ clock, config: rawConfig } = {}) {
  if (clock === null || typeof clock !== "object"
    || typeof clock.now !== "function"
    || typeof clock.setTimeout !== "function"
    || typeof clock.clearTimeout !== "function") {
    throw new TypeError("createSpeechDrainQueue requires a clock with now/setTimeout/clearTimeout");
  }
  const config = normalizeSpeechDrainConfig(rawConfig);
  const waiters = new Set();
  let playbackActive = false;
  let activeGen = null;
  let hasObservedPlayback = false;
  let lastDrainedAt = null;
  let lastBargeInAt = null;
  let closed = false;
  const stats = {
    waits: 0,
    drained: 0,
    bargeIns: 0,
    timeouts: 0,
    noPlaybackStarted: 0,
    alreadyDrained: 0,
    closed: 0,
    reconnectResets: 0,
  };

  function settleWaiter(waiter, result) {
    if (!waiters.delete(waiter)) return;
    if (waiter.startTimer !== null) clock.clearTimeout(waiter.startTimer);
    if (waiter.drainTimer !== null) clock.clearTimeout(waiter.drainTimer);
    waiter.startTimer = null;
    waiter.drainTimer = null;
    waiter.resolve(result);
  }

  function notePlaybackStarted(gen) {
    if (closed) return;
    playbackActive = true;
    activeGen = gen ?? activeGen;
    hasObservedPlayback = true;
    for (const waiter of waiters) {
      if (waiter.phase !== "start_grace") continue;
      if (waiter.startTimer !== null) {
        clock.clearTimeout(waiter.startTimer);
        waiter.startTimer = null;
      }
      waiter.phase = "draining";
      waiter.targetGen = activeGen;
    }
  }

  function notePlaybackDrained(gen) {
    if (gen !== undefined && gen !== null && activeGen !== null && gen !== activeGen) {
      return false;
    }
    const drainedGen = activeGen ?? gen ?? null;
    playbackActive = false;
    activeGen = null;
    lastDrainedAt = clock.now();
    for (const waiter of [...waiters]) {
      if (waiter.phase !== "draining") continue;
      stats.drained += 1;
      settleWaiter(waiter, { waited: true, reason: "drained", gen: drainedGen });
    }
    return true;
  }

  function noteBargeIn(gen) {
    const cutGen = gen ?? activeGen ?? null;
    playbackActive = false;
    activeGen = null;
    lastBargeInAt = clock.now();
    for (const waiter of [...waiters]) {
      stats.bargeIns += 1;
      settleWaiter(waiter, { waited: true, reason: "barge_in", gen: cutGen });
    }
  }

  function waitForDrain({ expectPlayback = false, completedAt = null } = {}) {
    if (closed) return Promise.resolve({ waited: false, reason: "closed", gen: null });
    if (playbackActive) {
      stats.waits += 1;
      return new Promise((resolve) => {
        const waiter = {
          phase: "draining",
          targetGen: activeGen,
          startTimer: null,
          drainTimer: null,
          resolve,
        };
        waiter.drainTimer = clock.setTimeout(() => {
          stats.timeouts += 1;
          settleWaiter(waiter, { waited: true, reason: "timeout", gen: waiter.targetGen });
        }, config.drainTimeoutMs);
        waiters.add(waiter);
      });
    }
    if (expectPlayback && (config.enabled || hasObservedPlayback) && config.startGraceMs > 0) {
      if (completedAt !== null) {
        if ((lastDrainedAt !== null && lastDrainedAt >= completedAt)
          || (lastBargeInAt !== null && lastBargeInAt >= completedAt)) {
          stats.alreadyDrained += 1;
          return Promise.resolve({ waited: false, reason: "already_drained", gen: null });
        }
      }
      const elapsed = completedAt !== null ? Math.max(0, clock.now() - completedAt) : 0;
      const graceMs = Math.min(Math.max(0, config.startGraceMs - elapsed), config.drainTimeoutMs);
      if (graceMs <= 0) {
        stats.noPlaybackStarted += 1;
        return Promise.resolve({ waited: false, reason: "no_playback_started", gen: null });
      }
      stats.waits += 1;
      return new Promise((resolve) => {
        const waiter = {
          phase: "start_grace",
          targetGen: null,
          startTimer: null,
          drainTimer: null,
          resolve,
        };
        waiter.drainTimer = clock.setTimeout(() => {
          stats.timeouts += 1;
          settleWaiter(waiter, { waited: true, reason: "timeout", gen: waiter.targetGen });
        }, config.drainTimeoutMs);
        waiter.startTimer = clock.setTimeout(() => {
          if (waiter.phase !== "start_grace") return;
          stats.noPlaybackStarted += 1;
          settleWaiter(waiter, { waited: true, reason: "no_playback_started", gen: null });
        }, graceMs);
        waiters.add(waiter);
      });
    }
    return Promise.resolve({ waited: false, reason: "idle", gen: null });
  }

  /** Settle in-flight waits for a transport reconnect without closing the queue. */
  function resetPlayback() {
    const cutGen = activeGen;
    playbackActive = false;
    activeGen = null;
    stats.reconnectResets += 1;
    for (const waiter of [...waiters]) {
      settleWaiter(waiter, { waited: true, reason: "reconnecting", gen: cutGen });
    }
  }

  function close() {
    closed = true;
    playbackActive = false;
    activeGen = null;
    for (const waiter of [...waiters]) {
      stats.closed += 1;
      settleWaiter(waiter, { waited: true, reason: "closed", gen: null });
    }
  }

  function snapshot() {
    return {
      config,
      playbackActive,
      activeGen,
      hasObservedPlayback,
      pendingWaiters: waiters.size,
      stats: { ...stats },
    };
  }

  return {
    config,
    notePlaybackStarted,
    notePlaybackDrained,
    noteBargeIn,
    resetPlayback,
    waitForDrain,
    close,
    snapshot,
  };
}
