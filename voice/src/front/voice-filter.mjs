/**
 * Multi-lane voice output filter and progress coalescer (plan Todo 5).
 * Precedence: (1) [skip]/[silent]/[no-voice] suppress unconditionally;
 * (2) structural noise suppresses (tool source/lines, trace/debug/stack/diff, headers/dividers, >=4-line walls);
 * (3) for speak-eligible items, secrets beat 🔊 (canned SECRET_NOTICE if secret-only, bypassTypingMute:false);
 * (4) 🔊/[speak] force critical + bypass; (5) critical kinds/keywords speak; else routine.
 */
import { hasSecret, sanitizeForSpeech } from "../adapters/body-mcp/speakable.mjs";
import { redactSecrets } from "./body-context-summary.mjs";
import { REAL_CLOCK, SPEAKABLE_BYTES, splitSpeakable } from "./live-status.mjs";

export const SECRET_NOTICE = "비밀값처럼 보이는 내용은 읽지 않았어";
export const VOICE_FILTER_DEFAULTS = Object.freeze({
  enabled: false,
  coalesceWindowMs: 2_500,
  coalesceMaxDelayMs: 5_000,
  progressMinIntervalMs: 60_000,
  maxBytes: SPEAKABLE_BYTES,
});

const CRITICAL_KINDS = new Set([
  "completed", "completion_report", "failed", "blocker", "decision_required",
  "guard_refused", "outcome_unknown", "body_paused", "safety_fault",
]);
const URL_RE = /(?:[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)\]},;]+|\bwww\.[^\s"'`<>)\]},;]+)/giu;
const PATH_RE = /(?:\b[A-Za-z]:[\\/][^\s"'`<>|)\]},;]+|(?:^|(?<=[\s("'\[{:=,]))(?:\\\\[^\\\s"'`<>|]+\\[^\s"'`<>|)\]},;]+|[A-Za-z0-9._-]+\\[A-Za-z0-9._\\-]+|(?:~\/|\.\.?\/|\/[A-Za-z0-9._-])[^\s"'`<>|)\]},;]*|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){2,}|[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}\b))/gu;
const LEAK_GUARD_RE = /(?:[a-z][a-z0-9+.-]*:\/\/|\bwww\.|[A-Za-z]:[\\/]|\\\\[^\\\s]+\\|(?:^|[\s("'\[{:=,])(?:~\/|\.\.?\/|\/[A-Za-z0-9._-]))/iu;
const SKIP_MARKER_RE = /\[\s*(?:skip|silent|no-voice)\s*\]/iu;
const SPEAK_MARKER_RE = /🔊|\[\s*speak\s*\]/giu;
const XML_SCAFFOLD_RE = /<(?:system-reminder|ultrawork-mode|environment_context|recalled-memory|omo-senpi-task)\b[^>]*>[\s\S]*?<\/(?:system-reminder|ultrawork-mode|environment_context|recalled-memory|omo-senpi-task)>/giu;
const REDACTED_MARKER_RE = /(?:\b(?:token|api[_ -]?key|password|secret)|비밀번호)\s*[=:]\s*\[REDACTED\]|\bBearer\s+\[REDACTED\]|\bsk-\[REDACTED\]|\[REDACTED-TOKEN\]|\[REDACTED\]/giu;
const RESIDUAL_SECRET_RE = /(?:\b(?:token|api[_ -]?key|password|secret)|비밀번호)["']?\s*[:=]\s*["']?[^"'\s,}]+["']?|\bBearer\s+[A-Za-z0-9._~+/=-]+|\b(?:sk-|gh[pousr]_|xox[baprs]?-|AKIA|AIza)[A-Za-z0-9._~+/-]*|\bmfa\.[A-Za-z0-9_-]{10,}|[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{16,}|[A-Za-z0-9+/=_-]{32,}/giu;
const CRITICAL_KEYWORD_RE = /(?:막혔|막혀|막힘|블로커|차단됐|차단됨|실패했|실패함|오류가|에러가|중단됐|중단됨|멈췄|권한\s*필요|인증\s*필요|거부됐|거부됨|타임아웃|결정(?:이|\s*필요|\s*해)|선택(?:해|이\s*필요)|승인(?:해|이\s*필요)|확인(?:해\s*줘|\s*필요)|허가(?:해|\s*필요)|진행할까|할까요|어떻게\s*할까|답변\s*필요|질문(?:이\s*있|을\s*띄))/u;
const EMOJI_TOOL_LINE_RE = /^\s*(?:[\u{1F527}\u{1F528}\u{1F6E0}\u2699\u{1F50D}\u{1F50E}\u{1F4C2}\u{1F4C1}\u{1F4C4}\u{1F4DD}\u{1F4BB}\u{1F5A5}\u23F3\u231B\u{1F504}\u{1F501}\u{1F4E1}\u{1F9EA}\u{1F4E6}\u25B6\u25B8](?:\uFE0F)?\s)/u;
const TOOL_TRACE_LINE_RE = /\b(?:tool_call|toolCall|tool_use|tool_result)\b|^\s*\[(?:trace|debug|tool|log|verbose)\]/iu;
const PROMPT_NOISE_LINE_RE = /^\s*(?:system|developer|assistant)\s*:|^\s*\[(?:system|instruction|prompt)\]/iu;
const STACK_START_RE = /^\s*Traceback\s+\(most recent call last\)/u;
const STACK_FRAME_RE = /^\s*at\s+\S+\s+\(.*:\d+:\d+\)|^\s*at\s+.*:\d+:\d+\s*$|^\s*File\s+".+",\s+line\s+\d+|^\s*(?:Type|Reference|Syntax|Range)?Error:\s+\S+.*:\d+/u;
const DIFF_START_RE = /^(?:diff\s+--git\s+|index\s+[0-9a-f]{4,}\.\.[0-9a-f]{4,}|---\s+\S|\+\+\+\s+\S|@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@)/u;
const DIFF_BODY_RE = /^[+-][^\s+-]/u;
const HEADER_OR_DIVIDER_RE = /^\s*(?:#{1,6}\s|[-*_=\u2500-\u257F]{3,}\s*$)/u;
const HAS_WORD_RE = /[\p{L}\p{N}]/u;
const MAX_SEEN_IDS = 512;

const suppressed = (kind, source, reason, secretRedacted = false) => (
  { action: "suppress", speak: false, text: "", priority: "none", bypassTypingMute: false, kind, source, secretRedacted, reason }
);
const spoken = (text, meta) => (
  { action: "speak", speak: true, text, priority: meta.priority, bypassTypingMute: meta.bypassTypingMute, kind: meta.kind, source: meta.source, secretRedacted: meta.secretRedacted, reason: meta.reason }
);

function nonNegativeInt(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new RangeError(`${name} must be a non-negative integer`);
  return value;
}

/** Parse and freeze voice-filter configuration; maxBytes is clamped to SPEAKABLE_BYTES. */
export function normalizeVoiceFilterConfig(input) {
  if (input === undefined || input === null || input === false) return Object.freeze({ ...VOICE_FILTER_DEFAULTS, enabled: false });
  if (input === true) return Object.freeze({ ...VOICE_FILTER_DEFAULTS, enabled: true });
  if (typeof input !== "object" || Array.isArray(input)) throw new TypeError("voiceFilter config must be a boolean or object");
  const coalesceWindowMs = nonNegativeInt(input.coalesceWindowMs, VOICE_FILTER_DEFAULTS.coalesceWindowMs, "coalesceWindowMs");
  const rawMaxDelay = nonNegativeInt(input.coalesceMaxDelayMs, VOICE_FILTER_DEFAULTS.coalesceMaxDelayMs, "coalesceMaxDelayMs");
  if (input.coalesceMaxDelayMs !== undefined && rawMaxDelay < coalesceWindowMs) throw new RangeError("coalesceMaxDelayMs must be >= coalesceWindowMs");
  const progressMinIntervalMs = nonNegativeInt(input.progressMinIntervalMs, VOICE_FILTER_DEFAULTS.progressMinIntervalMs, "progressMinIntervalMs");
  let maxBytes = VOICE_FILTER_DEFAULTS.maxBytes;
  if (input.maxBytes !== undefined) {
    if (typeof input.maxBytes !== "number" || !Number.isInteger(input.maxBytes) || input.maxBytes <= 0) throw new RangeError("maxBytes must be a positive integer");
    maxBytes = Math.min(input.maxBytes, SPEAKABLE_BYTES);
  }
  return Object.freeze({ enabled: input.enabled === true, coalesceWindowMs, coalesceMaxDelayMs: Math.max(coalesceWindowMs, rawMaxDelay), progressMinIntervalMs, maxBytes });
}

function scrubLineSecrets(line) {
  const indented = /^\s+/.test(line);
  const compact = line.replace(/\s+/gu, " ").trim();
  if (compact === "") return { text: "", indented: false, hadSecret: false };
  const redacted = redactSecrets(compact);
  const withoutRedacted = redacted.replace(REDACTED_MARKER_RE, " ");
  const hadSecret = hasSecret(compact) || redacted !== compact || withoutRedacted !== redacted;
  const stripped = withoutRedacted.replace(RESIDUAL_SECRET_RE, " ").replace(URL_RE, " ").replace(PATH_RE, " ").replace(/\s+/gu, " ").trim().replace(/^[,;:|]+|[,;:|]+$/gu, "").trim();
  if (stripped !== "" && (hasSecret(stripped) || redactSecrets(stripped) !== stripped)) return { text: "", indented, hadSecret: true };
  if (stripped !== "" && LEAK_GUARD_RE.test(stripped)) return { text: "", indented, hadSecret };
  return { text: stripped, indented, hadSecret };
}

function stripNoiseLines(entries) {
  const kept = [];
  let inDiff = false;
  let inStack = false;
  for (const entry of entries) {
    const { text: line, indented } = entry;
    if (DIFF_START_RE.test(line)) { inDiff = true; continue; }
    if (inDiff && /^[+-]/.test(line)) continue;
    inDiff = false;
    if (STACK_START_RE.test(line)) { inStack = true; continue; }
    if (inStack && (indented || STACK_FRAME_RE.test(line))) continue;
    inStack = false;
    if (EMOJI_TOOL_LINE_RE.test(line) || TOOL_TRACE_LINE_RE.test(line) || PROMPT_NOISE_LINE_RE.test(line)
      || STACK_FRAME_RE.test(line) || DIFF_BODY_RE.test(line) || HEADER_OR_DIVIDER_RE.test(line)) continue;
    kept.push(entry);
  }
  return kept;
}

function sanitizeRemainder(lines, screenAvailable) {
  const joined = lines.join("\n").trim();
  if (joined === "" || !HAS_WORD_RE.test(joined)) return "";
  const { speechText } = sanitizeForSpeech(joined, { screenAvailable });
  const clean = speechText.replace(REDACTED_MARKER_RE, " ").replace(URL_RE, " ").replace(PATH_RE, " ").replace(/\s+/gu, " ").trim();
  return HAS_WORD_RE.test(clean) && !hasSecret(clean) && !LEAK_GUARD_RE.test(clean) ? clean : "";
}

/** Classify one outbound message with skip-first, noise-before-secret, marker, and critical rules. */
export function classifyVoiceText(text, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const kind = typeof opts.kind === "string" ? opts.kind.trim().toLowerCase() : "";
  const source = typeof opts.source === "string" ? opts.source.trim().toLowerCase() : "";
  const screenAvailable = opts.screenAvailable !== false;
  if (typeof text !== "string" || text.trim() === "") return suppressed(kind, source, "empty");

  const normalized = text.normalize("NFC").replace(XML_SCAFFOLD_RE, " ");
  const hasExplicitSpeak = /🔊|\[\s*speak\s*\]/iu.test(normalized);
  const hasSkipMarker = SKIP_MARKER_RE.test(normalized);
  let secretDetected = hasSecret(normalized);
  const rawEntries = [];
  for (const rawLine of normalized.split(/\r\n?|\n/u)) {
    const indented = /^\s+/.test(rawLine);
    const cleanedLine = rawLine.replace(SPEAK_MARKER_RE, " ").replace(SKIP_MARKER_RE, " ").trim();
    if (cleanedLine === "") continue;
    const scrubbed = scrubLineSecrets(cleanedLine);
    if (scrubbed.hadSecret) secretDetected = true;
    rawEntries.push({ text: cleanedLine, indented, scrubbed: scrubbed.text });
  }
  if (hasSkipMarker) return suppressed(kind, source, "skip_marker", secretDetected);

  const nonNoiseEntries = stripNoiseLines(rawEntries);
  const cleanLines = nonNoiseEntries.map((entry) => entry.scrubbed).filter(Boolean);
  const isCriticalKind = CRITICAL_KINDS.has(kind);
  const isCriticalKeyword = !hasExplicitSpeak && !isCriticalKind && CRITICAL_KEYWORD_RE.test(cleanLines.join("\n"));

  if (hasExplicitSpeak) {
    if (nonNoiseEntries.length === 0) return suppressed(kind, source, secretDetected ? "noise" : "empty", secretDetected);
  } else if (!isCriticalKind && !isCriticalKeyword) {
    if (source === "tool") return suppressed(kind, source, "tool_source", secretDetected);
    if (nonNoiseEntries.length === 0) return suppressed(kind, source, "noise", secretDetected);
    if (nonNoiseEntries.length >= 4) return suppressed(kind, source, "wall", secretDetected);
  } else if (nonNoiseEntries.length === 0) {
    return suppressed(kind, source, "noise", secretDetected);
  }

  const speech = sanitizeRemainder(cleanLines, screenAvailable);
  if (secretDetected) {
    if (speech === "") {
      return spoken(SECRET_NOTICE, { priority: hasExplicitSpeak || isCriticalKind ? "critical" : "normal", bypassTypingMute: false, kind, source, secretRedacted: true, reason: "secret_canned" });
    }
    const priority = hasExplicitSpeak || isCriticalKind || isCriticalKeyword ? "critical" : "routine";
    return spoken(speech, { priority, bypassTypingMute: hasExplicitSpeak, kind, source, secretRedacted: true, reason: "secret_redacted" });
  }
  if (speech === "") return suppressed(kind, source, hasExplicitSpeak ? "empty" : "noise");
  const priority = hasExplicitSpeak || isCriticalKind || isCriticalKeyword ? "critical" : "routine";
  const reason = hasExplicitSpeak ? "explicit_speak" : (isCriticalKind ? "critical_kind" : (isCriticalKeyword ? "critical_keyword" : "routine"));
  return spoken(speech, { priority, bypassTypingMute: hasExplicitSpeak, kind, source, secretRedacted: false, reason });
}

const selectBatchKind = (items) => (
  items.find((item) => CRITICAL_KINDS.has(item.kind) && item.kind !== "completed" && item.kind !== "failed")?.kind
  ?? (items.some((item) => item.kind === "failed") ? "failed" : items.some((item) => item.kind === "completed") ? "completed" : items[0].kind)
);

const fitUtf8Bytes = (text, maxBytes) => (Buffer.byteLength(text, "utf8") <= maxBytes ? text : (splitSpeakable(text, maxBytes)[0] ?? ""));

function formatCoalescedSummary(items, maxBytes) {
  if (items.length === 1) return fitUtf8Bytes(items[0].text, maxBytes);
  const allCompleted = items.every((item) => item.kind === "completed");
  const prefix = allCompleted ? `작업 ${items.length}건 끝났어: ` : `업데이트 ${items.length}건: `;
  const sep = allCompleted ? ", " : " / ";
  const parts = [];
  for (let i = 0; i < items.length; i += 1) {
    const remaining = items.length - i - 1;
    const candidate = `${prefix}${[...parts, items[i].text].join(sep)}${remaining > 0 ? ` 외 ${remaining}건` : ""}`;
    if (Buffer.byteLength(candidate, "utf8") > maxBytes) break;
    parts.push(items[i].text);
  }
  if (parts.length === 0) return fitUtf8Bytes(`${prefix}${items[0].text}`, maxBytes);
  const rest = items.length - parts.length;
  return fitUtf8Bytes(`${prefix}${parts.join(sep)}${rest > 0 ? ` 외 ${rest}건` : ""}`, maxBytes);
}

/** Coalesce multi-lane progress/completion notices into <=maxBytes Korean summaries. */
export function createLaneProgressCoalescer({ clock = REAL_CLOCK, config, onEmit } = {}) {
  if (typeof onEmit !== "function") throw new TypeError("createLaneProgressCoalescer needs an onEmit function");
  if (clock === null || typeof clock?.now !== "function" || typeof clock?.setTimeout !== "function" || typeof clock?.clearTimeout !== "function") {
    throw new TypeError("createLaneProgressCoalescer needs clock.now/setTimeout/clearTimeout");
  }
  const cfg = normalizeVoiceFilterConfig(config);
  const seenIds = new Set();
  const pending = [];
  let timer = null;
  let firstEnqueuedAt = null;
  let lastProgressEmitAt = null;
  let closed = false;

  const clearTimer = () => { if (timer !== null) { clock.clearTimeout(timer); timer = null; } };
  const rememberId = (id) => {
    if (typeof id !== "string" || id === "") return true;
    if (seenIds.has(id)) return false;
    if (seenIds.size >= MAX_SEEN_IDS) seenIds.delete(seenIds.values().next().value);
    seenIds.add(id);
    return true;
  };
  const emitPayload = (items, override = null) => {
    const now = clock.now();
    const text = override ? fitUtf8Bytes(override.text, cfg.maxBytes) : formatCoalescedSummary(items, cfg.maxBytes);
    if (text === "") return null;
    const priority = override ? override.priority : (items.some((item) => item.priority === "critical") ? "critical" : "routine");
    const kind = override ? override.kind : selectBatchKind(items);
    if (!override && items.some((item) => item.priority === "routine")) lastProgressEmitAt = now;
    const payload = { text, items, priority, kind, bypassTypingMute: override ? override.bypassTypingMute === true : false, byteLength: Buffer.byteLength(text, "utf8"), emittedAt: now };
    onEmit(payload);
    return payload;
  };
  const flush = () => {
    if (closed) return null;
    clearTimer();
    firstEnqueuedAt = null;
    return pending.length === 0 ? null : emitPayload(pending.splice(0));
  };
  const schedule = (now) => {
    clearTimer();
    if (firstEnqueuedAt === null) firstEnqueuedAt = now;
    const deadline = Math.min(now + cfg.coalesceWindowMs, firstEnqueuedAt + cfg.coalesceMaxDelayMs);
    timer = clock.setTimeout(() => { timer = null; flush(); }, Math.max(0, deadline - now));
  };
  const enqueue = (update) => {
    if (closed) return { queued: false, closed: true };
    if (update === null || typeof update !== "object" || Array.isArray(update)) return { queued: false, suppressed: true, reason: "invalid_update" };
    const rawText = typeof update.text === "string" ? update.text : (typeof update.summary === "string" ? update.summary : "");
    const classified = classifyVoiceText(rawText, { kind: update.kind, source: update.source });
    if (!cfg.enabled) {
      if (!classified.speak) return { queued: false, suppressed: true, reason: classified.reason };
      const payload = emitPayload([classified], classified);
      return { queued: false, emitted: payload !== null, reason: "disabled", payload };
    }
    if (!rememberId(update.id)) return { queued: false, deduped: true, reason: "duplicate_id" };
    if (!classified.speak) return { queued: false, suppressed: true, reason: classified.reason };
    const now = clock.now();
    if (classified.bypassTypingMute || (classified.priority === "critical" && classified.kind !== "completed")) {
      if (pending.length > 0) flush();
      const payload = emitPayload([classified], classified);
      return { queued: false, emitted: payload !== null, immediate: true, payload };
    }
    if (classified.priority === "routine" && lastProgressEmitAt !== null && now - lastProgressEmitAt < cfg.progressMinIntervalMs) {
      return { queued: false, throttled: true, reason: "progress_throttled" };
    }
    pending.push(classified);
    schedule(now);
    return { queued: true, pendingCount: pending.length };
  };
  const close = () => { closed = true; clearTimer(); firstEnqueuedAt = null; pending.length = 0; seenIds.clear(); };
  return { enqueue, flush, close, snapshot: () => ({ enabled: cfg.enabled, closed, pendingCount: pending.length, hasTimer: timer !== null }) };
}
