import { parts } from './wire.mjs';

// agy.exe 1.6.1 hardcodes ToolConfig.McpToolConfig.MaxOutputBytes = 0x2800 (10 KiB)
// and silently drops MCP tool inline media larger than that limit, leaving only
// `[Resource offloaded to file:///.../.system_generated/steps/N/media_0.png]`.
// By contrast, ACP `session/prompt` (`server.promptToUserMessage` / `server.inlineMedia`)
// accepts inline `{ type: 'image', data, mimeType }` up to 20 MiB per image and 30 MiB
// total per prompt, passing full pixels directly to Gemini.
export const AGY_MCP_INLINE_MAX_BYTES = 10_240;
export const ACP_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
export const ACP_PROMPT_MEDIA_MAX_BYTES = 30 * 1024 * 1024;
export const SAFE_IMAGE_MAX_BYTES = 19 * 1024 * 1024;
export const SAFE_PROMPT_MEDIA_MAX_BYTES = 28 * 1024 * 1024;

const MAX_ARGS_CHARS = 1_500;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const SUPPORTED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/tiff',
  'image/heic',
  'image/heif',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

function truncate(text, limit) {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars]`;
}

function summarizeArgs(args) {
  try {
    return truncate(JSON.stringify(args ?? {}), MAX_ARGS_CHARS);
  } catch {
    return truncate(String(args), MAX_ARGS_CHARS);
  }
}

export function canonicalImageMime(mimeType) {
  if (typeof mimeType !== 'string') return '';
  const base = mimeType.split(';', 1)[0].trim().toLowerCase();
  if (base === 'image/jpg') return 'image/jpeg';
  return base;
}

export function stripBase64Whitespace(data) {
  return typeof data === 'string' ? data.replace(/[\r\n\t ]+/g, '') : '';
}

export function decodedBase64Bytes(cleanBase64) {
  if (!cleanBase64 || cleanBase64.length % 4 !== 0 || !BASE64_RE.test(cleanBase64)) return -1;
  let pad = 0;
  if (cleanBase64.endsWith('==')) pad = 2;
  else if (cleanBase64.endsWith('=')) pad = 1;
  return (cleanBase64.length / 4) * 3 - pad;
}

export function detectImageMimeFromHeader(header) {
  if (!header || header.length < 2) return null;
  if (header.length >= 8 &&
      header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
      header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) {
    return 'image/png';
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return 'image/jpeg';
  }
  if (header.length >= 6 &&
      header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38 &&
      (header[4] === 0x37 || header[4] === 0x39) && header[5] === 0x61) {
    return 'image/gif';
  }
  if (header.length >= 12 &&
      header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 &&
      header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50) {
    return 'image/webp';
  }
  if (header[0] === 0x42 && header[1] === 0x4d) {
    return 'image/bmp';
  }
  if (header.length >= 4 &&
      ((header[0] === 0x49 && header[1] === 0x49 && header[2] === 0x2a && header[3] === 0x00) ||
       (header[0] === 0x4d && header[1] === 0x4d && header[2] === 0x00 && header[3] === 0x2a))) {
    return 'image/tiff';
  }
  if (header.length >= 12 &&
      header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) {
    const brand = header.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (brand.startsWith('hei') || brand.startsWith('hev') || brand === 'mif1' || brand === 'msf1') return 'image/heif';
  }
  if (header.length >= 4 && header[0] === 0x00 && header[1] === 0x00 &&
      (header[2] === 0x01 || header[2] === 0x02) && header[3] === 0x00) {
    return 'image/x-icon';
  }
  return null;
}

export function inspectImageBlock(block, { maxBytes = SAFE_IMAGE_MAX_BYTES } = {}) {
  const declaredMime = canonicalImageMime(block?.mimeType);
  if (!declaredMime.startsWith('image/')) {
    return { ok: false, reason: `unsupported mimeType ${JSON.stringify(block?.mimeType ?? '')}`, bytes: 0, mimeType: declaredMime };
  }
  const clean = stripBase64Whitespace(block?.data);
  const bytes = decodedBase64Bytes(clean);
  if (bytes <= 0) {
    return { ok: false, reason: 'empty or invalid base64 image data', bytes: 0, mimeType: declaredMime };
  }
  if (bytes > maxBytes) {
    return {
      ok: false,
      reason: `image size ${bytes} bytes exceeds safe inline limit (${maxBytes} bytes)`,
      bytes,
      mimeType: declaredMime,
    };
  }
  // Decode only the first 16 encoded chars (12 raw bytes) to inspect magic signature.
  const header = Buffer.from(clean.slice(0, 16), 'base64');
  const detected = detectImageMimeFromHeader(header);
  const effectiveMime = detected && SUPPORTED_IMAGE_MIMES.has(detected) ? detected : declaredMime;
  if (!SUPPORTED_IMAGE_MIMES.has(effectiveMime)) {
    return { ok: false, reason: `unsupported image format ${effectiveMime}`, bytes, mimeType: effectiveMime };
  }
  if (!detected) {
    return { ok: false, reason: `unrecognized or corrupt binary header for ${effectiveMime}`, bytes, mimeType: effectiveMime };
  }
  return {
    ok: true,
    block: { type: 'image', data: clean, mimeType: effectiveMime },
    bytes,
    mimeType: effectiveMime,
  };
}

export function extractToolImages(message, { maxImageBytes = SAFE_IMAGE_MAX_BYTES } = {}) {
  const blocks = parts(message);
  const textBlocks = [];
  const inlineImages = [];
  const skippedImages = [];
  let totalImageBytes = 0;

  for (const block of blocks) {
    if (block.type === 'text') {
      textBlocks.push(block);
      continue;
    }
    if (block.type === 'image') {
      const checked = inspectImageBlock(block, { maxBytes: maxImageBytes });
      if (checked.ok) {
        inlineImages.push({ block: checked.block, bytes: checked.bytes, mimeType: checked.mimeType });
        totalImageBytes += checked.bytes;
      } else {
        skippedImages.push({ reason: checked.reason, bytes: checked.bytes, mimeType: checked.mimeType });
      }
    }
  }

  return {
    textBlocks,
    inlineImages,
    skippedImages,
    totalImageBytes,
    hasImages: inlineImages.length > 0 || skippedImages.length > 0,
  };
}

export function formatSkippedImages(skippedImages) {
  if (!skippedImages?.length) return '';
  return skippedImages
    .map((s, idx) => `[Inline image #${idx + 1} skipped: ${s.reason}]`)
    .join('\n');
}

