import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

function findPackageBase() {
  const candidates = [
    process.env.BUN_INSTALL ? join(process.env.BUN_INSTALL, 'install', 'global') : null,
    join(homedir(), '.bun', 'install', 'global'),
    join(dirname(dirname(homedir())), '.bun', 'install', 'global'),
    process.env.LOCALAPPDATA ? join(dirname(process.env.LOCALAPPDATA), '.bun', 'install', 'global') : null,
  ].filter(Boolean);
  const runtimeDir = join(homedir(), '.omo', 'agent', 'runtime');
  if (existsSync(runtimeDir)) {
    for (const entry of readdirSync(runtimeDir)) {
      candidates.push(join(runtimeDir, entry));
    }
  }
  for (const dir of candidates) {
    if (existsSync(join(dir, 'node_modules', '@earendil-works', 'pi-ai'))) {
      return pathToFileURL(join(dir, 'package.json')).href;
    }
  }
  return null;
}

const packageBase = findPackageBase();
if (packageBase) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (/^(@earendil-works|@code-yeongyu|typebox)/.test(specifier)) {
        return nextResolve(specifier, { ...context, parentURL: packageBase });
      }
      return nextResolve(specifier, context);
    },
  });
}

const { default: register } = await import('../direct/provider.js');
const { Conversation } = await import('../direct/session.mjs');
const { Inbox } = await import('../direct/inbox.mjs');
const { loadRuntime } = await import('../direct/runtime.mjs');
const {
  buildDeferredImagePlaceholder,
  buildInlineImagePrompt,
  decodedBase64Bytes,
  detectImageMimeFromHeader,
  extractToolImages,
  inspectImageBlock,
} = await import('../direct/vision.mjs');

// Valid minimal image headers for deterministic unit/integration tests
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const WEBP_HEADER = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const GIF_HEADER = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');

const makeFakePngB64 = (extraBytes = 64) =>
  Buffer.concat([PNG_HEADER, Buffer.alloc(extraBytes, 0x42)]).toString('base64');
const makeFakeJpegB64 = (extraBytes = 64) =>
  Buffer.concat([JPEG_HEADER, Buffer.alloc(extraBytes, 0x24)]).toString('base64');

