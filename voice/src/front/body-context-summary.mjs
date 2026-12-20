// Bounded, fail-open read-only startup body context snapshot loader for GPT Live.
// Reads recent turns via `get_entries({ tail })` (and optional explicit `work-queue.json`),
// sanitizes secrets/URLs/paths through `redactSecrets` + `sanitizeForSpeech`, and clips to a brief.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { PREFACE_NEW, PREFACE_REDIRECT } from "../adapters/body-endpoint/prefaces.mjs";
import { hasSecret, sanitizeForSpeech } from "../adapters/body-mcp/speakable.mjs";

export const BODY_CONTEXT_DEFAULTS = Object.freeze({
  tail: 120, timeoutMs: 2_000, maxChars: 700, maxTurnChars: 160, maxTurns: 6, maxQueueTitles: 4, maxQueueTitleChars: 80,
});

const HEADER = "최근 본체 대화·작업 요약 (참고용, 최신 상태가 불확실하면 본체에 위임해 확인한다):";
const CANNED_NOTICES = new Set(["나머지는 화면에서 봐 줘", "자세한 건 화면에 적어 뒀어", "비밀값처럼 보이는 내용은 읽지 않았어"]);
const ACTIVE_STATUSES = new Set(["active", "running", "in_progress", "in-progress", "queued", "pending", "waiting", "working"]);
const SKIP_STOP_REASONS = new Set(["error", "aborted", "toolUse"]);
const XML_SCAFFOLD_RE = /<(?:system-reminder|ultrawork-mode|environment_context|recalled-memory|omo-senpi-task)\b[^>]*>[\s\S]*?<\/(?:system-reminder|ultrawork-mode|environment_context|recalled-memory|omo-senpi-task)>/giu;
const CODE_RE = /(?:```|~~~)[\s\S]*?(?:```|~~~|$)|`[^`\n]*`/gu;
const URL_RE = /(?:[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)\]},;]+|\bwww\.[^\s"'`<>)\]},;]+)/giu;
const PATH_RE = /(?:\b[A-Za-z]:[\\/][^\s"'`<>|)\]},;]+|(?:^|(?<=[\s("'\[{:=,]))(?:\\\\[^\\\s"'`<>|]+\\[^\s"'`<>|)\]},;]+|[A-Za-z0-9._-]+\\[A-Za-z0-9._\\-]+|(?:~\/|\.\.?\/|\/[A-Za-z0-9._-])[^\s"'`<>|)\]},;]*|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){2,}|[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}\b))/gu;
const LEAK_GUARD_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.|[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|(?:^|[\s("'\[{:=,])(?:~\/|\.\.?\/|\/[A-Za-z0-9._-]))/iu;
const REDACTED_MARKER_RE = /(?:\b(?:token|api[_ -]?key|password|secret)|비밀번호)\s*=\s*\[REDACTED\]|\bBearer\s+\[REDACTED\]|\bsk-\[REDACTED\]|\[REDACTED-TOKEN\]|\[REDACTED\]/giu;
const OPAQUE_RUN_RE = /[A-Za-z0-9+/=_-]{32,}/gu;
const PREFIXED_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|AIza[A-Za-z0-9_-]{16,})/gu;
const STANDALONE_TOKEN_RE = /^(?:mfa\.[A-Za-z0-9_-]{10,}|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{16,})$/u;

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

function looksLikeDiscordToken(word) {
  const parts = word.split(".");
  const ok = (part, min) => part.length >= min && /^[A-Za-z0-9_-]+$/u.test(part);
  return parts.length === 3 && ok(parts[0], 6) && ok(parts[1], 6) && ok(parts[2], 20);
}

/** Redacts credentials for logs and context scrubbing; preserves ops-log markers. */
export function redactSecrets(value) {
  const withTokens = String(value ?? "")
    .split(/\s+/u)
    .map((word) => {
      const stripped = word.replace(/^[^\w.-]+|[^\w.-]+$/gu, "");
      return looksLikeDiscordToken(stripped) || STANDALONE_TOKEN_RE.test(stripped)
        ? word.replace(stripped, "[REDACTED-TOKEN]")
        : word;
    })
    .join(" ");
  return withTokens
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/gu, "sk-[REDACTED]")
    .replace(PREFIXED_TOKEN_RE, "[REDACTED-TOKEN]")
    .replace(/(?:\b(?:token|api[_ -]?key|password|secret)|비밀번호)\s*[=:]\s*\S+/giu, (m) => `${m.split(/\s*[=:]\s*/u, 1)[0]}=[REDACTED]`);
}

function stripVoicePrefaces(text) {
  let out = text;
  for (const preface of [PREFACE_NEW, PREFACE_REDIRECT]) {
    if (out.startsWith(preface)) out = out.slice(preface.length);
  }
  return out.replace(/^\s*\[음성(?:·[^\]]+)?\][^\n]*\n?/u, "").trim();
}

function clipText(text, maxChars) {
  if (text.length <= maxChars) return text;
  return maxChars <= 1 ? text.slice(0, Math.max(0, maxChars)) : `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Strips secrets, URLs, file paths, code blocks, and tool scaffolding for voice context. */
export function sanitizeContextSegment(text, { maxChars = BODY_CONTEXT_DEFAULTS.maxTurnChars, maxSentences = 3 } = {}) {
  if (typeof text !== "string" || text.trim() === "") return "";
  const stripped = stripVoicePrefaces(text.normalize("NFC").replace(XML_SCAFFOLD_RE, " ")).replace(CODE_RE, " ");
  const scrubbedLines = stripped
    .split(/\r\n?|\n/u)
    .filter((line) => !/^\s*(?:상황판\s*:|\|)/u.test(line))
    .map((line) => redactSecrets(line).replace(REDACTED_MARKER_RE, " ").replace(URL_RE, " ").replace(PATH_RE, " ").replace(OPAQUE_RUN_RE, " ").replace(/\s+/gu, " ").trim())
    .filter(Boolean);
  if (scrubbedLines.length === 0) return "";
  const { sentences } = sanitizeForSpeech(scrubbedLines.join("\n"), { maxSentences, screenAvailable: false });
  const safe = sentences.filter((s) => !CANNED_NOTICES.has(s) && !hasSecret(s) && !LEAK_GUARD_RE.test(s)).join(" ").replace(/\s+/gu, " ").trim();
  return safe === "" || !/[\p{L}\p{N}]/u.test(safe) ? "" : clipText(safe, maxChars);
}

function rawMessageText(message) {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((b) => isRecord(b) && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return typeof message.text === "string" ? message.text : "";
}

/** Extracts clean recent user and terminal assistant turns; drops tool traces and failures. */
export function extractRecentTurns(entries, options = {}) {
  if (!Array.isArray(entries)) return [];
  const maxTurns = options.maxTurns ?? BODY_CONTEXT_DEFAULTS.maxTurns;
  const maxTurnChars = options.maxTurnChars ?? BODY_CONTEXT_DEFAULTS.maxTurnChars;
  const turns = [];
  for (const entry of entries) {
    if (!isRecord(entry) || entry.type === "custom") continue;
    if (entry.type === "custom_message") {
      if (entry.customType !== "session_control_delivery") continue;
      const voiceText = sanitizeContextSegment(rawMessageText(entry), { maxChars: maxTurnChars });
      if (voiceText !== "") turns.push({ role: "user", text: voiceText });
      continue;
    }
    const message = entry.type === "message" && isRecord(entry.message)
      ? entry.message
      : (entry.type === undefined && typeof entry.role === "string" ? entry : null);
    if (message === null || (message.role !== "user" && message.role !== "assistant")) continue;
    if (message.role === "assistant") {
      if (typeof message.stopReason === "string" && SKIP_STOP_REASONS.has(message.stopReason)) continue;
      if (Array.isArray(message.content) && message.content.some((b) => isRecord(b) && (b.type === "toolCall" || b.type === "tool_use" || b.type === "toolResult"))) continue;
    }
    const text = sanitizeContextSegment(rawMessageText(message), { maxChars: maxTurnChars });
    if (text !== "") turns.push({ role: message.role, text });
  }
  return maxTurns > 0 ? turns.slice(-maxTurns) : [];
}

/** Extracts active, sanitized, non-sensitive lane titles from a parsed work-queue JSON value. */
export function extractActiveWorkQueueTitles(raw, options = {}) {
  const maxQueueTitles = options.maxQueueTitles ?? BODY_CONTEXT_DEFAULTS.maxQueueTitles;
  const maxQueueTitleChars = options.maxQueueTitleChars ?? BODY_CONTEXT_DEFAULTS.maxQueueTitleChars;
  const list = Array.isArray(raw) ? raw : (isRecord(raw) ? (raw.items ?? raw.lanes ?? raw.jobs ?? raw.tasks ?? raw.queue) : null);
  if (!Array.isArray(list)) return [];
  const titles = [];
  const seen = new Set();
  for (const item of list) {
    if (!isRecord(item)) continue;
    const status = typeof item.status === "string" ? item.status.trim().toLowerCase() : "";
    if (!ACTIVE_STATUSES.has(status)) continue;
    const candidate = item.title ?? item.label ?? item.summary ?? item.name ?? item.key;
    const clean = sanitizeContextSegment(typeof candidate === "string" ? candidate : "", { maxChars: maxQueueTitleChars });
    if (clean === "" || seen.has(clean)) continue;
    seen.add(clean);
    titles.push(clean);
    if (titles.length >= maxQueueTitles) break;
  }
  if (titles.length < maxQueueTitles && isRecord(raw) && Array.isArray(raw.deferredMemos)) {
    for (const memo of raw.deferredMemos) {
      if (!isRecord(memo)) continue;
      const status = typeof memo.status === "string" ? memo.status.trim().toLowerCase() : "";
      if (status === "completed" || status === "confirmed_and_launched" || status === "cancelled" || status === "dropped") continue;
      const candidate = memo.summary ?? memo.title ?? memo.key;
      const clean = sanitizeContextSegment(typeof candidate === "string" ? candidate : "", { maxChars: maxQueueTitleChars });
      if (clean === "" || seen.has(clean)) continue;
      seen.add(clean);
      titles.push(clean);
      if (titles.length >= maxQueueTitles) break;
    }
  }
  return titles;
}

function readWorkQueueTitles(workQueuePath, readFile) {
  if (typeof workQueuePath !== "string" || workQueuePath.trim() === "") return [];
  try {
    return extractActiveWorkQueueTitles(JSON.parse(String(readFile(resolve(workQueuePath)) ?? "")));
  } catch {
    return [];
  }
}

/** Builds a compact Korean brief capped strictly at `maxChars`; returns null when empty. */
export function formatBodyContextSummary({
  entries = [],
  queueTitles = [],
  maxChars = BODY_CONTEXT_DEFAULTS.maxChars,
  maxTurns = BODY_CONTEXT_DEFAULTS.maxTurns,
  maxTurnChars = BODY_CONTEXT_DEFAULTS.maxTurnChars,
} = {}) {
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : BODY_CONTEXT_DEFAULTS.maxChars;
  const turns = extractRecentTurns(entries, { maxTurns, maxTurnChars });
  const lanes = Array.isArray(queueTitles)
    ? queueTitles.map((t) => sanitizeContextSegment(t, { maxChars: BODY_CONTEXT_DEFAULTS.maxQueueTitleChars })).filter(Boolean)
    : [];
  if (turns.length === 0 && lanes.length === 0) return null;

  const laneLine = lanes.length > 0 ? `- 진행 중 작업: ${lanes.join("; ")}` : null;
  let used = HEADER.length + (laneLine === null ? 0 : laneLine.length + 1);
  const selected = [];
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const prefix = turns[i].role === "user" ? "- 소유자: " : "- 본체: ";
    const line = `${prefix}${turns[i].text}`;
    if (used + line.length + 1 <= limit) {
      selected.unshift(line);
      used += line.length + 1;
    } else if (selected.length === 0 && laneLine === null) {
      const remaining = limit - HEADER.length - 1 - prefix.length;
      if (remaining > 4) selected.push(`${prefix}${clipText(turns[i].text, remaining)}`);
      break;
    }
  }
  const lines = [HEADER, ...selected];
  if (laneLine !== null) {
    const remaining = limit - lines.join("\n").length - 1;
    if (remaining > 12) lines.push(clipText(laneLine, remaining));
  }
  return lines.length === 1 ? null : clipText(lines.join("\n"), limit);
}

/** Merges static PiOMO background notes with an optional dynamic body context summary. */
export function combineVoiceContext(staticContext, dynamicContext) {
  const parts = [staticContext, dynamicContext].filter((p) => typeof p === "string" && p.trim() !== "").map((p) => p.trim());
  return parts.length === 0 ? null : parts.join("\n\n");
}

function safeCloseConnection(conn) {
  if (!isRecord(conn)) return;
  try { conn.close?.(); } catch { /* ignore */ }
  try { conn.client?.close?.(); } catch { /* ignore */ }
  try { conn.socket?.destroy?.(); } catch { /* ignore */ }
}

async function readEntriesBounded({ bodySession, connectBody, entryTail, limitMs }) {
  let settled = false;
  let timer = null;
  let activeConn = null;
  const fetchTask = (async () => {
    const conn = await connectBody({ bodySession, timeoutMs: limitMs });
    if (settled) { safeCloseConnection(conn); return { ok: false, status: "timeout" }; }
    activeConn = conn;
    try {
      const data = typeof conn?.client?.request === "function"
        ? await conn.client.request("get_entries", { tail: entryTail }, { timeoutMs: limitMs })
        : typeof conn?.entries === "function" ? await conn.entries({ tail: entryTail })
          : typeof conn?.getEntries === "function" ? await conn.getEntries({ tail: entryTail }) : null;
      if (data === null) return { ok: false, status: "bad_client" };
      if (!Array.isArray(data?.entries)) return { ok: false, status: "bad_response" };
      return { ok: true, status: "ok", entries: data.entries };
    } finally {
      safeCloseConnection(conn);
      if (activeConn === conn) activeConn = null;
    }
  })();
  const timeoutTask = new Promise((res) => { timer = setTimeout(() => res({ ok: false, status: "timeout" }), limitMs); });
  try {
    const outcome = await Promise.race([fetchTask.catch(() => ({ ok: false, status: "error" })), timeoutTask]);
    settled = true;
    if (activeConn !== null) { safeCloseConnection(activeConn); activeConn = null; }
    return outcome;
  } finally {
    settled = true;
    if (timer !== null) clearTimeout(timer);
    fetchTask.catch(() => {});
  }
}

/** Bounded, fail-open read-only startup context loader; never throws and never leaks sockets. */
export async function loadBodyContextSummary({
  bodySession = null, connectBody = null, enabled = true,
  tail = BODY_CONTEXT_DEFAULTS.tail, timeoutMs = BODY_CONTEXT_DEFAULTS.timeoutMs,
  maxChars = BODY_CONTEXT_DEFAULTS.maxChars, workQueuePath = null,
  readFile = (filePath) => readFileSync(filePath, "utf8"),
} = {}) {
  if (enabled === false) return { summary: null, status: "disabled", turnCount: 0, laneCount: 0, chars: 0 };
  const queueTitles = readWorkQueueTitles(workQueuePath, readFile);
  const limitMs = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : BODY_CONTEXT_DEFAULTS.timeoutMs;
  const entryTail = Number.isInteger(tail) && tail > 0 ? tail : BODY_CONTEXT_DEFAULTS.tail;
  let entries = [];
  let status = queueTitles.length > 0 ? "queue_only" : "no_body";
  if (typeof bodySession === "string" && bodySession.trim() !== "" && typeof connectBody === "function") {
    const outcome = await readEntriesBounded({ bodySession: bodySession.trim(), connectBody, entryTail, limitMs });
    status = outcome.status;
    if (outcome.ok) entries = outcome.entries;
  }
  const turns = extractRecentTurns(entries);
  const summary = formatBodyContextSummary({ entries, queueTitles, maxChars });
  return {
    summary,
    status: summary === null && status === "ok" ? "empty" : status,
    turnCount: turns.length,
    laneCount: queueTitles.length,
    chars: summary === null ? 0 : summary.length,
  };
}
