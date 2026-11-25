// Read-only DAVE observability over @discordjs/voice state. No decryption repair or bypass.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const DEBUG_TAG = /^((?:\[[A-Z]+\]\s*)+)/;
const REDACTIONS = [
  [/"token"\s*:\s*"[^"]*"/g, '"token":"[REDACTED]"'],
  [/"secret_key"\s*:\s*\[[^\]]*\]/g, '"secret_key":"[REDACTED]"'],
];

export function redactDebugMessage(message) {
  let text = String(message);
  for (const [pattern, replacement] of REDACTIONS) text = text.replace(pattern, replacement);
  return text;
}

// @discordjs/voice nests tags: connection-level messages arrive as "[NW] [WS] ...". The innermost tag wins.
export function classifyDebugLine(message) {
  const match = DEBUG_TAG.exec(String(message));
  if (!match) return 'OTHER';
  const tags = [...match[1].matchAll(/\[([A-Z]+)\]/g)].map((tag) => tag[1]);
  return tags.at(-1) ?? 'OTHER';
}

export function createDebugCapture(connection, { limit = 2000 } = {}) {
  const lines = [];
  const onDebug = (message) => {
    lines.push({ at: new Date().toISOString(), tag: classifyDebugLine(message), message: redactDebugMessage(message) });
    if (lines.length > limit) lines.splice(0, lines.length - limit);
  };
  connection.on('debug', onDebug);
  const countTag = (tag) => lines.reduce((total, line) => (line.tag === tag ? total + 1 : total), 0);
  return {
    lines,
    stop() {
      connection.off('debug', onDebug);
    },
    summary() {
      const counts = {};
      for (const line of lines) counts[line.tag] = (counts[line.tag] ?? 0) + 1;
      return counts;
    },
    countTag,
    tagLines(tag, max = 40) {
      return lines.filter((line) => line.tag === tag).slice(-max).map((line) => line.message);
    },
  };
}

export function loadDaveyInfo() {
  try {
    const main = require.resolve('@snazzah/davey');
    const pkg = JSON.parse(readFileSync(join(dirname(main), 'package.json'), 'utf8'));
    return { version: pkg.version, resolvedMain: main, maxProtocolVersion: resolveMaxProtocolVersion() };
  } catch (error) {
    return { version: null, resolvedMain: null, maxProtocolVersion: null, error: String(error?.message ?? error) };
  }
}

function resolveMaxProtocolVersion() {
  try {
    const davey = require('@snazzah/davey');
    const version = davey?.default?.DAVE_PROTOCOL_VERSION ?? davey?.DAVE_PROTOCOL_VERSION;
    return typeof version === 'number' ? version : null;
  } catch {
    return null;
  }
}

function safe(read, fallback = null) {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/**
 * Derive the honest decrypt verdict from davey's own counters.
 * Passthrough packets mean the Opus stream was never DAVE-decrypted, so they can never prove the gate.
 */
export function deriveDecryptVerdict({ successes = 0, failures = 0, passthroughs = 0 }) {
  if (failures > 0) return { decrypt: 'failed', reason: 'DAVE_DECRYPT_FAILURES_OBSERVED' };
  if (passthroughs > 0) return { decrypt: 'failed', reason: 'DAVE_PASSTHROUGH_ONLY' };
  if (successes > 0) return { decrypt: 'ok', reason: 'DAVE_DECRYPTED_PACKETS_OBSERVED' };
  return { decrypt: 'pending_live_speech', reason: 'NO_DAVE_PACKETS_YET' };
}

export function inspectDaveState(connection, ownerId) {
  const connectionStatus = connection?.state?.status ?? null;
  const netState = connection?.state?.networking?.state ?? null;
  const dave = netState?.dave ?? null;
  const native = dave?.session ?? null;
  const stats = native && ownerId ? safe(() => native.getDecryptionStats(ownerId), null) : null;
  const canPassthrough =
    native && dave.protocolVersion > 0 && native.ready ? safe(() => native.canPassthrough(ownerId), null) : null;
  const successes = stats?.successes ?? 0;
  const failures = stats?.failures ?? 0;
  const passthroughs = stats?.passthroughs ?? 0;
  const verdict = deriveDecryptVerdict({ successes, failures, passthroughs });
  const connectedClients = netState?.connectionData?.connectedClients;
  return {
    source: dave ? 'live' : 'absent',
    connectionStatus,
    networkingStatusCode: netState?.code ?? null,
    encryptionMode: netState?.connectionData?.encryptionMode ?? null,
    connectedClients: connectedClients ? [...connectedClients] : [],
    ownerInChannel: connectedClients ? connectedClients.has(ownerId) : false,
    daveSessionPresent: Boolean(dave),
    daveSessionReady: Boolean(native?.ready),
    daveProtocolVersion: Number(dave?.protocolVersion ?? 0),
    passthroughDisabled: canPassthrough === null ? null : !canPassthrough,
    canPassthrough,
    unencryptedPassthroughPackets: passthroughs,
    daveDecryptedPackets: successes,
    decryptFailures: failures,
    decrypt: verdict.decrypt,
    decryptReason: verdict.reason,
    nativeStats: stats,
    wrapper: dave
      ? {
          protocolVersion: dave.protocolVersion ?? null,
          lastTransitionId: dave.lastTransitionId ?? null,
          pendingTransitionIds: [...(dave.pendingTransitions?.keys?.() ?? [])],
          reinitializing: Boolean(dave.reinitializing),
          consecutiveFailures: dave.consecutiveFailures ?? 0,
          failureTolerance: dave.failureTolerance ?? null,
          downgraded: Boolean(dave.downgraded),
          status: safe(() => native?.status ?? null),
          epoch: safe(() => native?.epoch?.toString() ?? null),
          ownLeafIndex: safe(() => native?.ownLeafIndex ?? null),
          ciphersuite: safe(() => native?.ciphersuite ?? null),
          voicePrivacyCode: safe(() => dave.voicePrivacyCode ?? null),
          userIds: safe(() => native?.getUserIds() ?? []),
        }
      : null,
  };
}

export function absentDaveState(reason) {
  return {
    source: 'absent',
    reason,
    connectionStatus: null,
    networkingStatusCode: null,
    encryptionMode: null,
    connectedClients: [],
    ownerInChannel: false,
    daveSessionPresent: false,
    daveSessionReady: false,
    daveProtocolVersion: 0,
    passthroughDisabled: null,
    canPassthrough: null,
    unencryptedPassthroughPackets: 0,
    daveDecryptedPackets: 0,
    decryptFailures: 0,
    decrypt: 'pending_live_speech',
    decryptReason: 'NO_LIVE_SESSION',
    nativeStats: null,
    wrapper: null,
  };
}

export async function waitForDaveReady(connection, { timeoutMs = 15000, intervalMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const dave = connection?.state?.networking?.state?.dave;
    if (dave && dave.protocolVersion > 0 && dave.session?.ready) return true;
    await delay(intervalMs);
  }
  return false;
}
