// Live owner speech capture mode: join, subscribe, decode to WAV, and report honest DAVE telemetry.
import { resolve } from 'node:path';
import { DEFAULTS, openReceiveSession, resolveDiscordAuth, resolveTargets, voiceLibraryInfo } from './receive-session.mjs';
import { CaptureTimeoutError, ReceiveStreamError, captureUtterance, writeCaptureWav } from './capture.mjs';
import { inspectDaveState, loadDaveyInfo, waitForDaveReady } from './dave-observer.mjs';
import { DAVE_DECRYPT_BLOCKED, writeBlockedReceipt } from './blocked-receipt.mjs';
import { baseDirFor, jsonPathFor, timestampForFile, writeJsonFile } from './artifacts.mjs';

export function pcm16Rms(pcm) {
  if (!pcm || pcm.length < 2) return 0;
  const sampleCount = Math.floor(pcm.length / 2);
  let sumSquares = 0;
  for (let index = 0; index < sampleCount; index += 1) {
    const sample = pcm.readInt16LE(index * 2);
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / sampleCount);
}

export function evaluateCaptureNoise(capture, { minDurationSec = 0, minRms = 0 } = {}) {
  const durationSec = Number(capture?.durationSec ?? 0);
  const rms = pcm16Rms(capture?.pcm);
  if (durationSec < minDurationSec) return { rejected: true, reason: 'too_short', durationSec, rms };
  if (rms < minRms) return { rejected: true, reason: 'low_rms', durationSec, rms };
  return { rejected: false, reason: null, durationSec, rms };
}

export function isStrictDavePass(finalDave, baseDave) {
  if (!finalDave) return false;
  const decryptedDelta = finalDave.daveDecryptedPackets - (baseDave?.daveDecryptedPackets ?? 0);
  const failureDelta = finalDave.decryptFailures - (baseDave?.decryptFailures ?? 0);
  return (
    finalDave.daveSessionReady === true &&
    finalDave.daveProtocolVersion > 0 &&
    finalDave.passthroughDisabled === true &&
    finalDave.unencryptedPassthroughPackets === 0 &&
    finalDave.daveDecryptedPackets > 0 &&
    decryptedDelta > 0 &&
    finalDave.decryptFailures === 0 &&
    failureDelta === 0 &&
    finalDave.decrypt === 'ok'
  );
}

export function evaluateLiveCaptureOutcome({ samplesCount, needed = 1, finalDave, baseDave }) {
  if (samplesCount === 0) {
    return { status: 'PENDING_OWNER_LIVE_SPEECH', exitCode: 1 };
  }
  if (!isStrictDavePass(finalDave, baseDave)) {
    const blocked =
      finalDave?.decrypt === 'failed' ||
      (finalDave?.unencryptedPassthroughPackets ?? 0) > 0 ||
      finalDave?.passthroughDisabled !== true;
    return { status: blocked ? DAVE_DECRYPT_BLOCKED : 'DECRYPT_UNPROVEN', exitCode: 1 };
  }
  if (samplesCount < needed) {
    return { status: 'CAPTURE_INCOMPLETE', exitCode: 1 };
  }
  return { status: 'RECEIVE_CAPTURE_OK', exitCode: 0 };
}

