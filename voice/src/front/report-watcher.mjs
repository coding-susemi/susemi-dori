/**
 * Proactive voice announcement NDJSON writer & tail watcher.
 * Pure ESM so both the Dori body (eval) and the voice front share one append/watch contract.
 */
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync, watch as fsWatch, writeSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const DEFAULT_ANNOUNCE_POLL_MS = 1_000;
export const ANNOUNCEMENT_KINDS = Object.freeze(["periodic_report", "completion_report"]);

const MAX_PENDING_BYTES = 256 * 1024;
const MAX_SEEN_IDS = 512;

function requireText(value, name) {
  if (typeof value !== "string" || value.trim() === "") throw new TypeError(`${name} must be a non-empty string`);
  return value.trim();
}

const normalizeKind = (kind) => (typeof kind === "string" && kind.trim() !== "" ? kind.trim() : "periodic_report");
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Resolve the default voice announcement queue path without hardcoding a user profile. */
export function defaultReportAnnouncePath(env = process.env, { home = homedir() } = {}) {
  const fromEnv = typeof env?.SUSEMI_VOICE_ANNOUNCE_FILE === "string" ? env.SUSEMI_VOICE_ANNOUNCE_FILE.trim() : "";
  return fromEnv !== "" ? resolve(fromEnv) : join(resolve(home), ".dori", "state", "voice-announcements.jsonl");
}

/** Atomically append one NDJSON announcement record; creates parent directories if needed. */
export function appendVoiceAnnouncement(filePath, { kind, text, id, ts } = {}) {
  const target = resolve(requireText(filePath, "filePath"));
  const entry = {
    id: typeof id === "string" && id.trim() !== "" ? id.trim() : randomUUID(),
    ts: ts !== undefined && ts !== null ? ts : new Date().toISOString(),
    kind: normalizeKind(kind),
    text: requireText(text, "text"),
  };
  mkdirSync(dirname(target), { recursive: true });
  const payload = Buffer.from(`${JSON.stringify(entry)}\n`, "utf8");
  const fd = openSync(target, "a");
  try {
    writeSync(fd, payload, 0, payload.length);
  } finally {
    closeSync(fd);
  }
  return entry;
}

/**
 * Tail an NDJSON announcement file from its initial byte offset (baseline skip),
 * delivering newly appended valid records to `onAnnouncement({ id, ts, kind, text })`.
 */