export function buildDeferredImagePlaceholder(awaiting, textBlocks, inlineImages, skippedImages = []) {
  const out = [...textBlocks];
  const totalBytes = inlineImages.reduce((sum, item) => sum + item.bytes, 0);
  const summaryLines = [
    `[Image attachment(s) queued for inline delivery: ${inlineImages.length} image(s), ${totalBytes} bytes from ${awaiting.name}. Remaining parallel tool call(s) will finish first, then the host will deliver the image pixels inline.]`,
  ];
  const skippedText = formatSkippedImages(skippedImages);
  if (skippedText) summaryLines.push(skippedText);
  out.push({ type: 'text', text: summaryLines.join('\n') });
  return out;
}

export function buildInlineImagePrompt({
  entries,
  owner = [],
  openGroups = [],
  maxPromptBytes = SAFE_PROMPT_MEDIA_MAX_BYTES,
}) {
  const promptParts = [];
  let deliveredCount = 0;
  let deliveredBytes = 0;
  let skippedCount = 0;

  for (const entry of entries) {
    const { awaiting, textBlocks = [], inlineImages = [], skippedImages = [], isError = false, deferred = false } = entry;
    const headerLines = deferred
      ? [
          '[INLINE IMAGE ATTACHMENT(S) FROM COMPLETED PARALLEL HOST TOOL CALL - DO NOT RE-INVOKE]',
          `Tool: ${awaiting.name}`,
          `Tool Call ID: ${awaiting.id}`,
          `Arguments: ${summarizeArgs(awaiting.arguments)}`,
          `isError: ${isError === true}`,
          `Status: ALREADY COMPLETED on the Senpi host. Its text output was already returned; the inline image(s) from this tool call are attached below. Do NOT invoke ${awaiting.name} again for this step.`,
        ]
      : [
          '[COMPLETED HOST TOOL RESULT WITH INLINE IMAGE(S) - DO NOT RE-INVOKE]',
          `Tool: ${awaiting.name}`,
          `Tool Call ID: ${awaiting.id}`,
          `Arguments: ${summarizeArgs(awaiting.arguments)}`,
          `isError: ${isError === true}`,
          `Status: ALREADY COMPLETED on the Senpi host. Do NOT invoke ${awaiting.name} again for this step; inspect the inline image(s) and result below and continue directly.`,
          'Result:',
        ];
    promptParts.push({ type: 'text', text: headerLines.join('\n') });

    if (!deferred) {
      for (const tb of textBlocks) {
        if (tb?.text) promptParts.push({ type: 'text', text: tb.text });
      }
    }

    const overflowNotes = [];
    for (let i = 0; i < inlineImages.length; i++) {
      const img = inlineImages[i];
      if (deliveredBytes + img.bytes > maxPromptBytes) {
        skippedCount += 1;
        overflowNotes.push(
          `[Inline image #${i + 1} (${img.mimeType}, ${img.bytes} bytes) omitted: prompt inline media budget of ${maxPromptBytes} bytes reached. Read fewer images per turn to view it inline.]`
        );
        continue;
      }
      promptParts.push(img.block);
      deliveredCount += 1;
      deliveredBytes += img.bytes;
    }

    if (skippedImages.length > 0) {
      skippedCount += skippedImages.length;
      promptParts.push({ type: 'text', text: formatSkippedImages(skippedImages) });
    }
    if (overflowNotes.length > 0) {
      promptParts.push({ type: 'text', text: overflowNotes.join('\n') });
    }
  }

  if (openGroups.length > 0 && owner.length === 0) {
    promptParts.push({
      type: 'text',
      text: `\n[OPEN DISCORD REQUESTS]\nUnanswered Discord owner request groups (oldest first): ${JSON.stringify(openGroups)}. Use dori_reply with the newest ID per group when reporting.`,
    });
  }

  if (owner.length > 0) {
    promptParts.push(...owner);
  }

  return { promptParts, deliveredCount, deliveredBytes, skippedCount };
}