export async function runLiveCapture({
  guildId,
  channelId,
  ownerId,
  outPath,
  captureSamples = 1,
  silenceMs = 1000,
  timeoutMs = 180000,
  minDurationSec,
  minRms,
} = {}) {
  const auth = resolveDiscordAuth();
  const targets = resolveTargets({ guildId, channelId, ownerId, currentServer: auth.currentServer });
  const startedAtUtc = new Date().toISOString();
  const needed = Math.max(1, captureSamples);
  const effectiveMinDurationSec = minDurationSec ?? (needed > 1 ? 1.5 : 0.5);
  const effectiveMinRms = minRms ?? (needed > 1 ? 150 : 0);
  const samples = [];
  let session = null;
  try {
    session = await openReceiveSession({ ...targets, token: auth.token });
    const daveReady = await waitForDaveReady(session.connection, { timeoutMs: 15000 });
    console.log(`ready: guild=${targets.guildId} channel=${targets.channelId} dave=${daveReady ? 'ready' : 'pending'} timeoutMs=${timeoutMs}`);
    const base = inspectDaveState(session.connection, targets.ownerId);
    const deadline = Date.now() + timeoutMs;
    while (samples.length < needed && Date.now() < deadline) {
      let capture;
      try {
        capture = await captureUtterance({
          connection: session.connection,
          userId: targets.ownerId,
          silenceMs,
          timeoutMs: deadline - Date.now(),
        });
      } catch (error) {
        if (error instanceof ReceiveStreamError && error.daveDecryptFailure) {
          console.error(error.message);
          console.error(DAVE_DECRYPT_BLOCKED);
          const receiptPath = writeBlockedReceipt({
            mode: 'live-capture',
            injected: false,
            errorMessage: error.message,
            targets,
            dave: inspectDaveState(session.connection, targets.ownerId),
            outPath,
            extra: { capturedSamples: samples.map(({ index, durationSec }) => ({ index, durationSec })) },
          });
          console.error(`receipt: ${receiptPath}`);
          return 1;
        }
        if (error instanceof CaptureTimeoutError) break;
        throw error;
      }
      const check = evaluateCaptureNoise(capture, {
        minDurationSec: effectiveMinDurationSec,
        minRms: effectiveMinRms,
      });
      if (check.rejected) {
        console.log(
          `skip-noise: reason=${check.reason} durationSec=${check.durationSec.toFixed(2)} rms=${Math.round(check.rms)} packets=${capture.packets}`,
        );
        continue;
      }
      const index = samples.length + 1;
      const wavPath =
        needed > 1
          ? resolve(baseDirFor(outPath), `stt-sample-${index}.wav`)
          : resolve(baseDirFor(outPath), `receive-${timestampForFile()}.wav`);
      writeCaptureWav(wavPath, capture.pcm, { sampleRate: needed > 1 ? 16000 : 48000 });
      samples.push({
        index,
        wavPath,
        durationSec: capture.durationSec,
        packets: capture.packets,
        decodeErrors: capture.decodeErrors,
      });
    }
    const finalDave = inspectDaveState(session.connection, targets.ownerId);
    const { status, exitCode } = evaluateLiveCaptureOutcome({
      samplesCount: samples.length,
      needed,
      finalDave,
      baseDave: base,
    });
    const path = jsonPathFor(outPath, 'receive');
    writeJsonFile(path, {
      schemaVersion: 1,
      schema: 'susemi-voice-discord-receive-capture/v1',
      mode: 'live-capture',
      status,
      startedAtUtc,
      endedAtUtc: new Date().toISOString(),
      authSource: auth.source,
      daveReady,
      ...targets,
      ...finalDave,
      daveDelta: {
        daveDecryptedPackets: finalDave.daveDecryptedPackets - base.daveDecryptedPackets,
        decryptFailures: finalDave.decryptFailures - base.decryptFailures,
        unencryptedPassthroughPackets: finalDave.unencryptedPassthroughPackets - base.unencryptedPassthroughPackets,
      },
      library: voiceLibraryInfo(),
      davey: loadDaveyInfo(),
      capture: { needed, captured: samples.length, samples },
      note: 'Live owner speech required. A capture passes only when daveProtocolVersion > 0, passthroughDisabled is true, daveDecryptedPackets > 0, decryptFailures === 0, and unencryptedPassthroughPackets === 0.',
    });
    console.log(
      JSON.stringify(
        {
          status,
          out: path,
          needed,
          captured: samples.length,
          daveSessionReady: finalDave.daveSessionReady,
          daveProtocolVersion: finalDave.daveProtocolVersion,
          passthroughDisabled: finalDave.passthroughDisabled,
          decrypt: finalDave.decrypt,
          daveDecryptedPackets: finalDave.daveDecryptedPackets,
          decryptFailures: finalDave.decryptFailures,
          unencryptedPassthroughPackets: finalDave.unencryptedPassthroughPackets,
        },
        null,
        2,
      ),
    );
    return exitCode;
  } finally {
    if (session) await session.close();
  }
}
