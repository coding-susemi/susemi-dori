// Stage timing, the append-only ops log, and evidence JSON writing for the roundtrip harness.
// The e2e CLI must be able to refuse a home-channel confirmation before the Discord stack is
// loaded, so these writers stay on node builtins instead of importing the receive artifacts.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const OUT_DIR = fileURLToPath(new URL('./out/', import.meta.url));

export function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

export function writeEvidenceJson(path, value) {
  const target = resolve(path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return target;
}

/** Sequential wall-clock stages; `elapsedMs` is only meaningful for stages recorded once. */
export function createTimeline({ now = Date.now } = {}) {
  const startedAtMs = now();
  const stages = [];
  function record(name, startMs, status) {
    const endMs = now();
    stages.push({ name, startOffsetMs: startMs - startedAtMs, durationMs: endMs - startMs, status });
    return endMs;
  }
  return {
    startedAtMs,
    async measure(name, work) {
      const startMs = now();
      try {
        const value = await work();
        record(name, startMs, 'ok');
        return value;
      } catch (error) {
        record(name, startMs, 'error');
        throw error;
      }
    },
    elapsedMs(name) {
      return stages.reduce((total, stage) => (stage.name === name ? total + stage.durationMs : total), 0);
    },
    totalMs() {
      return stages.reduce((end, stage) => Math.max(end, stage.startOffsetMs + stage.durationMs), 0);
    },
    snapshot() {
      return stages.map((stage) => ({ ...stage }));
    },
  };
}

/** Owner-confirm waiting is excluded from the processing budget; it is not pipeline latency. */
export function buildTimings(timeline) {
  const totalMs = timeline.totalMs();
  const ownerConfirmWaitMs = timeline.elapsedMs('owner-confirm');
  return {
    stages: timeline.snapshot(),
    totalMs,
    ownerConfirmWaitMs,
    totalElapsedExcludingOwnerConfirmMs: Math.max(0, totalMs - ownerConfirmWaitMs),
  };
}

export function createOpsLog({ paths = [], echo = console, now = () => new Date() } = {}) {
  const targets = paths.filter((path) => typeof path === 'string' && path.length > 0).map((path) => resolve(path));
  for (const target of targets) mkdirSync(dirname(target), { recursive: true });
  const append = (line) => {
    for (const target of targets) appendFileSync(target, `${line}\n`, 'utf8');
  };
  return {
    targets,
    line(message) {
      echo.log(message);
      append(`${now().toISOString()} ${message}`);
    },
    fail(message) {
      echo.error(message);
      append(`${now().toISOString()} ${message}`);
    },
    /** Raw original bytes for an injected failure; no timestamp prefixes the recorded code. */
    raw(message) {
      append(String(message));
    },
  };
}
