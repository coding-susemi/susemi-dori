// Bridge: one transcribed sentence in, the PiOMO body's final assistant answer out.
//
// The body endpoint adapter owns framing, discovery, and the input allowlist. This module owns the
// transcript shape, the subscribe-before-send ordering, and the rule that only the completed turn's
// terminal assistant message is the answer; a terminal error or abort is a failure, never an answer.
// It never retargets a body session and never changes body settings; it only sends `prompt` and reads
// `get_state` / `subscribe` / `get_entries`.
//
// CLI:
//   node voice/bridge/index.mjs --body-session <id> [--agent-dir <dir>]
//     [--text "..." | --transcript-json <path>] [--out <json>] [--timeout-ms <n>]
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { discoverBodyEndpoint } from "../src/adapters/body-endpoint/discover.mjs";
import { createBodyPort } from "../src/adapters/body-endpoint/port.mjs";

import { main } from "./cli.mjs";
import { extractFinalAnswerFromEntries, extractTurnOutcomeFromEntries } from "./entries.mjs";
import { BridgeError } from "./errors.mjs";
import { parseTranscriptText } from "./transcript.mjs";

export { BRIDGE_CODES, BridgeError } from "./errors.mjs";
export { extractFinalAnswerFromEntries, extractTurnOutcomeFromEntries, terminalAssistantText } from "./entries.mjs";
export { parseTranscriptText, readTranscriptFile } from "./transcript.mjs";

const DEFAULT_TIMEOUT_MS = 120_000;
/** `tail: 20` first, as planned; a tool-heavy turn widens only when the delivery is not in the window. */
const ENTRY_TAILS = Object.freeze([20, 60, 200]);

function defaultAgentDir() {
  return process.env.PI_CODING_AGENT_DIR ?? process.env.OMO_STABLE_AGENT ?? join(homedir(), ".omo", "agent");
}

function requireSessionId(bodySession) {
  if (typeof bodySession !== "string" || bodySession.trim() === "") {
    throw new BridgeError("BRIDGE_BAD_ARGUMENT", "bodySession must be a non-empty session id");
  }
  return bodySession.trim();
}

function requireTimeout(timeoutMs) {
  if (timeoutMs === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new BridgeError("BRIDGE_BAD_ARGUMENT", `timeoutMs must be a positive integer, got ${String(timeoutMs)}`);
  }
  return timeoutMs;
}

/** Resolves on the first completion whose turn epoch is newer than the preflight state. */
function watchCompletion(beforeTurnEpoch) {
  let settle;
  const promise = new Promise((resolvePromise) => {
    settle = resolvePromise;
  });
  const onEvent = (event) => {
    if (event.kind !== "completion") return;
    const epoch = event.data.turn_epoch;
    if (typeof epoch === "number" && epoch > beforeTurnEpoch) settle(event);
  };
  return { promise, onEvent };
}

async function waitWithDeadline(promise, timeoutMs, what) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new BridgeError("BRIDGE_COMPLETION_TIMEOUT", `${what} did not finish within ${timeoutMs} ms`, { detail: { timeoutMs } }));
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function readTurnOutcome(port, clientMessageId) {
  const attempts = [];
  for (const tail of ENTRY_TAILS) {
    const page = await port.entries({ tail });
    const outcome = extractTurnOutcomeFromEntries(page.entries, clientMessageId);
    attempts.push({ tail, entries: page.entries.length, matched: outcome !== undefined, kind: outcome?.kind });
    if (outcome !== undefined) return { outcome, attempts };
  }
  return { outcome: undefined, attempts };
}

/**
 * Independent proof the same delivery's answer is still in the body's history. The fresh read is
 * correlated by clientMessageId, so an older delivery carrying identical text cannot satisfy it, and
 * the answer entry id must match when the correlated answer named one.
 */
async function findPersistedAnswer(port, expected) {
  const attempts = [];
  for (const tail of ENTRY_TAILS) {
    const page = await port.entries({ tail });
    const answer = extractFinalAnswerFromEntries(page.entries, expected.clientMessageId);
    const matched = answer !== undefined
      && answer.text === expected.text
      && (expected.entryId === undefined || answer.entryId === expected.entryId);
    attempts.push({ tail, entries: page.entries.length, matched, matchedEntryId: answer?.entryId ?? null });
    if (matched) return { verified: true, tail, attempts };
  }
  return { verified: false, tail: ENTRY_TAILS[ENTRY_TAILS.length - 1], attempts };
}

/**
 * Sends one transcript to a local PiOMO body and returns that turn's final assistant answer.
 * `connect` is the fault-injection seam: the QA servers inject their own socket instead of the SDK
 * connect, so the real body is never touched. Production callers omit it.
 *
 * @param {{
 *   transcript: string | readonly unknown[] | Readonly<Record<string, unknown>>,
 *   bodySession: string,
 *   agentDir?: string,
 *   timeoutMs?: number,
 *   connect?: (socketPath: string) => Promise<import("node:net").Socket>
 * }} options
 */
