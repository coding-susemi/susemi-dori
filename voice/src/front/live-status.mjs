/**
 * Deterministic spoken statuses for the live voice front (plan Todo 2).
 *
 * Every sentence comes from the closed STATUS_TEXT table; the only variable part is the
 * already-sanitized summary of a completed job. createSpeechSink serializes
 * `delegation.context.append` frames on one promise chain, splits each text at the
 * 500 UTF-8-byte wire ceiling, and suppresses the same (delegation item, text) inside
 * the dedupe window so a retried status is not spoken twice.
 */
import * as phrases from "./phrases.mjs";

/** Wire ceiling for one speakable `input_text` chunk. */
export const SPEAKABLE_BYTES = 500;

/** Shared real clock; the bridge imports this instead of keeping its own copy. */
export const REAL_CLOCK = Object.freeze({
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
});

// Literal copies of the live-handoff SAY strings: the bridge imports this module, so this
// module must not import the bridge back.
const PROGRESS = "아직 본체가 작업 중이야. 조금만 더 기다려 줘";
const OUTCOME_UNKNOWN = "본체가 작업을 끝냈는지 확인하지 못했어. 같은 요청을 다시 보내지는 않았어";
const BODY_PAUSED = "본체가 멈춰 있어. 화면에서 다시 켜 줘";
const BODY_BUSY = "지금 본체가 다른 작업 중이야. 끝난 뒤에 다시 말해 줘";
const INPUT_REFUSED = "본체가 그 요청을 받지 않았어. 다시 말해 줘";

/** queue_full is the one status whose sentence depends on the refusal reason. */
export const QUEUE_FULL_TEXT = Object.freeze({
  capacity: "지금은 받지 못했어. 하나 끝나면 다시 말해 줘.",
  tombstone_saturated: "이 통화에서는 더 받을 수 없어. 새 통화로 다시 말해 줘.",
});

/** Closed disposition -> spoken sentence table; no other disposition may be spoken. */
export const STATUS_TEXT = Object.freeze({
  accepted: "알겠어, 맡아둘게.",
  queued: "지금 하는 거 끝나면 이어서 할게.",
  running: "이제 시작할게.",
  progress: PROGRESS,
  completed: "끝났어.",
  failed: "본체가 작업을 끝내지 못했어.",
  no_speech: "끝났어.",
  turn_error: "본체가 작업을 끝내지 못했어.",
  outcome_unknown: OUTCOME_UNKNOWN,
  ask_again: phrases.NOT_UNDERSTOOD,
  body_wait: "본체가 아직 작업 중이라 기다릴게.",
  body_paused: BODY_PAUSED,
  body_busy: BODY_BUSY,
  input_refused: INPUT_REFUSED,
  queue_full: QUEUE_FULL_TEXT,
  cancelled: phrases.INTERRUPTED,
  session_busy: "본체가 다른 작업 중이야. 끝난 뒤에 다시 말해 줘.",
  held_draft: phrases.HELD_DRAFT,
  turn_conflict: phrases.STEER_TURN_CONFLICT,
  held: "본체가 요청을 보관 중이야. 풀리면 이어서 할게.",
  connect_failed: "본체에 연결하지 못했어. 조금 뒤에 다시 말해 줘.",
});

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemeList = (text) => Array.from(GRAPHEMES.segment(text), (part) => part.segment);

/** Split speech at word boundaries, then grapheme clusters, never past `maxBytes` of UTF-8. */
export function splitSpeakable(text, maxBytes = SPEAKABLE_BYTES) {
  const source = typeof text === "string" ? text : "";
  const chunks = [];
  let current = "";
  const flush = () => {
    const value = current.trim();
    if (value !== "") chunks.push(value);
    current = "";
  };
  for (const token of source.match(/\S+\s*/gu) ?? []) {
    if (Buffer.byteLength(current + token, "utf8") <= maxBytes) {
      current += token;
      continue;
    }
    flush();
    if (Buffer.byteLength(token, "utf8") <= maxBytes) {
      current = token;
      continue;
    }
    for (const cluster of graphemeList(token)) {
      if (Buffer.byteLength(current + cluster, "utf8") > maxBytes) flush();
      if (Buffer.byteLength(cluster, "utf8") > maxBytes) {
        // A single cluster above the wire limit cannot stay atomic; the byte ceiling wins here.
        for (const point of cluster) {
          if (Buffer.byteLength(current + point, "utf8") > maxBytes) flush();
          current += point;
        }
        continue;
      }
      current += cluster;
    }
  }
  flush();
  return chunks;
}