export function createReportAnnounceWatcher({
  filePath,
  onAnnouncement,
  pollIntervalMs = DEFAULT_ANNOUNCE_POLL_MS,
  onError = null,
  watch = true,
} = {}) {
  const target = resolve(requireText(filePath, "filePath"));
  if (typeof onAnnouncement !== "function") throw new TypeError("onAnnouncement must be a function");
  if (typeof pollIntervalMs !== "number" || !Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new RangeError("pollIntervalMs must be a positive finite number");
  }
  const targetDir = dirname(target);
  const targetBase = basename(target).toLowerCase();

  let offset = 0;
  let lastIno = null;
  let pendingBytes = Buffer.alloc(0);
  let stopped = false;
  let timer = null;
  let fsWatcher = null;
  let deliveredCount = 0;
  let errorCount = 0;
  let seq = 0;
  let dispatchChain = Promise.resolve();
  const seenIds = new Set();

  function reportError(error) {
    errorCount += 1;
    if (typeof onError !== "function") return;
    try { onError(error); } catch { /* onError must never crash the watcher */ }
  }

  function rememberId(id) {
    if (seenIds.has(id)) return false;
    if (seenIds.size >= MAX_SEEN_IDS) seenIds.delete(seenIds.values().next().value);
    seenIds.add(id);
    return true;
  }

  function closeFsWatcher() {
    if (fsWatcher === null) return;
    const handle = fsWatcher;
    fsWatcher = null;
    try { handle.close(); } catch { /* close is idempotent */ }
  }

  function ensureFsWatcher() {
    if (!watch || stopped || fsWatcher !== null || !existsSync(targetDir)) return;
    try {
      fsWatcher = fsWatch(targetDir, { persistent: false }, (_eventType, filename) => {
        if (stopped) return;
        if (filename && String(filename).toLowerCase() !== targetBase) return;
        void poll();
      });
      fsWatcher.on("error", (error) => { closeFsWatcher(); reportError(error); });
    } catch (error) {
      closeFsWatcher();
      if (error?.code !== "ENOENT") reportError(error);
    }
  }

  function parseLine(line) {
    const trimmed = line.trim();
    if (trimmed === "") return null;
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch (error) { reportError(error); return null; }
    if (!isPlainObject(parsed) || typeof parsed.text !== "string" || parsed.text.trim() === "") {
      reportError(new TypeError("report announcement line must be a JSON object with non-empty text"));
      return null;
    }
    const explicitId = typeof parsed.id === "string" && parsed.id.trim() !== "" ? parsed.id.trim() : null;
    if (explicitId !== null && !rememberId(explicitId)) return null;
    seq += 1;
    return {
      id: explicitId ?? `report-${seq}`,
      ts: parsed.ts ?? null,
      kind: normalizeKind(parsed.kind),
      text: parsed.text.trim(),
    };
  }

  function readNewEntries() {
    if (stopped) return [];
    let st;
    try {
      st = statSync(target, { bigint: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        if (offset > 0 || lastIno !== null) { offset = 0; lastIno = null; pendingBytes = Buffer.alloc(0); }
        return [];
      }
      reportError(error);
      return [];
    }
    if (!st.isFile()) return [];
    const size = Number(st.size);
    const rotated = lastIno !== null && st.ino !== 0n && st.ino !== lastIno;
    if (rotated || size < offset) { offset = 0; pendingBytes = Buffer.alloc(0); }
    lastIno = st.ino;
    if (size <= offset) return [];

    const toRead = size - offset;
    const chunk = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    const fd = openSync(target, "r");
    try { bytesRead = readSync(fd, chunk, 0, toRead, offset); } finally { closeSync(fd); }
    offset += bytesRead;
    if (bytesRead <= 0) return [];

    const combined = pendingBytes.length > 0
      ? Buffer.concat([pendingBytes, chunk.subarray(0, bytesRead)])
      : chunk.subarray(0, bytesRead);
    const entries = [];
    let start = 0;
    for (let i = 0; i < combined.length; i += 1) {
      if (combined[i] !== 0x0a) continue;
      const lineEnd = i > start && combined[i - 1] === 0x0d ? i - 1 : i;
      const entry = parseLine(combined.subarray(start, lineEnd).toString("utf8"));
      if (entry !== null) entries.push(entry);
      start = i + 1;
    }
    const remainder = combined.subarray(start);
    if (remainder.length > MAX_PENDING_BYTES) {
      pendingBytes = Buffer.alloc(0);
      reportError(new RangeError("report announcement line exceeded max pending buffer"));
    } else {
      pendingBytes = remainder.length > 0 ? Buffer.from(remainder) : Buffer.alloc(0);
    }
    return entries;
  }

  function poll() {
    if (stopped) return dispatchChain;
    ensureFsWatcher();
    let entries = [];
    try { entries = readNewEntries(); } catch (error) { reportError(error); }
    for (const entry of entries) {
      dispatchChain = dispatchChain.then(async () => {
        if (stopped) return;
        deliveredCount += 1;
        await onAnnouncement(entry);
      }).catch((error) => { reportError(error); });
    }
    return dispatchChain;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (timer !== null) { clearInterval(timer); timer = null; }
    closeFsWatcher();
    pendingBytes = Buffer.alloc(0);
  }

  try {
    const st = statSync(target, { bigint: true });
    if (st.isFile()) { offset = Number(st.size); lastIno = st.ino; }
  } catch (error) {
    if (error?.code !== "ENOENT") reportError(error);
  }
  ensureFsWatcher();
  timer = setInterval(() => { void poll(); }, pollIntervalMs);
  timer.unref?.();

  return {
    poll,
    stop,
    snapshot: () => ({ stopped, filePath: target, offset, deliveredCount, errorCount, hasTimer: timer !== null, hasWatcher: fsWatcher !== null }),
  };
}