export async function sendTranscriptToBody(options) {
  const text = parseTranscriptText(options.transcript);
  const bodySession = requireSessionId(options.bodySession);
  const timeoutMs = requireTimeout(options.timeoutMs);
  const agentDir = options.agentDir ?? defaultAgentDir();
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();

  const discovered = await discoverBodyEndpoint({
    bodySession,
    agentDir,
    timeoutMs,
    ...(options.connect === undefined ? {} : { connect: options.connect }),
  });
  const port = createBodyPort(discovered.client);
  let subscription;
  try {
    const before = await port.state();
    if (before.paused) {
      throw new BridgeError("BRIDGE_BODY_PAUSED", "the body is paused; unpause it in the PiOMO UI before sending a transcript", {
        detail: { bodySession, turnEpoch: before.turnEpoch },
      });
    }
    if (before.streaming) {
      throw new BridgeError("BRIDGE_BODY_BUSY", "the body is already working a turn; wait for it to finish", {
        detail: { bodySession, turnEpoch: before.turnEpoch },
      });
    }

    // Subscribe first: a turn this short can complete before a later subscribe would see it.
    const completion = watchCompletion(before.turnEpoch);
    subscription = await port.watch(undefined, completion.onEvent);
    const admission = await port.ask(text);
    if (admission.disposition === "body_paused") {
      throw new BridgeError("BRIDGE_BODY_PAUSED", "the body paused before it accepted the transcript", {
        detail: { bodySession, turnEpoch: before.turnEpoch },
      });
    }
    if (admission.disposition !== "started" && admission.disposition !== "queued") {
      throw new BridgeError("BRIDGE_INPUT_REFUSED", `the body refused the transcript with ${admission.disposition}`, {
        detail: { bodySession, disposition: admission.disposition },
      });
    }
    if (typeof admission.clientMessageId !== "string") {
      throw new BridgeError("BRIDGE_INPUT_REFUSED", "the body admitted the transcript without naming its clientMessageId", {
        detail: { bodySession, disposition: admission.disposition },
      });
    }
    const askedAt = new Date().toISOString();
    const completed = await waitWithDeadline(completion.promise, timeoutMs, "the body turn");
    const completedAt = new Date().toISOString();

    const correlation = await readTurnOutcome(port, admission.clientMessageId);
    if (correlation.outcome === undefined) {
      throw new BridgeError("BRIDGE_NO_FINAL_ANSWER", "no final assistant answer was found for the delivered message", {
        detail: {
          bodySession,
          clientMessageId: admission.clientMessageId,
          turnEpoch: completed.data.turn_epoch,
          attempts: correlation.attempts,
        },
      });
    }
    if (correlation.outcome.kind === "turn_error") {
      throw new BridgeError("BRIDGE_TURN_ERROR", `the body turn ended with stopReason ${correlation.outcome.stopReason ?? "unknown"}`, {
        detail: {
          bodySession,
          clientMessageId: admission.clientMessageId,
          turnEpoch: completed.data.turn_epoch,
          stopReason: correlation.outcome.stopReason ?? null,
          errorMessage: correlation.outcome.errorMessage ?? null,
          text: correlation.outcome.text,
          entryId: correlation.outcome.entryId ?? null,
        },
      });
    }
    const answer = correlation.outcome;
    const persistence = await findPersistedAnswer(port, {
      clientMessageId: admission.clientMessageId,
      text: answer.text,
      entryId: answer.entryId,
    });
    if (!persistence.verified) {
      throw new BridgeError("BRIDGE_ANSWER_NOT_PERSISTED", "the correlated answer was not in a fresh entry read", {
        detail: {
          bodySession,
          clientMessageId: admission.clientMessageId,
          answerEntryId: answer.entryId,
          attempts: persistence.attempts,
        },
      });
    }

    return {
      ok: true,
      transcript: text,
      answer: answer.text,
      clientMessageId: admission.clientMessageId,
      disposition: admission.disposition,
      replayed: admission.replayed,
      turnId: answer.turnId ?? null,
      turnEpoch: completed.data.turn_epoch,
      answerEntryId: answer.entryId ?? null,
      answerStopReason: answer.stopReason ?? null,
      answerModel: answer.model ?? null,
      deliveryKind: answer.deliveryKind,
      verifiedInEntries: true,
      verifiedAtTail: persistence.tail,
      entryAttempts: correlation.attempts,
      endpoint: { registryDir: discovered.endpoint.registryDir, socket: discovered.endpoint.socket },
      body: { turnEpochBefore: before.turnEpoch, streaming: before.streaming, paused: before.paused },
      timing: { startedAt, askedAt, completedAt, elapsedMs: Date.now() - startedMs },
    };
  } finally {
    subscription?.stop();
    discovered.client.close();
  }
}

const invokedAsScript = process.argv[1] !== undefined
  && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (invokedAsScript) await main(process.argv.slice(2), sendTranscriptToBody);
