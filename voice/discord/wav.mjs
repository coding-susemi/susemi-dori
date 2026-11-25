// WAV encoding and 48 kHz stereo -> 16 kHz mono downsampling for captured Discord voice.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const WAV_HEADER_BYTES = 44;
const PCM_FORMAT = 1;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_SAMPLE = BITS_PER_SAMPLE / 8;

export function encodeWav(pcm, { sampleRate, channels }) {
  if (!Buffer.isBuffer(pcm)) throw new TypeError('pcm must be a Buffer');
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) throw new RangeError(`invalid sampleRate: ${sampleRate}`);
  if (!Number.isInteger(channels) || channels <= 0) throw new RangeError(`invalid channels: ${channels}`);
  const blockAlign = channels * BYTES_PER_SAMPLE;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(PCM_FORMAT, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function writeWavFile(path, pcm, { sampleRate, channels }) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, encodeWav(pcm, { sampleRate, channels }));
  return path;
}

/**
 * Box-filter downsampler: 3 stereo frames at 48 kHz become 1 mono sample at 16 kHz.
 * Leftover bytes shorter than one 3-frame group are carried into the next push.
 */
export function createPcm16kDownmixer() {
  let carry = Buffer.alloc(0);
  return {
    push(pcm48Stereo) {
      const source = carry.length > 0 ? Buffer.concat([carry, pcm48Stereo]) : pcm48Stereo;
      const groups = Math.floor(source.length / 12);
      const mono = Buffer.alloc(groups * BYTES_PER_SAMPLE);
      for (let group = 0; group < groups; group += 1) {
        const base = group * 12;
        const sum =
          source.readInt16LE(base) +
          source.readInt16LE(base + 2) +
          source.readInt16LE(base + 4) +
          source.readInt16LE(base + 6) +
          source.readInt16LE(base + 8) +
          source.readInt16LE(base + 10);
        mono.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(sum / 6))), group * BYTES_PER_SAMPLE);
      }
      carry = source.subarray(groups * 12);
      return mono;
    },
  };
}
