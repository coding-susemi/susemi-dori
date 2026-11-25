// Boundary parse for a recorded owner utterance. The CLI validates the file before it opens a
// voice connection or spawns a model worker, so a bad path never reaches Discord or WSL.
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { E2E_CODES, RoundtripError } from './errors.mjs';

const WAV_HEADER_BYTES = 12;

export function wavDurationMs(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < WAV_HEADER_BYTES) return 0;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return 0;
  let offset = WAV_HEADER_BYTES;
  let byteRate = 0;
  let dataBytes = 0;
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    if (chunkId === 'fmt ' && chunkSize >= 16 && offset + 20 <= buffer.length) {
      byteRate = buffer.readUInt32LE(offset + 16);
    } else if (chunkId === 'data') {
      dataBytes = chunkSize;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  return byteRate > 0 && dataBytes > 0 ? Math.ceil((dataBytes / byteRate) * 1000) : 0;
}

export function readRecordedInput(wavPath) {
  const target = resolve(wavPath);
  let info;
  try {
    info = statSync(target);
  } catch (error) {
    throw new RoundtripError(E2E_CODES.INPUT_WAV_NOT_FOUND, `cannot read --input-wav ${target}: ${error.code ?? error.message}`);
  }
  const header = readFileSync(target).subarray(0, WAV_HEADER_BYTES);
  if (info.size <= WAV_HEADER_BYTES
    || header.toString('ascii', 0, 4) !== 'RIFF'
    || header.toString('ascii', 8, 12) !== 'WAVE') {
    throw new RoundtripError(E2E_CODES.INPUT_WAV_INVALID, `--input-wav is not a RIFF/WAVE recording: ${target}`);
  }
  return { mode: 'file', wavPath: target, bytes: info.size };
}
