// Opus packet capture for a subscribed Discord speaker, decoded to 48 kHz stereo PCM and WAV.
import { createRequire } from 'node:module';
import { inspectDaveState } from './dave-observer.mjs';
import { ConfigError, PCM_16K_MONO, PCM_48K_STEREO, subscribeToSpeaker } from './receive-session.mjs';
import { createPcm16kDownmixer, writeWavFile } from './wav.mjs';

const require = createRequire(import.meta.url);
// @discordjs/opus 0.11 exposes one class whose decoder is internal; decode() feeds it an Opus packet.
const { OpusEncoder } = require('@discordjs/opus');

export class ReceiveStreamError extends Error {
  constructor(cause) {
    super(String(cause?.message ?? cause));
    this.name = 'ReceiveStreamError';
    this.code = 'RECEIVE_STREAM_ERROR';
    this.daveDecryptFailure = /Failed to decrypt|DecryptionFailed/.test(this.message);
    this.cause = cause;
  }
}

export class CaptureTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CaptureTimeoutError';
    this.code = 'CAPTURE_TIMEOUT';
  }
}

/**
 * Capture one speaker utterance and decode it to 48 kHz stereo PCM.
 * Stream errors surface as ReceiveStreamError; DAVE decrypt failures are flagged, never repaired.
 */
export async function captureUtterance({ connection, userId, silenceMs = 1000, timeoutMs = 120000 } = {}) {
  const stream = subscribeToSpeaker({ connection, userId, silenceMs });
  const decoder = new OpusEncoder(PCM_48K_STEREO.sampleRate, PCM_48K_STEREO.channels);
  const chunks = [];
  let packets = 0;
  let decodeErrors = 0;
  let bytes = 0;
  await new Promise((resolvePromise, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('error', onError);
      stream.off('end', onEnd);
      stream.off('close', onEnd);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolvePromise();
    };
    const onData = (packet) => {
      packets += 1;
      // @discordjs/voice 1.x emits AudioPacket objects; 0.x emitted the raw Opus payload buffer.
      const opus = packet.payload ?? packet;
      bytes += opus.length;
      try {
        chunks.push(decoder.decode(opus));
      } catch {
        decodeErrors += 1;
        chunks.push(Buffer.alloc(960 * 4));
      }
    };
    const onError = (error) => finish(new ReceiveStreamError(error));
    const onEnd = () => finish(null);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      stream.destroy();
      reject(new CaptureTimeoutError(`no speaker audio within ${timeoutMs} ms`));
    }, timeoutMs);
    stream.on('data', onData);
    stream.on('error', onError);
    stream.on('end', onEnd);
    stream.on('close', onEnd);
  });
  const pcm = Buffer.concat(chunks);
  return {
    pcm,
    sampleRate: PCM_48K_STEREO.sampleRate,
    channels: PCM_48K_STEREO.channels,
    packets,
    decodeErrors,
    bytes,
    durationSec: pcm.length / (PCM_48K_STEREO.sampleRate * PCM_48K_STEREO.channels * 2),
    dave: inspectDaveState(connection, userId),
  };
}

export function writeCaptureWav(wavPath, pcm48Stereo, { sampleRate = PCM_48K_STEREO.sampleRate } = {}) {
  if (sampleRate === PCM_16K_MONO.sampleRate) {
    const mono = createPcm16kDownmixer().push(pcm48Stereo);
    return writeWavFile(wavPath, mono, PCM_16K_MONO);
  }
  return writeWavFile(wavPath, pcm48Stereo, PCM_48K_STEREO);
}

export async function subscribeAndCaptureWav({
  wavPath,
  sampleRate = PCM_48K_STEREO.sampleRate,
  minDurationSec = 0.5,
  ...captureOptions
} = {}) {
  if (!wavPath) throw new ConfigError('WAV_PATH_MISSING', 'wavPath is required');
  const capture = await captureUtterance(captureOptions);
  if (capture.durationSec <= minDurationSec) {
    throw new ConfigError('CAPTURE_TOO_SHORT', `captured ${capture.durationSec.toFixed(3)}s, need > ${minDurationSec}s`);
  }
  writeCaptureWav(wavPath, capture.pcm, { sampleRate });
  return { ...capture, wavPath, wavSampleRate: sampleRate };
}