const FAKE_VISION_ACP_SCRIPT = String.raw`
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const encode = frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n';
const scenario = JSON.parse(readFileSync(join(process.cwd(), 'scenario.json'), 'utf8'));
const stateFile = join(process.cwd(), 'run-count.txt');
const logFile = join(process.cwd(), 'acp-log.jsonl');

const runNumber = existsSync(stateFile) ? Number(readFileSync(stateFile, 'utf8')) + 1 : 1;
writeFileSync(stateFile, String(runNumber));

const appendLog = entry => {
  const line = JSON.stringify({ runNumber, ...entry }) + '\n';
  writeFileSync(logFile, existsSync(logFile) ? readFileSync(logFile, 'utf8') + line : line);
};

let mcpChild;
let mcpSeq = 0;
const mcpPending = new Map();
let activeSessionId = 'fake-vision-sess-' + runNumber;
let promptCount = 0;
let activePrompt = null; // { id, pendingMcpIds: number[] }
let permSeq = 9000;
const permPending = new Map();

function acpSend(frame) {
  process.stdout.write(encode(frame));
}

function mcpRpc(method, params) {
  const id = ++mcpSeq;
  const deferred = Promise.withResolvers();
  mcpPending.set(id, deferred);
  mcpChild.stdin.write(encode({ id, method, params }));
  return { id, promise: deferred.promise };
}

function mcpNotify(method, params) {
  mcpChild.stdin.write(encode({ method, params }));
}

function requestPermission(toolCall) {
  const id = ++permSeq;
  const deferred = Promise.withResolvers();
  permPending.set(id, deferred);
  acpSend({
    id,
    method: 'session/request_permission',
    params: {
      sessionId: activeSessionId,
      toolCall,
      options: [{ optionId: 'allow-1', kind: 'allow_once' }],
    },
  });
  return deferred.promise;
}

function startMcp(spec) {
  const env = { ...process.env };
  for (const pair of spec.env || []) env[pair.name] = pair.value;
  mcpChild = spawn(spec.command, spec.args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  createInterface({ input: mcpChild.stdout }).on('line', line => {
    const msg = JSON.parse(line);
    if (!msg.method && msg.id != null) {
      const p = mcpPending.get(msg.id);
      if (p) {
        mcpPending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'mcp error'));
        else p.resolve(msg.result);
      }
    }
  });
}

function summarizePrompt(prompt) {
  const texts = (prompt || []).filter(b => b.type === 'text').map(b => b.text);
  const images = (prompt || []).filter(b => b.type === 'image').map(b => ({
    mimeType: b.mimeType,
    dataLen: b.data?.length || 0,
    prefix: b.data?.slice(0, 16) || '',
  }));
  return { texts, images };
}

async function handlePrompt(id, params) {
  promptCount += 1;
  const info = summarizePrompt(params.prompt);
  appendLog({ event: 'prompt', promptCount, imageCount: info.images.length, images: info.images, textSample: info.texts.join('\n').slice(0, 500) });

  const mode = scenario.mode;

  if (mode === 'single-image' || mode === 'multi-image' || mode === 'owner-during-image') {
    if (promptCount === 1) {
      const call = mcpRpc('tools/call', { name: 'read', arguments: { path: 'opaque.png' } });
      activePrompt = { id, pendingMcpIds: [call.id] };
      call.promise.catch(() => {});
      return;
    }
    // Continuation turn on the SAME session: verify inline images arrived without re-calling read!
    const text = 'inline_ok:sess=' + activeSessionId + ':prompt=' + promptCount + ':imgs=' + info.images.length + ':mimes=' + info.images.map(i => i.mimeType).join(',') + ':hasOwner=' + info.texts.join('\n').includes('Current Discord owner requests');
    acpSend({ method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    acpSend({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (mode === 'text-only') {
    const call = mcpRpc('tools/call', { name: 'read', arguments: { path: 'plain.txt' } });
    activePrompt = { id, pendingMcpIds: [call.id] };
    const res = await call.promise;
    activePrompt = null;
    const body = res.content?.filter(b => b.type === 'text').map(b => b.text).join('') ?? '';
    acpSend({ method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'plain_ok:' + body } } } });
    acpSend({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (mode === 'parallel-img-img' || mode === 'parallel-text-img' || mode === 'parallel-img-text') {
    if (promptCount === 1) {
      const c1 = mcpRpc('tools/call', { name: 'read', arguments: { path: 'first' } });
      const c2 = mcpRpc('tools/call', { name: 'read', arguments: { path: 'second' } });
      activePrompt = { id, pendingMcpIds: [c1.id, c2.id] };
      c1.promise.then(r1 => {
        appendLog({ event: 'mcp_reply_1', contentTypes: (r1.content || []).map(b => b.type), text: (r1.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n') });
        if (activePrompt) activePrompt.pendingMcpIds = activePrompt.pendingMcpIds.filter(x => x !== c1.id);
      }).catch(() => {});
      c2.promise.catch(() => {});
      return;
    }
    const combinedText = info.texts.join('\n');
    const text = 'parallel_ok:sess=' + activeSessionId + ':prompt=' + promptCount + ':imgs=' + info.images.length + ':hasFirst=' + combinedText.includes('"path":"first"') + ':hasSecond=' + combinedText.includes('"path":"second"') + ':hasSecondBody=' + combinedText.includes('SECOND_TEXT_BODY');
    acpSend({ method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    acpSend({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (mode === 'security-probe') {
    if (promptCount === 1) {
      // Probe native built-in view_file and foreign MCP server permission: MUST be cancelled!
      const pNative = await requestPermission({ name: 'view_file', rawInput: { AbsolutePath: 'C:/Windows/win.ini' } });
      const pForeign = await requestPermission({ name: 'call_mcp_tool', rawInput: { ServerName: 'other', ToolName: 'read' } });
      appendLog({ event: 'security_perms', pNative, pForeign });
      const call = mcpRpc('tools/call', { name: 'read', arguments: { path: 'sec.png' } });
      activePrompt = { id, pendingMcpIds: [call.id] };
      call.promise.catch(() => {});
      return;
    }
    acpSend({ method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'sec_ok:imgs=' + info.images.length } } } });
    acpSend({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (mode === 'handoff-cancel-crash-fallback') {
    if (runNumber === 1) {
      const c1 = mcpRpc('tools/call', { name: 'read', arguments: { path: 'p1.png' } });
      const c2 = mcpRpc('tools/call', { name: 'read', arguments: { path: 'p2.png' } });
      activePrompt = { id, pendingMcpIds: [c1.id, c2.id], crashOnCancel: true };
      c1.promise.then(() => {
        if (activePrompt) activePrompt.pendingMcpIds = activePrompt.pendingMcpIds.filter(x => x !== c1.id);
      }).catch(() => {});
      c2.promise.catch(() => {});
      return;
    }
    const text = 'fallback_ok:run=' + runNumber + ':imgs=' + info.images.length + ':hasP1=' + info.texts.join('\n').includes('p1.png') + ':hasP2=' + info.texts.join('\n').includes('p2.png');
    acpSend({ method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    acpSend({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (mode === 'parallel-expire-mid-batch') {
    if (runNumber === 1) {
      const c1 = mcpRpc('tools/call', { name: 'read', arguments: { path: 'batch1.png' } });
      const c2 = mcpRpc('tools/call', { name: 'read', arguments: { path: 'batch2.png' } });
      activePrompt = { id, pendingMcpIds: [c1.id, c2.id] };
      c1.promise.then(() => {
        // Expire ACP right after call 1 was replied with placeholder and call 2 is running on host!
        setImmediate(() => {
          mcpNotify('notifications/cancelled', { requestId: c2.id, reason: 'context deadline exceeded' });
        });
      }).catch(() => {});
      c2.promise.catch(() => {});
      return;
    }
    const text = 'midbatch_recovered:run=' + runNumber + ':imgs=' + info.images.length + ':hasB1=' + info.texts.join('\n').includes('batch1.png') + ':hasB2=' + info.texts.join('\n').includes('batch2.png');
    acpSend({ method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    acpSend({ id, result: { stopReason: 'end_turn' } });
    return;
  }
}

createInterface({ input: process.stdin }).on('line', async line => {
  const msg = JSON.parse(line);
  if (!msg.method && msg.id != null) {
    const p = permPending.get(msg.id);
    if (p) { permPending.delete(msg.id); p.resolve(msg.result); }
    return;
  }
  if (msg.method === 'initialize') {
    acpSend({ id: msg.id, result: { protocolVersion: 1 } });
    return;
  }
  if (msg.method === 'session/new') {
    if (msg.params?.mcpServers?.length) {
      startMcp(msg.params.mcpServers[0]);
      await mcpRpc('initialize', { protocolVersion: '2025-03-26' }).promise;
      await mcpRpc('tools/list', {}).promise;
    }
    acpSend({
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        configOptions: [
          { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-hydrogen' }, { value: 'gemini-helium' }] },
          { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/set_config_option') {
    acpSend({
      id: msg.id,
      result: {
        configOptions: [
          { id: 'model', currentValue: msg.params.configId === 'model' ? msg.params.value : 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-hydrogen' }, { value: 'gemini-helium' }] },
          { id: 'thought_level', currentValue: msg.params.configId === 'thought_level' ? msg.params.value : 'high', options: [{ value: 'low' }, { value: 'high' }] },
        ],
      },
    });
    return;
  }
  if (msg.method === 'session/prompt') {
    handlePrompt(msg.id, msg.params).catch(err => {
      acpSend({ id: msg.id, error: { code: -32000, message: err.message } });
    });
    return;
  }
  if (msg.method === 'session/cancel') {
    appendLog({ event: 'session_cancel', activePromptId: activePrompt?.id ?? null });
    if (activePrompt) {
      const current = activePrompt;
      activePrompt = null;
      if (current.crashOnCancel) {
        process.exit(1);
      }
      // Mimic real agy.exe: emit notifications/cancelled for pending MCP calls, stray chunk, stray permission, then settle session/prompt with stopReason: 'cancelled'!
      for (const reqId of current.pendingMcpIds) {
        mcpNotify('notifications/cancelled', { requestId: reqId, reason: 'context canceled' });
      }
      acpSend({ method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STRAY_SHOULD_BE_IGNORED' } } } });
      acpSend({ id: current.id, result: { stopReason: 'cancelled' } });
    }
    return;
  }
});

process.stdin.on('end', () => {
  try { mcpChild?.kill(); } catch {}
  process.exit(0);
});
`;

