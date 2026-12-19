import { counter } from "./events.mjs";

export const PCM = Object.freeze({ sampleRate: 48_000, channels: 2, bytesPerSample: 2 });
export const FRAME_MS = 20;
export const FRAME_BYTES = 3_840;

// Transport sequence/time are metadata, never regenerated from a local wall clock.
export function canonicalFrame(frame) {
  counter(frame.sequence);
  counter(frame.timestamp);
  if (frame.sampleRate !== PCM.sampleRate || frame.channels !== PCM.channels ||
      frame.encoding !== "s16le" || !(frame.pcm instanceof Uint8Array) ||
      frame.pcm.byteLength !== FRAME_BYTES) throw new TypeError("Expected 20 ms 48k stereo s16le PCM");
  return { ...frame, pcm: Buffer.from(frame.pcm) };
}

export function rms(frame) {
  let sum = 0;
  for (let i = 0; i < frame.pcm.length; i += 2) sum += (frame.pcm.readInt16LE(i) / 32768) ** 2;
  return Math.sqrt(sum / (frame.pcm.length / 2));
}

// A six-sample box filter combines downmix and 3:1 decimation. Conversion belongs
// here, so neither Discord nor STT providers can change the canonical wire format.
export function toAsr(frame) {
  const pcm = Buffer.alloc(640);
  for (let sample = 0; sample < 320; sample++) {
    let sum = 0;
    for (let j = 0; j < 6; j++) sum += frame.pcm.readInt16LE(sample * 12 + j * 2);
    pcm.writeInt16LE(Math.round(sum / 6), sample * 2);
  }
  return { pcm, sampleRate: 16_000, channels: 1, encoding: "s16le",
    sequence: frame.sequence, timestamp: frame.timestamp };
}

// XTTS's pinned stream is 24 kHz mono PCM16. Duplicate samples/channels at the
// adapter boundary; keep incomplete 20 ms output frames until the next chunk.
export class TtsFrames {
  #pending = Buffer.alloc(0);
  #sequence = 0;
  constructor(timestamp) { counter(timestamp); this.timestamp = timestamp; }
  push(chunk, final = false) {
    if (chunk.sampleRate !== 24_000 || chunk.channels !== 1 || chunk.encoding !== "s16le" ||
        !(chunk.pcm instanceof Uint8Array) || chunk.pcm.byteLength % 2) {
      throw new TypeError("Expected XTTS 24k mono s16le PCM");
    }
    const source = Buffer.from(chunk.pcm);
    const converted = Buffer.alloc(source.length * 4);
    for (let i = 0; i < source.length; i += 2) {
      const value = source.readInt16LE(i);
      for (let j = 0; j < 4; j++) converted.writeInt16LE(value, i * 4 + j * 2);
    }
    this.#pending = Buffer.concat([this.#pending, converted]);
    const frames = [];
    while (this.#pending.length >= FRAME_BYTES || (final && this.#pending.length)) {
      const pcm = Buffer.alloc(FRAME_BYTES);
      this.#pending.copy(pcm, 0, 0, FRAME_BYTES);
      const validBytes = Math.min(this.#pending.length, FRAME_BYTES);
      this.#pending = this.#pending.subarray(validBytes);
      frames.push({ pcm, sampleRate: PCM.sampleRate, channels: PCM.channels, encoding: "s16le",
        sequence: this.#sequence, timestamp: this.timestamp + this.#sequence++ * FRAME_MS,
        validBytes });
    }
    return frames;
  }
}

export { createHighPassFilter, NOISE_GUARD_DEFAULTS } from "./noise-guard.mjs";
