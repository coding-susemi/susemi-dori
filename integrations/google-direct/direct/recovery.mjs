import { parts } from './wire.mjs';
import { extractToolImages, formatSkippedImages, SAFE_PROMPT_MEDIA_MAX_BYTES } from './vision.mjs';

const MAX_SNAPSHOT_CHARS = 24_000;
const MAX_FIRST_USER_CHARS = 4_000;
const MAX_ENTRY_CHARS = 2_000;
const MAX_ARGS_CHARS = 1_500;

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

function isMonitorNoticeText(text, monitorHeader) {
  return Boolean(
    monitorHeader &&
    typeof text === 'string' &&
    text.startsWith('<system-reminder>') &&
    text.includes(monitorHeader) &&
    text.includes('INBOUND_MSG m='),
  );
}

function formatHistoryEntry(message, monitorHeader, charLimit = MAX_ENTRY_CHARS) {
  if (!message || !['user', 'assistant', 'toolResult'].includes(message.role)) return null;
  const blocks = parts(message);
  const textPieces = [];
  let imageCount = 0;

  for (const block of blocks) {
    if (block.type === 'image') {
      imageCount += 1;
      continue;
    }
    if (block.type === 'text' && block.text) {
      if (message.role === 'user' && isMonitorNoticeText(block.text, monitorHeader)) continue;
      textPieces.push(block.text);
    }
  }

  if (message.role === 'assistant' && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (block?.type === 'toolCall' && block.name) {
        textPieces.push(`[toolCall ${block.name}(${summarizeArgs(block.arguments)})]`);
      }
    }
  }

  if (imageCount > 0) textPieces.push(`[${imageCount} image attachment(s)]`);
  const body = textPieces.join('\n').trim();
  if (!body) return null;

  const label = message.role === 'toolResult'
    ? `toolResult(${message.toolName || message.toolCallId || 'tool'}, isError=${Boolean(message.isError)})`
    : message.role;
  return {
    role: message.role,
    text: `${label}:\n${truncate(body, charLimit)}`,
  };
}

function buildHistorySnapshot(messages, awaiting, result, monitorHeader) {
  const list = Array.isArray(messages) ? messages : [];
  let endIndex = list.lastIndexOf(result);
  if (endIndex < 0 && awaiting?.id) {
    endIndex = list.findLastIndex(m => m?.role === 'toolResult' && m.toolCallId === awaiting.id);
  }
  const prior = endIndex >= 0 ? list.slice(0, endIndex) : list;
  const formatted = [];
  let firstUserRaw = null;
  let firstUserIdx = -1;

  for (const msg of prior) {
    const entry = formatHistoryEntry(msg, monitorHeader, MAX_ENTRY_CHARS);
    if (!entry) continue;
    if (entry.role === 'user' && firstUserIdx < 0) {
      firstUserRaw = msg;
      firstUserIdx = formatted.length;
    }
    formatted.push(entry);
  }

  if (!formatted.length) return '';

  const tail = [];
  let used = 0;
  let startIdx = formatted.length;
  for (let i = formatted.length - 1; i >= 0; i--) {
    const block = formatted[i].text;
    const cost = block.length + 2;
    if (tail.length > 0 && used + cost > MAX_SNAPSHOT_CHARS) break;
    tail.push(block);
    used += cost;
    startIdx = i;
  }
  tail.reverse();

  const sections = [];
  if (startIdx > 0) {
    let omitted = startIdx;
    if (firstUserRaw && firstUserIdx < startIdx) {
      const anchor = formatHistoryEntry(firstUserRaw, monitorHeader, MAX_FIRST_USER_CHARS);
      if (anchor) {
        sections.push(anchor.text);
        omitted -= 1;
      }
    }
    if (omitted > 0) sections.push(`[... ${omitted} earlier message(s) omitted ...]`);
  }
  sections.push(...tail);
  return sections.join('\n\n');
}

export function buildRecoveryPrompt({
  messages,
  awaiting,
  result,
  extraImageEntries = [],
  owner = [],
  openGroups = [],
  monitorHeader = '',
  maxPromptBytes = SAFE_PROMPT_MEDIA_MAX_BYTES,
}) {
  const snapshot = buildHistorySnapshot(messages, awaiting, result, monitorHeader);
  const promptParts = [];

  const headerLines = [
    '[ACP SESSION RECOVERED AFTER LONG-RUNNING TOOL EXECUTION]',
    'The previous ACP bridge session timed out or closed while the Senpi host was still executing a tool call.',
    'This is a fresh continuation session. Every message and tool call in the read-only history below ALREADY completed on the host.',
    'DO NOT replay, re-run, or re-invoke any prior actions or the completed tool call below.',
  ];
  if (snapshot) {
    headerLines.push(
      '',
      '[READ-ONLY COMPLETED CONVERSATION HISTORY]',
      snapshot,
      '[END READ-ONLY COMPLETED CONVERSATION HISTORY]',
    );
  }
  headerLines.push(
    '',
    '[COMPLETED HOST TOOL RESULT - DO NOT RE-INVOKE]',
    `Tool: ${awaiting.name}`,
    `Tool Call ID: ${awaiting.id}`,
    `Arguments: ${summarizeArgs(awaiting.arguments)}`,
    `isError: ${result.isError === true}`,
    `Status: ALREADY COMPLETED on the Senpi host. Do NOT invoke ${awaiting.name} again for this step; continue directly from the result below.`,
    'Result:',
  );
  promptParts.push({ type: 'text', text: headerLines.join('\n') });

  let usedMediaBytes = 0;
  const appendInlineImages = (inlineImages, skippedImages) => {
    const overflowNotes = [];
    for (let i = 0; i < inlineImages.length; i++) {
      const img = inlineImages[i];
      if (usedMediaBytes + img.bytes > maxPromptBytes) {
        overflowNotes.push(
          `[Inline image #${i + 1} (${img.mimeType}, ${img.bytes} bytes) omitted: prompt inline media budget of ${maxPromptBytes} bytes reached.]`
        );
        continue;
      }
      promptParts.push(img.block);
      usedMediaBytes += img.bytes;
    }
    if (skippedImages.length > 0) {
      promptParts.push({ type: 'text', text: formatSkippedImages(skippedImages) });
    }
    if (overflowNotes.length > 0) {
      promptParts.push({ type: 'text', text: overflowNotes.join('\n') });
    }
  };

  for (const extra of extraImageEntries) {
    if (!extra?.inlineImages?.length && !extra?.skippedImages?.length) continue;
    promptParts.push({
      type: 'text',
      text: [
        '[INLINE IMAGE ATTACHMENT(S) FROM COMPLETED PARALLEL HOST TOOL CALL - DO NOT RE-INVOKE]',
        `Tool: ${extra.awaiting.name}`,
        `Tool Call ID: ${extra.awaiting.id}`,
        `Arguments: ${summarizeArgs(extra.awaiting.arguments)}`,
        `isError: ${extra.isError === true}`,
      ].join('\n'),
    });
    appendInlineImages(extra.inlineImages || [], extra.skippedImages || []);
  }

  const extracted = extractToolImages(result);
  if (extracted.textBlocks.length > 0 || extracted.hasImages) {
    for (const tb of extracted.textBlocks) promptParts.push(tb);
    if (extracted.hasImages) appendInlineImages(extracted.inlineImages, extracted.skippedImages);
  } else {
    promptParts.push({ type: 'text', text: '(empty tool result)' });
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

  return promptParts;
}
