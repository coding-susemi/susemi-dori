import { counter, fields, identifier } from "./events.mjs";

// Initial internal admission policy, not a limit on available call features.
export const RESOURCE_POLICY = Object.freeze({
  maxInFlight: 1,
  queueDepth: 8,
  pcmSecondsPerUtterance: 30,
  sessionAudioBytes: 64 * 1024 ** 2,
});

export class CongestionError extends Error {
  constructor(resource, limit, attempted) {
    super(`Congestion: ${resource} limit ${limit}, attempted ${attempted}`);
    this.name = "CongestionError";
    this.code = "CONGESTION";
    this.resource = resource;
    this.limit = limit;
    this.attempted = attempted;
  }
}

// Both captured and generated PCM must use this one session budget.
export class AudioBudget {
  #streams = new Map();
  #bytes = 0;

  get bytes() { return this.#bytes; }

  append(id, pcm, format) {
    identifier(id);
    fields(format, ["sampleRate", "channels", "bytesPerSample"]);
    Object.values(format).forEach((value) => counter(value, 1));
    if (!(pcm instanceof Uint8Array)) throw new TypeError("PCM must be bytes");
    const frameBytes = format.channels * format.bytesPerSample;
    const bytesPerSecond = format.sampleRate * frameBytes;
    counter(frameBytes, 1);
    counter(bytesPerSecond, 1);
    if (pcm.byteLength % frameBytes) throw new TypeError("Incomplete PCM frame");
    const prior = this.#streams.get(id);
    if (prior && Object.keys(format).some((key) => prior.format[key] !== format[key])) {
      throw new TypeError("PCM format changed within utterance");
    }
    const utteranceBytes = (prior?.bytes ?? 0) + pcm.byteLength;
    const duration = utteranceBytes / bytesPerSecond;
    if (duration > RESOURCE_POLICY.pcmSecondsPerUtterance) {
      throw new CongestionError("pcmSecondsPerUtterance", RESOURCE_POLICY.pcmSecondsPerUtterance, duration);
    }
    const total = this.#bytes + pcm.byteLength;
    if (total > RESOURCE_POLICY.sessionAudioBytes) {
      throw new CongestionError("sessionAudioBytes", RESOURCE_POLICY.sessionAudioBytes, total);
    }
    // Copy only after all checks; refused reservations leave all existing audio intact.
    const chunk = Buffer.from(pcm);
    const stream = prior ?? { format: { ...format }, bytes: 0, chunks: [] };
    stream.chunks.push(chunk);
    stream.bytes = utteranceBytes;
    this.#streams.set(id, stream);
    this.#bytes = total;
    return { bytes: utteranceBytes, seconds: duration, sessionBytes: total };
  }

  release(id) {
    const stream = this.#streams.get(id);
    if (!stream) return;
    this.#bytes -= stream.bytes;
    this.#streams.delete(id);
  }

  clear() {
    this.#streams.clear();
    this.#bytes = 0;
  }
}