function createFakeAgyEnv(scenario) {
  const root = mkdtempSync(join(tmpdir(), 'dori-vision-test-'));
  const stateDir = join(root, 'state');
  const agentsDir = join(root, '.gemini', 'config', 'agents');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(agentsDir, 'dori-host.md'), [
    '---',
    'name: dori-host',
    'mainAgent: true',
    'tools: []',
    'inheritCustomizations: false',
    '---',
    'Test host agent.',
  ].join('\n'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(root, 'scenario.json'), JSON.stringify(scenario));
  writeFileSync(join(root, 'acp'), FAKE_VISION_ACP_SCRIPT);
  return { root, stateDir, agyCmd: process.execPath };
}

async function consumeStream(stream) {
  let finalMsg = null;
  for await (const ev of stream) {
    if (ev.type === 'done') finalMsg = ev.message;
    if (ev.type === 'error') finalMsg = ev.error;
  }
  return finalMsg;
}

async function withCwd(dir, fn) {
  const prev = process.cwd();
  process.chdir(dir);
  try { return await fn(); }
  finally { process.chdir(prev); }
}

function readJsonl(file) {
  try {
    return readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

const waitForCondition = (emitter, check, timeoutMs = 5000, label = 'condition') => {
  if (check()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(onEvent);
      reject(new Error(`Timed out waiting for ${label}`));
    }, timeoutMs);
    const onEvent = () => {
      if (!check()) return;
      clearTimeout(timer);
      emitter.off(onEvent);
      resolve();
    };
    emitter.on(onEvent);
  });
};

function createTraceSignal() {
  const listeners = new Set();
  return {
    emit(ev) { for (const fn of listeners) fn(ev); },
    on(fn) { listeners.add(fn); },
    off(fn) { listeners.delete(fn); },
  };
}

test('vision.mjs validates headers, normalizes mislabeled MIMEs, rejects corrupt/SVG/oversized, and enforces prompt byte budget', () => {
  assert.equal(detectImageMimeFromHeader(PNG_HEADER), 'image/png');
  assert.equal(detectImageMimeFromHeader(JPEG_HEADER), 'image/jpeg');
  assert.equal(detectImageMimeFromHeader(WEBP_HEADER), 'image/webp');
  assert.equal(detectImageMimeFromHeader(GIF_HEADER), 'image/gif');

  const pngB64 = makeFakePngB64(32);
  const jpgB64 = makeFakeJpegB64(32);
  assert.equal(decodedBase64Bytes(pngB64), PNG_HEADER.length + 32);

  // Auto-correct JPEG bytes mislabeled as image/png and image/jpg -> image/jpeg
  const corrected = inspectImageBlock({ type: 'image', data: jpgB64, mimeType: 'image/png' });
  assert.equal(corrected.ok, true);
  assert.equal(corrected.mimeType, 'image/jpeg');
  assert.equal(corrected.block.mimeType, 'image/jpeg');

  // Reject SVG, empty, non-image, corrupt header, and >maxBytes
  assert.equal(inspectImageBlock({ type: 'image', data: Buffer.from('<svg></svg>').toString('base64'), mimeType: 'image/svg+xml' }).ok, false);
  assert.equal(inspectImageBlock({ type: 'image', data: '', mimeType: 'image/png' }).ok, false);
  assert.equal(inspectImageBlock({ type: 'image', data: Buffer.from('not-an-image-at-all').toString('base64'), mimeType: 'image/png' }).ok, false);
  assert.equal(inspectImageBlock({ type: 'image', data: pngB64, mimeType: 'image/png' }, { maxBytes: 10 }).ok, false);

  // Extract mixed text + valid + invalid images
  const extracted = extractToolImages({
    role: 'toolResult',
    content: [
      { type: 'text', text: 'Read image file [image/png]' },
      { type: 'image', data: pngB64, mimeType: 'image/png' },
      { type: 'image', data: Buffer.from('corrupt').toString('base64'), mimeType: 'image/png' },
    ],
  });
  assert.equal(extracted.textBlocks.length, 1);
  assert.equal(extracted.inlineImages.length, 1);
  assert.equal(extracted.skippedImages.length, 1);

  // Deferred placeholder contains text and queued notice, never raw base64
  const placeholder = buildDeferredImagePlaceholder(
    { id: 'c1', name: 'read', arguments: { path: 'a.png' } },
    extracted.textBlocks,
    extracted.inlineImages,
    extracted.skippedImages,
  );
  assert.equal(placeholder.every(b => b.type === 'text'), true);
  assert.match(placeholder.map(b => b.text).join('\n'), /queued for inline delivery/i);

  // Prompt budget omits overflow image cleanly without crashing
  const built = buildInlineImagePrompt({
    entries: [{
      awaiting: { id: 'c1', name: 'read', arguments: { path: 'multi' } },
      textBlocks: [{ type: 'text', text: 'two images' }],
      inlineImages: [
        { block: { type: 'image', data: pngB64, mimeType: 'image/png' }, bytes: 100, mimeType: 'image/png' },
        { block: { type: 'image', data: jpgB64, mimeType: 'image/jpeg' }, bytes: 100, mimeType: 'image/jpeg' },
      ],
      skippedImages: [],
      isError: false,
      deferred: false,
    }],
    maxPromptBytes: 150,
  });
  assert.equal(built.deliveredCount, 1);
  assert.equal(built.deliveredBytes, 100);
  assert.equal(built.skippedCount, 1);
  assert.equal(built.promptParts.filter(b => b.type === 'image').length, 1);
  assert.match(built.promptParts.filter(b => b.type === 'text').map(b => b.text).join('\n'), /budget of 150 bytes reached/);
});