/** One speakable line: no control characters, no newline, no runs of spaces. */
function sanitizeSummary(summary) {
  if (typeof summary !== "string") return "";
  return summary
    .normalize("NFC")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Text for one spoken disposition. `completed` appends the sanitized summary; `turn_error`
 * and `failed` never invent a reason; every other disposition ignores `reason` except
 * `queue_full`, which picks capacity vs tombstone-saturated (capacity when absent/unknown).
 */
export function buildStatusText(disposition, options = {}) {
  if (typeof disposition !== "string" || !Object.hasOwn(STATUS_TEXT, disposition)) {
    throw new RangeError(`unknown speech disposition: ${String(disposition)}`);
  }
  if (disposition === "queue_full") {
    return options?.reason === "tombstone_saturated" ? QUEUE_FULL_TEXT.tombstone_saturated : QUEUE_FULL_TEXT.capacity;
  }
  if (disposition === "completed") {
    const summary = sanitizeSummary(options?.summary);
    return summary === "" ? STATUS_TEXT.completed : `${STATUS_TEXT.completed} ${summary}`;
  }
  return STATUS_TEXT[disposition];
}

/** A log-safe code for an append failure; unknown errors keep a typed fallback. */
function speechErrorCode(error) {
  const code = error?.code;
  return typeof code === "string" && code !== "" ? code : "SPEECH_APPEND_FAILED";
}

const frameFor = (delegationItemId, text) => ({
  type: "delegation.context.append",
  delegation_item_id: delegationItemId,
  channel: "speakable",
  content: [{ type: "input_text", text }],
});

/**
 * @param {{
 *   append: (frame: Readonly<Record<string, unknown>>) => unknown | Promise<unknown>,
 *   clock?: { now: () => number },
 *   dedupeMs?: number,
 *   maxBytes?: number,
 * }} options `maxBytes` may lower the chunk size; SPEAKABLE_BYTES is the hard wire ceiling.
 * @returns {{
 *   speak: (input: { delegationItemId: string, disposition: string, summary?: string, reason?: string }) => Promise<{
 *     skipped: boolean, closed?: boolean, disposition?: string, text: string, chunks: string[], speechError?: string,
 *   }>,
 *   close: () => void,
 * }}
 * A blank or unknown disposition produces an empty text, so speak() appends nothing for it.
 */
export function createSpeechSink({ append, clock = REAL_CLOCK, dedupeMs = 3_000, maxBytes = SPEAKABLE_BYTES } = {}) {
  if (typeof append !== "function") throw new TypeError("createSpeechSink needs an append function");
  if (clock === null || typeof clock?.now !== "function") throw new TypeError("createSpeechSink needs clock.now");
  // A caller may ask for smaller chunks, never for frames above the 500-byte wire ceiling.
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? Math.min(maxBytes, SPEAKABLE_BYTES) : SPEAKABLE_BYTES;
  const windowMs = Number.isFinite(dedupeMs) && dedupeMs >= 0 ? dedupeMs : 3_000;
  const spokenAt = new Map();
  let closed = false;
  let tail = Promise.resolve();

  function prune(now) {
    for (const [key, at] of spokenAt) {
      if (!(now - at < windowMs)) spokenAt.delete(key);
    }
  }

  async function run(input) {
    if (closed) return { skipped: true, closed: true, text: "", chunks: [] };
    const { delegationItemId, disposition, summary, reason } = input ?? {};
    if (typeof delegationItemId !== "string" || delegationItemId === "") {
      throw new TypeError("speech sink needs a non-empty delegation item id");
    }
    const now = clock.now();
    prune(now);
    // A closed disposition table has no sentence for a blank/unknown status: speak nothing.
    const text = typeof disposition === "string" && Object.hasOwn(STATUS_TEXT, disposition)
      ? buildStatusText(disposition, { summary, reason })
      : "";
    const chunks = splitSpeakable(text, limit);
    if (chunks.length === 0) return { skipped: false, disposition, text, chunks };
    const key = `${delegationItemId}\u0000${text}`;
    const prior = spokenAt.get(key);
    if (prior !== undefined && now - prior < windowMs) {
      return { skipped: true, disposition, text, chunks: [] };
    }
    const sent = [];
    for (const chunk of chunks) {
      if (closed) return { skipped: true, closed: true, disposition, text, chunks: sent };
      try {
        await append(frameFor(delegationItemId, chunk));
      } catch (error) {
        // Not swallowed: the failure belongs to this speak only, the chain and later speaks survive.
        return { skipped: false, disposition, text, chunks: sent, speechError: speechErrorCode(error) };
      }
      sent.push(chunk);
    }
    spokenAt.set(key, clock.now());
    return { skipped: false, disposition, text, chunks: sent };
  }

  /** Serialize one speak behind every earlier one; a failed call never breaks the chain. */
  function speak(input) {
    const task = () => run(input);
    const result = tail.then(task, task);
    tail = result.then(() => {}, () => {});
    return result;
  }

  return { speak, close: () => { closed = true; } };
}
