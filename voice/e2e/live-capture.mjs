// Live owner-speech capture with the DAVE hard gate. The shipped receive path proves active
// decryption; the roundtrip refuses the same untrusted PCM, so nothing unverified is written or
// handed to STT. `--input-wav` never comes through here.
import { CaptureTimeoutError, captureUtterance, writeCaptureWav } from '../discord/capture.mjs';
import { DAVE_DECRYPT_BLOCKED } from '../discord/blocked-receipt.mjs';
import { inspectDaveState } from '../discord/receive.mjs';
import { evaluateCaptureNoise } from '../discord/receive-live.mjs';
import { E2E_CODES, RoundtripError } from './errors.mjs';

// Mirrors the receive-live.mjs pass condition: a decrypted packet count alone is not enough.
const DAVE_REQUIREMENTS = [
  ['daveSessionReady', (dave) => dave?.daveSessionReady === true],
  ['daveProtocolVersion', (dave) => Number(dave?.daveProtocolVersion ?? 0) > 0],
  ['passthroughDisabled', (dave) => dave?.passthroughDisabled === true],
  ['unencryptedPassthroughPackets', (dave) => dave?.unencryptedPassthroughPackets === 0],
  ['daveDecryptedPackets', (dave) => Number(dave?.daveDecryptedPackets ?? 0) > 0],
  ['decryptFailures', (dave) => dave?.decryptFailures === 0],
  ['decrypt', (dave) => dave?.decrypt === 'ok'],
];

/**
 * Names every unmet DAVE proof on the captured state; empty means active decryption is proven.
 * davey's counters are cumulative per speaker, so a session-level snapshot cannot prove that THIS
 * utterance was decrypted: `daveBefore` must be strictly advanced, and the utterance itself must
 * carry packets. An empty silent end (zero packets) can never pass on a stale count.
 */
export function daveDecryptBlockers(dave, { daveBefore = null, packets = null, bytes = null } = {}) {
  const blockers = DAVE_REQUIREMENTS.filter(([, holds]) => !holds(dave)).map(([name]) => name);
  const count = (state, key) => Number(state?.[key] ?? 0);
  if (daveBefore !== null) {
    if (count(dave, 'daveDecryptedPackets') <= count(daveBefore, 'daveDecryptedPackets')) {
      blockers.push('daveDecryptedPacketsDelta');
    }
    if (count(dave, 'unencryptedPassthroughPackets') > count(daveBefore, 'unencryptedPassthroughPackets')) {
      blockers.push('unencryptedPassthroughPacketsDelta');
    }
    if (count(dave, 'decryptFailures') > count(daveBefore, 'decryptFailures')) {
      blockers.push('decryptFailuresDelta');
    }
  }
  if (packets !== null && !(Number(packets) > 0)) blockers.push('capturePackets');
  if (bytes !== null && !(Number(bytes) > 0)) blockers.push('captureBytes');
  return blockers;
}

function hasExplicitDaveFailure(dave) {
  return dave?.decrypt === 'failed'
    || Number(dave?.decryptFailures ?? 0) > 0
    || Number(dave?.unencryptedPassthroughPackets ?? 0) > 0;
}

export async function captureLiveInput({
  connection,
  userId,
  silenceMs,
  timeoutMs,
  wavPath,
  log,
  capture = captureUtterance,
  minDurationSec = 0,
  minRms = 0,
}) {
  const deadline = Date.now() + timeoutMs;
  log.line(`receive: waiting for owner speech timeoutMs=${timeoutMs}`);
  let daveBefore;
  let utterance;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new RoundtripError(E2E_CODES.CAPTURE_TIMEOUT, `no valid speaker audio within ${timeoutMs} ms`);
    }
    daveBefore = inspectDaveState(connection, userId);
    try {
      utterance = await capture({ connection, userId, silenceMs, timeoutMs: remaining });
    } catch (error) {
      if (error instanceof CaptureTimeoutError) {
        throw new RoundtripError(E2E_CODES.CAPTURE_TIMEOUT, error.message);
      }
      throw error;
    }
    const daveFailed = hasExplicitDaveFailure(utterance?.dave);
    if (!daveFailed && (minDurationSec > 0 || minRms > 0)) {
      const noise = evaluateCaptureNoise(utterance, { minDurationSec, minRms });
      if (noise.rejected) {
        log.line(
          `receive: skip-noise reason=${noise.reason} durationSec=${noise.durationSec.toFixed(3)} rms=${Math.round(noise.rms)} packets=${utterance?.packets ?? 0}`,
        );
        continue;
      }
    }
    break;
  }
  const blockers = daveDecryptBlockers(utterance.dave, {
    daveBefore,
    packets: utterance.packets,
    bytes: utterance.bytes,
  });
  if (blockers.length > 0) {
    log.fail(`receive: dave-stats ${JSON.stringify({ blockers, daveBefore, dave: utterance.dave })}`);
    throw new RoundtripError(
      DAVE_DECRYPT_BLOCKED,
      `live capture has no verified DAVE decryption: ${blockers.join(',')}`,
      { detail: { blockers, dave: utterance.dave, daveBefore } },
    );
  }
  writeCaptureWav(wavPath, utterance.pcm, { sampleRate: 16_000 });
  log.line(`receive: captured durationSec=${utterance.durationSec.toFixed(3)} packets=${utterance.packets} dave=${utterance.dave.decrypt}`);
  return {
    mode: 'live-capture',
    wavPath,
    bytes: utterance.bytes,
    durationSec: utterance.durationSec,
    packets: utterance.packets,
    decodeErrors: utterance.decodeErrors,
    daveBefore,
    dave: utterance.dave,
  };
}
