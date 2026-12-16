import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { crc32, inflateSync } from 'node:zlib';
import { encode, parts } from './direct/wire.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const unsupported = Object.freeze({ ok: false, code: 'VISUAL_OFFLOAD_UNSUPPORTED' });

// Direct captures: non-interlaced 8-bit grayscale, RGB, GA or RGBA. Fail closed
// on other encodings. Validate the compressed scanlines, not just the signature.
function decodablePng(bytes) {
  if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return false;
  const chunks = [];
  let stride, height, ended;
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const end = at + 8 + length;
    if (end + 4 > bytes.length ||
        crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)) return false;
    const tag = bytes.toString('latin1', at + 4, at + 8);
    const data = bytes.subarray(at + 8, end);
    if (at === 8) {
      if (tag !== 'IHDR' || length !== 13 || data[8] !== 8 || data[10] || data[11] || data[12]) return false;
      const channels = new Map([[0, 1], [2, 3], [4, 2], [6, 4]]).get(data[9]);
      const width = data.readUInt32BE();
      height = data.readUInt32BE(4);
      if (!width || !height || !channels) return false;
      stride = 1 + channels * width;
      if (stride * height > 128 * 1024 * 1024) return false;
    } else if (tag === 'IDAT') {
      if (ended) return false;
      chunks.push(data);
    } else if (tag === 'IEND') {
      if (length || end + 4 !== bytes.length || !chunks.length) return false;
      const stream = Buffer.concat(chunks);
      const { buffer, engine } = inflateSync(stream, { maxOutputLength: stride * height, info: true });
      if (engine.bytesWritten !== stream.length || buffer.length !== stride * height) return false;
      for (let row = 0; row < buffer.length; row += stride) {
        if (buffer[row] > 4) return false;
      }
      return true;
    } else {
      if (!/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(tag)) return false;
      ended = chunks.length > 0;
    }
    at = end + 4;
  }
  return false;
}

async function inspect(path, reviewer, signal) {
  if (!Array.isArray(reviewer.model.input) || !reviewer.model.input.includes('image')) return unsupported;
  const png = await readFile(path, { signal });
  if (!decodablePng(png)) return unsupported;
  const content = parts({ content: [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }] });
  const frame = encode({ id: 'visual-preflight', result: { content, isError: false } });
  // The adapter must observe post-serialization reviewer input, not echo an ACK.
  const received = await reviewer.inspectInput(frame, signal);
  signal.throwIfAborted();
  if (!Array.isArray(received) || received.length !== 1) return unsupported;
  const [image] = received;
  if (image.type !== 'image' || image.mimeType !== 'image/png' || typeof image.data !== 'string' ||
      Object.keys(image).some(key => !['type', 'mimeType', 'data'].includes(key))) return unsupported;
  const decoded = Buffer.from(image.data, 'base64');
  const sha256 = digest(png);
  if (image.data !== decoded.toString('base64') || digest(decoded) !== sha256) return unsupported;
  return { ok: true, sha256 };
}

export async function visualPreflight(path, reviewer) {
  const start = performance.now();
  const controller = new AbortController();
  let timer;
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(unsupported);
    }, 4000);
  });
  try {
    const result = await Promise.race([deadline, inspect(path, reviewer, controller.signal)]);
    const elapsedMs = performance.now() - start;
    return result.ok && elapsedMs <= 4000 ? { ...result, elapsedMs } : unsupported;
  } catch (cause) {
    return { ...unsupported, cause };
  } finally {
    clearTimeout(timer);
  }
}

export async function launchVisualBatch(path, reviewer, launch) {
  const result = await visualPreflight(path, reviewer);
  return result.ok ? launch(result) : result;
}