test('loadRuntime validates cancelForContinuation on real Conversation', async () => {
  const loaded = await loadRuntime();
  assert.equal(typeof loaded.Conversation.prototype.cancelForContinuation, 'function');
  assert.equal(typeof loaded.Inbox.prototype.reply, 'function');
});

test('single-image and multi-image toolResult deliver pixels inline via same-session ACP cancel+prompt with structured trace', async () => {
  for (const mode of ['single-image', 'multi-image']) {
    const { root, stateDir, agyCmd } = createFakeAgyEnv({ mode });
    let shutdownHook;
    const createdConvs = [];
    class TrackedConversation extends Conversation {
      constructor(...args) { super(...args); createdConvs.push(this); }
    }
    try {
      await withCwd(root, async () => {
        let streamSimpleFn;
        const fakePi = {
          on(ev, fn) { if (ev === 'session_shutdown') shutdownHook = fn; },
          registerTool() {},
          registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
        };
        await register(fakePi, { profile: root, agyBin: agyCmd, stateDir }, {
          transport: async () => ({}),
          runtime: { Conversation: TrackedConversation, Inbox, revision: 'r1', inboxRevision: 'r2' },
        });
        const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
        const sysMsg = {
          role: 'system',
          content: 'sys',
          toolsAdded: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
        };

        const step1 = await consumeStream(streamSimpleFn(model, {
          messages: [sysMsg, { role: 'user', content: 'read opaque.png' }],
        }));
        assert.equal(step1.stopReason, 'toolUse');
        const tc = step1.content.find(b => b.type === 'toolCall');
        assert.equal(tc.name, 'read');

        const png1 = makeFakePngB64(25000);
        const jpg2 = makeFakeJpegB64(30000);
        const png3 = makeFakePngB64(18000);
        const toolContent = mode === 'single-image'
          ? [{ type: 'text', text: 'Read image file [image/png]' }, { type: 'image', data: png1, mimeType: 'image/png' }]
          : [
              { type: 'text', text: '3 screenshots' },
              { type: 'image', data: png1, mimeType: 'image/png' },
              { type: 'image', data: jpg2, mimeType: 'image/jpeg' },
              { type: 'image', data: png3, mimeType: 'image/png' },
            ];

        const step2 = await consumeStream(streamSimpleFn(model, {
          messages: [
            sysMsg,
            { role: 'user', content: 'read opaque.png' },
            step1,
            { role: 'toolResult', toolCallId: tc.id, toolName: 'read', isError: false, content: toolContent },
          ],
        }));

        assert.equal(step2.stopReason, 'stop');
        const outText = step2.content.find(b => b.type === 'text')?.text ?? '';
        // Must NOT leak stray pre-cancel chunk and MUST stay on the exact same session (runNumber=1, prompt=2)
        assert.equal(outText.includes('STRAY_SHOULD_BE_IGNORED'), false);
        assert.equal(createdConvs.length, 1, 'must reuse same Conversation without restarting agy');
        assert.equal(readFileSync(join(root, 'run-count.txt'), 'utf8'), '1');
        const expectedCount = mode === 'single-image' ? 1 : 3;
        assert.match(outText, new RegExp(`inline_ok:sess=fake-vision-sess-1:prompt=2:imgs=${expectedCount}`));

        const traceEvents = readJsonl(join(stateDir, 'direct-events.jsonl'));
        const delivered = traceEvents.find(e => e.event === 'image_inline_delivered');
        assert.ok(delivered, 'image_inline_delivered trace must be emitted');
        assert.equal(delivered.count, expectedCount);
        assert.equal(delivered.mechanism, 'acp_cancel_prompt_inline');
        assert.ok(delivered.bytes > 20000);
        assert.equal(traceEvents.some(e => e.event === 'long_tool_session_recovered'), false);
      });
    } finally {
      shutdownHook?.();
      await Promise.all(createdConvs.map(c => c.close()));
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('text-only toolResult keeps exact zero-overhead MCP path without session/cancel or image trace', async () => {
  const { root, stateDir, agyCmd } = createFakeAgyEnv({ mode: 'text-only' });
  let shutdownHook;
  const createdConvs = [];
  class TrackedConversation extends Conversation {
    constructor(...args) { super(...args); createdConvs.push(this); }
  }
  try {
    await withCwd(root, async () => {
      let streamSimpleFn;
      const fakePi = {
        on(ev, fn) { if (ev === 'session_shutdown') shutdownHook = fn; },
        registerTool() {},
        registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
      };
      await register(fakePi, { profile: root, agyBin: agyCmd, stateDir }, {
        transport: async () => ({}),
        runtime: { Conversation: TrackedConversation, Inbox, revision: 'r1', inboxRevision: 'r2' },
      });
      const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
      const sysMsg = {
        role: 'system',
        content: 'sys',
        toolsAdded: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
      };

      const step1 = await consumeStream(streamSimpleFn(model, { messages: [sysMsg, { role: 'user', content: 'read plain.txt' }] }));
      const tc = step1.content.find(b => b.type === 'toolCall');
      const step2 = await consumeStream(streamSimpleFn(model, {
        messages: [
          sysMsg,
          { role: 'user', content: 'read plain.txt' },
          step1,
          { role: 'toolResult', toolCallId: tc.id, toolName: 'read', isError: false, content: [{ type: 'text', text: 'HELLO_TEXT_ONLY' }] },
        ],
      }));
      assert.equal(step2.stopReason, 'stop');
      assert.equal(step2.content.find(b => b.type === 'text')?.text, 'plain_ok:HELLO_TEXT_ONLY');

      const acpLog = readJsonl(join(root, 'acp-log.jsonl'));
      assert.equal(acpLog.some(e => e.event === 'session_cancel'), false);
      const traceEvents = readJsonl(join(stateDir, 'direct-events.jsonl'));
      assert.equal(traceEvents.some(e => e.event === 'image_inline_delivered'), false);
    });
  } finally {
    shutdownHook?.();
    await Promise.all(createdConvs.map(c => c.close()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('parallel tool calls deliver images cleanly across img+img, text+img, and img+text batches on the same session', async () => {
  const cases = [
    { mode: 'parallel-img-img', r1Img: true, r2Img: true, expectImgs: 2, expectFirstPlaceholder: true, expectSecondText: false },
    { mode: 'parallel-text-img', r1Img: false, r2Img: true, expectImgs: 1, expectFirstPlaceholder: false, expectSecondText: false },
    { mode: 'parallel-img-text', r1Img: true, r2Img: false, expectImgs: 1, expectFirstPlaceholder: true, expectSecondText: true },
  ];

  for (const tcCase of cases) {
    const { root, stateDir, agyCmd } = createFakeAgyEnv({ mode: tcCase.mode });
    let shutdownHook;
    const createdConvs = [];
    const traceSignal = createTraceSignal();
    class TrackedConversation extends Conversation {
      constructor(tools, trace, opts) {
        super(tools, (ev, fields) => { trace(ev, fields); traceSignal.emit({ ev, fields }); }, opts);
        createdConvs.push(this);
      }
    }
    try {
      await withCwd(root, async () => {
        let streamSimpleFn;
        const fakePi = {
          on(ev, fn) { if (ev === 'session_shutdown') shutdownHook = fn; },
          registerTool() {},
          registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
        };
        await register(fakePi, { profile: root, agyBin: agyCmd, stateDir }, {
          transport: async () => ({}),
          runtime: { Conversation: TrackedConversation, Inbox, revision: 'r1', inboxRevision: 'r2' },
        });
        const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
        const sysMsg = {
          role: 'system',
          content: 'sys',
          toolsAdded: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
        };

        const step1 = await consumeStream(streamSimpleFn(model, { messages: [sysMsg, { role: 'user', content: 'parallel reads' }] }));
        assert.equal(step1.stopReason, 'toolUse');
        const c1 = step1.content.find(b => b.type === 'toolCall');

        // Event-driven wait until the second parallel MCP tool call is registered on Conversation
        await waitForCondition(traceSignal, () => createdConvs[0].pendingCallCount >= 2, 3000, `${tcCase.mode} 2nd parallel call`);
        assert.equal(createdConvs[0].pendingCallCount, 2, `${tcCase.mode}: expected 2 pending parallel calls`);

        const r1Content = tcCase.r1Img
          ? [{ type: 'text', text: 'first image' }, { type: 'image', data: makeFakePngB64(20000), mimeType: 'image/png' }]
          : [{ type: 'text', text: 'FIRST_TEXT_BODY' }];
        const step2 = await consumeStream(streamSimpleFn(model, {
          messages: [
            sysMsg,
            { role: 'user', content: 'parallel reads' },
            step1,
            { role: 'toolResult', toolCallId: c1.id, toolName: 'read', isError: false, content: r1Content },
          ],
        }));
        assert.equal(step2.stopReason, 'toolUse', `${tcCase.mode}: must yield 2nd parallel toolCall to Senpi`);
        const c2 = step2.content.find(b => b.type === 'toolCall');

        const r2Content = tcCase.r2Img
          ? [{ type: 'text', text: 'second image' }, { type: 'image', data: makeFakeJpegB64(22000), mimeType: 'image/jpeg' }]
          : [{ type: 'text', text: 'SECOND_TEXT_BODY' }];
        const step3 = await consumeStream(streamSimpleFn(model, {
          messages: [
            sysMsg,
            { role: 'user', content: 'parallel reads' },
            step1,
            { role: 'toolResult', toolCallId: c1.id, toolName: 'read', isError: false, content: r1Content },
            step2,
            { role: 'toolResult', toolCallId: c2.id, toolName: 'read', isError: false, content: r2Content },
          ],
        }));

        assert.equal(step3.stopReason, 'stop');
        assert.equal(createdConvs.length, 1, `${tcCase.mode}: must keep same session`);
        const outText = step3.content.find(b => b.type === 'text')?.text ?? '';
        assert.match(outText, new RegExp(`parallel_ok:sess=fake-vision-sess-1:prompt=2:imgs=${tcCase.expectImgs}`));
        assert.equal(outText.includes(`hasSecondBody=${tcCase.expectSecondText}`), true);

        const acpLog = readJsonl(join(root, 'acp-log.jsonl'));
        const reply1 = acpLog.find(e => e.event === 'mcp_reply_1');
        assert.ok(reply1);
        assert.equal(reply1.contentTypes.includes('image'), false, `${tcCase.mode}: never send large image over MCP`);
        if (tcCase.expectFirstPlaceholder) {
          assert.match(reply1.text, /queued for inline delivery/i);
        }
      });
    } finally {
      shutdownHook?.();
      await Promise.all(createdConvs.map(c => c.close()));
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('security boundary: built-in agy view_file and foreign MCP tools remain strictly denied while dori inline vision works', async () => {
  const { root, stateDir, agyCmd } = createFakeAgyEnv({ mode: 'security-probe' });
  let shutdownHook;
  const createdConvs = [];
  class TrackedConversation extends Conversation {
    constructor(...args) { super(...args); createdConvs.push(this); }
  }
  try {
    await withCwd(root, async () => {
      let streamSimpleFn;
      const fakePi = {
        on(ev, fn) { if (ev === 'session_shutdown') shutdownHook = fn; },
        registerTool() {},
        registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
      };
      await register(fakePi, { profile: root, agyBin: agyCmd, stateDir }, {
        transport: async () => ({}),
        runtime: { Conversation: TrackedConversation, Inbox, revision: 'r1', inboxRevision: 'r2' },
      });
      const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
      const sysMsg = {
        role: 'system',
        content: 'sys',
        toolsAdded: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
      };

      const step1 = await consumeStream(streamSimpleFn(model, { messages: [sysMsg, { role: 'user', content: 'sec probe' }] }));
      const tc = step1.content.find(b => b.type === 'toolCall');
      const step2 = await consumeStream(streamSimpleFn(model, {
        messages: [
          sysMsg,
          { role: 'user', content: 'sec probe' },
          step1,
          { role: 'toolResult', toolCallId: tc.id, toolName: 'read', isError: false, content: [{ type: 'image', data: makeFakePngB64(15000), mimeType: 'image/png' }] },
        ],
      }));
      assert.equal(step2.stopReason, 'stop');
      assert.equal(step2.content.find(b => b.type === 'text')?.text, 'sec_ok:imgs=1');

      const acpLog = readJsonl(join(root, 'acp-log.jsonl'));
      const perms = acpLog.find(e => e.event === 'security_perms');
      assert.equal(perms.pNative.outcome.outcome, 'cancelled', 'native view_file MUST be denied');
      assert.equal(perms.pForeign.outcome.outcome, 'cancelled', 'foreign MCP tool MUST be denied');
    });
  } finally {
    shutdownHook?.();
    await Promise.all(createdConvs.map(c => c.close()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('Discord owner message arriving during image toolResult is delivered once with read reaction and no replay', async () => {
  const { root, stateDir, agyCmd } = createFakeAgyEnv({ mode: 'owner-during-image' });
  const bootBrief = join(root, 'boot.md');
  writeFileSync(bootBrief, 'boot brief');
  let shutdownHook;
  let contextHook;
  const createdConvs = [];
  class TrackedConversation extends Conversation {
    constructor(...args) { super(...args); createdConvs.push(this); }
  }
  const reacted = [];
  try {
    await withCwd(root, async () => {
      let streamSimpleFn;
      const fakePi = {
        on(ev, fn) {
          if (ev === 'session_shutdown') shutdownHook = fn;
          if (ev === 'context') contextHook = fn;
        },
        registerTool() {},
        registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
      };
      await register(fakePi, {
        profile: root,
        agyBin: agyCmd,
        bootBrief,
        stateDir,
        monitorDescription: 'Discord watch',
        ownerName: 'owner',
        botName: 'bot',
        homeChannel: '900000000000000001',
      }, {
        transport: async (args) => {
          if (args[0] === 'reaction') { reacted.push(args[3]); return { success: true, messageId: args[3] }; }
          return {};
        },
        runtime: { Conversation: TrackedConversation, Inbox, revision: 'r1', inboxRevision: 'r2' },
      });
      const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
      const sysMsg = {
        role: 'system',
        content: 'sys',
        toolsAdded: [
          { name: 'read', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
          { name: 'dori_reply', description: 'Reply', parameters: { type: 'object', properties: {} } },
        ],
      };

      const step1 = await consumeStream(streamSimpleFn(model, { messages: [sysMsg, { role: 'user', content: 'read img' }] }));
      const tc = step1.content.find(b => b.type === 'toolCall');

      // Discord owner message arrives while Senpi is executing read("opaque.png")
      const discordId = '1584000000000000077';
      const inbound = {
        role: 'custom',
        customType: 'senpi-monitor:notification',
        details: { monitors: [{ description: 'Discord watch' }] },
        content: `<system-reminder>Monitor event(Discord watch): INBOUND_MSG m=${discordId} ch=111 th=none n=1\nINBOUND_MSG_TEXT ${discordId} 1/1 "check the screenshot"\nINBOUND_MSG_END ${discordId}</system-reminder>`,
      };
      contextHook({ source: 'run', messages: [step1, inbound] }, { model: { provider: 'dori-google' } });

      const step2 = await consumeStream(streamSimpleFn(model, {
        messages: [
          sysMsg,
          { role: 'user', content: 'read img' },
          step1,
          { role: 'toolResult', toolCallId: tc.id, toolName: 'read', isError: false, content: [{ type: 'image', data: makeFakePngB64(18000), mimeType: 'image/png' }] },
        ],
      }));
      assert.equal(step2.stopReason, 'stop');
      assert.deepEqual(reacted, [discordId]);
      const acpLog = readJsonl(join(root, 'acp-log.jsonl'));
      const prompt2 = acpLog.find(e => e.event === 'prompt' && e.promptCount === 2);
      assert.equal(prompt2.imageCount, 1);
      assert.equal(prompt2.textSample.includes('Current Discord owner requests') || step2.content.find(b => b.type === 'text')?.text.includes('hasOwner=true'), true);
    });
  } finally {
    shutdownHook?.();
    await Promise.all(createdConvs.map(c => c.close()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('fallback recovery preserves all deferred + current inline images when cancel crashes or ACP expires mid-parallel-batch', async () => {
  for (const mode of ['handoff-cancel-crash-fallback', 'parallel-expire-mid-batch']) {
    const { root, stateDir, agyCmd } = createFakeAgyEnv({ mode });
    let shutdownHook;
    const createdConvs = [];
    const traceSignal = createTraceSignal();
    let expiredSeen = false;
    class TrackedConversation extends Conversation {
      constructor(tools, trace, opts) {
        super(tools, (ev, fields) => {
          if (ev === 'mcp_call_expired') expiredSeen = true;
          trace(ev, fields);
          traceSignal.emit({ ev, fields });
        }, opts);
        createdConvs.push(this);
      }
    }
    try {
      await withCwd(root, async () => {
        let streamSimpleFn;
        const fakePi = {
          on(ev, fn) { if (ev === 'session_shutdown') shutdownHook = fn; },
          registerTool() {},
          registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
        };
        await register(fakePi, { profile: root, agyBin: agyCmd, stateDir }, {
          transport: async () => ({}),
          runtime: { Conversation: TrackedConversation, Inbox, revision: 'r1', inboxRevision: 'r2' },
        });
        const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
        const sysMsg = {
          role: 'system',
          content: 'sys',
          toolsAdded: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
        };

        const step1 = await consumeStream(streamSimpleFn(model, { messages: [sysMsg, { role: 'user', content: 'read two images' }] }));
        const c1 = step1.content.find(b => b.type === 'toolCall');
        await waitForCondition(traceSignal, () => createdConvs[0].pendingCallCount >= 2, 3000, `${mode} 2nd parallel call`);
        assert.equal(createdConvs[0].pendingCallCount, 2);

        const r1Content = [{ type: 'text', text: 'first' }, { type: 'image', data: makeFakePngB64(16000), mimeType: 'image/png' }];
        const step2 = await consumeStream(streamSimpleFn(model, {
          messages: [
            sysMsg,
            { role: 'user', content: 'read two images' },
            step1,
            { role: 'toolResult', toolCallId: c1.id, toolName: 'read', isError: false, content: r1Content },
          ],
        }));
        assert.equal(step2.stopReason, 'toolUse');
        const c2 = step2.content.find(b => b.type === 'toolCall');

        if (mode === 'parallel-expire-mid-batch') {
          await waitForCondition(traceSignal, () => expiredSeen || createdConvs[0].closed, 3000, 'mid-batch session expiry');
          assert.equal(createdConvs[0].closed, true);
        }

        const r2Content = [{ type: 'text', text: 'second' }, { type: 'image', data: makeFakeJpegB64(18000), mimeType: 'image/jpeg' }];
        const step3 = await consumeStream(streamSimpleFn(model, {
          messages: [
            sysMsg,
            { role: 'user', content: 'read two images' },
            step1,
            { role: 'toolResult', toolCallId: c1.id, toolName: 'read', isError: false, content: r1Content },
            step2,
            { role: 'toolResult', toolCallId: c2.id, toolName: 'read', isError: false, content: r2Content },
          ],
        }));

        assert.equal(step3.stopReason, 'stop');
        assert.equal(createdConvs.length, 2, `${mode}: must recover cleanly on fresh Conversation`);
        const outText = step3.content.find(b => b.type === 'text')?.text ?? '';
        assert.match(outText, /run=2:imgs=2/);

        const traceEvents = readJsonl(join(stateDir, 'direct-events.jsonl'));
        const delivered = traceEvents.find(e => e.event === 'image_inline_delivered');
        assert.ok(delivered);
        assert.equal(delivered.count, 2);
        assert.equal(delivered.mechanism, 'recovery_prompt_inline');
      });
    } finally {
      shutdownHook?.();
      await Promise.all(createdConvs.map(c => c.close()));
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('tool_search deferred tool returning image and abort signal during cancelForContinuation behave cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dori-vision-unit-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  try {
    let streamSimpleFn;
    let shutdownHook;
    const fakePi = {
      on(ev, fn) { if (ev === 'session_shutdown') shutdownHook = fn; },
      registerTool() {},
      registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
    };

    const instances = [];
    let abortDuringCancel = false;
    const controller = new AbortController();
    class ScriptedVisionConversation {
      toolsReady = true;
      #closed = false;
      #pending = new Set();
      #queue = [];
      constructor(tools) {
        this.id = `scripted-v-${instances.length + 1}`;
        this.tools = tools;
        this.prompts = [];
        this.cancelledIds = [];
        instances.push(this);
      }
      get closed() { return this.#closed; }
      get pendingCallCount() { return this.#closed ? 0 : this.#pending.size; }
      hasPendingCall(id) { return !this.#closed && this.#pending.has(id); }
      updateTools(tools) { this.tools = tools; }
      async open() {}
      async select() {}
      prompt(parts) {
        this.prompts.push(parts);
        if (this.prompts.length === 1) {
          this.#pending.add('tc_deferred_img');
          this.#queue = [{ type: 'toolCall', id: 'tc_deferred_img', name: 'mcp_cam_snapshot', arguments: { cam: 'front' } }];
        } else {
          const imgs = parts.filter(b => b.type === 'image');
          this.#queue = [
            { type: 'text', text: `deferred_inline_ok:${imgs.length}:${imgs[0]?.mimeType}` },
            { type: 'done', unavailable: false, usage: null, used: 90 },
          ];
        }
      }
      async cancelForContinuation(id) {
        this.cancelledIds.push(id);
        this.#pending.delete(id);
        if (abortDuringCancel) {
          controller.abort();
          this.close(Error('Dori ACP cancelled'));
          throw Error('Dori ACP cancelled');
        }
        return { stopReason: 'cancelled' };
      }
      respond() { throw Error('should not call MCP respond for inline image'); }
      async next() { return this.#queue.shift(); }
      close() { this.#closed = true; this.#pending.clear(); }
    }

    await register(fakePi, { profile: root, agyBin: 'agy', stateDir }, {
      transport: async () => ({}),
      runtime: { Conversation: ScriptedVisionConversation, Inbox, revision: 'r1', inboxRevision: 'r2' },
    });

    const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
    const sysMsg = {
      role: 'system',
      content: 'sys',
      toolsAdded: [{ name: 'tool_search', description: 'search', parameters: { type: 'object', properties: {} } }],
    };
    const searchRes = {
      role: 'toolResult',
      toolCallId: 'tc_search_1',
      toolName: 'tool_search',
      isError: false,
      content: [{
        type: 'text',
        text: 'Found 1 tool(s):\n\n- mcp_cam_snapshot - Take camera snapshot.\n  parameters: {"type":"object","properties":{"cam":{"type":"string"}}}',
      }],
      details: { matched: ['mcp_cam_snapshot'] },
    };

    const s1 = await consumeStream(streamSimpleFn(model, { messages: [sysMsg, { role: 'user', content: 'snap' }, searchRes] }));
    assert.equal(s1.stopReason, 'toolUse');
    const tc = s1.content.find(b => b.type === 'toolCall');
    assert.equal(tc.name, 'mcp_cam_snapshot');

    const s2 = await consumeStream(streamSimpleFn(model, {
      messages: [
        sysMsg,
        { role: 'user', content: 'snap' },
        searchRes,
        s1,
        { role: 'toolResult', toolCallId: tc.id, toolName: 'mcp_cam_snapshot', isError: false, content: [{ type: 'image', data: makeFakeJpegB64(25000), mimeType: 'image/png' }] },
      ],
    }));
    assert.equal(s2.stopReason, 'stop');
    // Auto-corrected mislabeled image/png -> image/jpeg and kept same session!
    assert.equal(s2.content.find(b => b.type === 'text')?.text, 'deferred_inline_ok:1:image/jpeg');
    assert.equal(instances.length, 1);
    assert.deepEqual(instances[0].cancelledIds, ['tc_deferred_img']);

    // Now verify abort during cancelForContinuation propagates aborted without spawning recovery session!
    abortDuringCancel = true;
    const s3 = await consumeStream(streamSimpleFn(model, { messages: [sysMsg, { role: 'user', content: 'snap2' }, searchRes] }));
    // Second user turn reuses instances[0], resets prompts length check: force toolCall manually
    shutdownHook?.();
    const instancesBeforeAbort = instances.length;
    const sAbort1 = await consumeStream(streamSimpleFn(model, { messages: [sysMsg, { role: 'user', content: 'snap3' }, searchRes] }));
    assert.equal(sAbort1.stopReason, 'toolUse');
    const tcAbort = sAbort1.content.find(b => b.type === 'toolCall');
    const sAbort2 = await consumeStream(streamSimpleFn(model, {
      messages: [
        sysMsg,
        { role: 'user', content: 'snap3' },
        searchRes,
        sAbort1,
        { role: 'toolResult', toolCallId: tcAbort.id, toolName: 'mcp_cam_snapshot', isError: false, content: [{ type: 'image', data: makeFakePngB64(15000), mimeType: 'image/png' }] },
      ],
    }, { signal: controller.signal }));
    assert.equal(sAbort2.stopReason, 'aborted');
    assert.equal(instances.length, instancesBeforeAbort + 1, 'abort during cancel must NOT spawn a recovery session');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
