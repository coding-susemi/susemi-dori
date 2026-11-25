/**
 * test-tone.mjs - pure Node WAV synthesis for the Discord voice test clip.
 *
 * No ffmpeg and no network: the RIFF/WAVE bytes are written directly, so the default
 * test clip exists even when the audio pipeline is being validated for the first time.
 * Left and right channels carry different pitches so a stereo path is audible.
 */

const HEADER_BYTES = 44;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_SAMPLE = BITS_PER_SAMPLE / 8;

export const TEST_TONE = Object.freeze({
  sampleRate: 48_000,
  channels: 2,
  seconds: 3,
  frequencyLeft: 440,
  frequencyRight: 660,
  amplitude: 0.25,
  fadeMs: 20,
});

function ascii(buffer, offset, text) {
  buffer.write(text, offset, 'latin1');
}

export function createTestToneWavBuffer(options = {}) {
  const cfg = { ...TEST_TONE, ...options };
  if (!(cfg.sampleRate > 0) || !(cfg.seconds > 0) || !(cfg.channels >= 1)) {
    throw new RangeError(`invalid test tone config: ${JSON.stringify(cfg)}`);
  }
  const frames = Math.round(cfg.sampleRate * cfg.seconds);
  const dataBytes = frames * cfg.channels * BYTES_PER_SAMPLE;
  const buffer = Buffer.alloc(HEADER_BYTES + dataBytes);
  const blockAlign = cfg.channels * BYTES_PER_SAMPLE;

  ascii(buffer, 0, 'RIFF');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  ascii(buffer, 8, 'WAVE');
  ascii(buffer, 12, 'fmt ');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(cfg.channels, 22);
  buffer.writeUInt32LE(cfg.sampleRate, 24);
  buffer.writeUInt32LE(cfg.sampleRate * blockAlign, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(BITS_PER_SAMPLE, 34);
  ascii(buffer, 36, 'data');
  buffer.writeUInt32LE(dataBytes, 40);

  const fadeFrames = Math.max(1, Math.round((cfg.sampleRate * cfg.fadeMs) / 1000));
  const peak = Math.round(cfg.amplitude * 32767);
  const frequencies = [cfg.frequencyLeft, cfg.frequencyRight];
  let offset = HEADER_BYTES;
  for (let frame = 0; frame < frames; frame += 1) {
    const fade = Math.min(1, frame / fadeFrames, (frames - 1 - frame) / fadeFrames);
    for (let channel = 0; channel < cfg.channels; channel += 1) {
      const frequency = frequencies[channel % frequencies.length];
      const sample = peak * fade * Math.sin((2 * Math.PI * frequency * frame) / cfg.sampleRate);
      buffer.writeInt16LE(Math.round(sample), offset);
      offset += BYTES_PER_SAMPLE;
    }
  }
  return buffer;
}
