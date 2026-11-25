import { open, stat } from "node:fs/promises";
import { resolve } from "node:path";

export class TtsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "TtsError";
    this.code = code;
  }
}

/** The only approved owner reference: a fixed path relative to the voice root. */
export function approvedReferencePath(voiceDir) {
  return resolve(voiceDir, "models", "fish-speech", "reference-owner.wav");
}

/** Reject any other WAV before an existence check or a worker launch; a different sample is not a substitute. */
export function assertApprovedReferencePath(referenceWav, voiceDir) {
  const approved = approvedReferencePath(voiceDir);
  if (typeof referenceWav !== "string" || !referenceWav || resolve(referenceWav) !== approved) {
    throw new TtsError("REFERENCE_PATH_NOT_APPROVED",
      `REFERENCE_PATH_NOT_APPROVED: ${String(referenceWav)} (approved: ${approved})`);
  }
  return approved;
}

/** Parse the owner reference at the trust boundary; a missing sample is a hold, not a fallback. */
export async function requireOwnerReference(path) {
  let info;
  try {
    info = await stat(path);
  } catch {
    throw new TtsError("PENDING_OWNER_VOICE_SAMPLE", `REFERENCE_AUDIO_MISSING: ${path}`);
  }
  if (!info.isFile() || info.size < 1024) {
    throw new TtsError("PENDING_OWNER_VOICE_SAMPLE", `REFERENCE_AUDIO_MISSING: ${path}`);
  }
  const handle = await open(path, "r");
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await handle.read(header, 0, 12, 0);
    if (bytesRead < 12 || header.toString("ascii", 0, 4) !== "RIFF" ||
        header.toString("ascii", 8, 12) !== "WAVE") {
      throw new TtsError("REFERENCE_AUDIO_INVALID", `REFERENCE_AUDIO_NOT_WAV: ${path}`);
    }
  } finally {
    await handle.close();
  }
  return path;
}
