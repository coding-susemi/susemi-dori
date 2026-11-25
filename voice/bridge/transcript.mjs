// Transcript boundary: a spoken sentence reaches the bridge either as plain text or as Todo 4's
// transcription JSON `{ text, segments?, elapsedMs? }` (each segment `{ text, startMs, endMs,
// confidence? }`). Both are parsed here, once, into the trimmed text the body receives.
import { readFile } from "node:fs/promises";

import { BridgeError } from "./errors.mjs";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireText(text) {
  const trimmed = text.trim();
  if (trimmed === "") throw new BridgeError("BRIDGE_EMPTY_TEXT", "the transcript has no text to send");
  return trimmed;
}

function joinSegments(segments) {
  return segments
    .filter((segment) => isRecord(segment) && typeof segment.text === "string")
    .map((segment) => segment.text.trim())
    .filter((text) => text !== "")
    .join(" ");
}

/**
 * @param {string | readonly unknown[] | Readonly<Record<string, unknown>>} transcript
 * @returns {string} trimmed text, never empty
 */
export function parseTranscriptText(transcript) {
  if (typeof transcript === "string") return requireText(transcript);
  if (Array.isArray(transcript)) return requireText(joinSegments(transcript));
  if (isRecord(transcript)) {
    if (typeof transcript.text === "string" && transcript.text.trim() !== "") return transcript.text.trim();
    if (Array.isArray(transcript.segments)) return requireText(joinSegments(transcript.segments));
  }
  throw new BridgeError("BRIDGE_BAD_TRANSCRIPT", "the transcript must be text or Todo 4 transcription JSON", {
    detail: { received: typeof transcript },
  });
}

/** @param {string} path */
export async function readTranscriptFile(path) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (cause) {
    throw new BridgeError("BRIDGE_BAD_TRANSCRIPT", `could not read transcript JSON at ${path}`, { cause, detail: { path } });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (cause) {
    throw new BridgeError("BRIDGE_BAD_TRANSCRIPT", `${path} is not valid JSON`, { cause, detail: { path } });
  }
  return parseTranscriptText(parsed);
}
