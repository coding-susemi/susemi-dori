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
const { buildRecoveryPrompt } = await import('../direct/recovery.mjs');

const FAKE_ACP_SCRIPT = String.raw`
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const encode = frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n';
const scenario = JSON.parse(readFileSync(join(process.cwd(), 'scenario.json'), 'utf8'));
const mode = scenario.mode || 'single';
const scenarioStateFile = join(process.cwd(), 'run-count.txt');

let runNumber = existsSync(scenarioStateFile) ? Number(readFileSync(scenarioStateFile, 'utf8')) + 1 : 1;
writeFileSync(scenarioStateFile, String(runNumber));

let mcpChild;
let mcpSeq = 0;
const mcpPending = new Map();
let activeSessionId = 'fake-acp-sess-' + runNumber;
let activePromptId = null;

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

function acpSend(frame) {
  process.stdout.write(encode(frame));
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

async function handlePrompt(id, params) {
  activePromptId = id;
  const promptText = (params.prompt || []).filter(p => p.type === 'text').map(p => p.text).join('\n');

  if (mode === 'single') {
    const call = mcpRpc('tools/call', { name: 'read', arguments: { path: 'demo.txt' } });
    const res = await call.promise;
    const body = res.content?.map(c => c.text).join('') ?? '';
    acpSend({ method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'read:' + body } } } });
    acpSend({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (mode === 'parallel') {
    acpSend({ method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'usage_update', used: 100, size: 1048576 } } });
    const c1 = mcpRpc('tools/call', { name: 'read', arguments: { path: 'first.txt' } });
    const c2 = mcpRpc('tools/call', { name: 'read', arguments: { path: 'second.txt' } });
    const [r1, r2] = await Promise.all([c1.promise, c2.promise]);
    const t1 = r1.content?.map(c => c.text).join('') ?? '';
    const t2 = r2.content?.map(c => c.text).join('') ?? '';
    acpSend({ method: 'session/update', params: { sessionId: activeSessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t1 + '+' + t2 } } } });
    acpSend({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (mode === 'cancel-then-recover') {
    if (runNumber === 1) {
      const call = mcpRpc('tools/call', { name: 'task', arguments: { prompt: 'long subagent job' } });
      call.promise.catch(() => {});
      // Emit notifications/cancelled deterministically as soon as the tool call is dispatched
      setImmediate(() => {
        mcpNotify('notifications/cancelled', { requestId: call.id, reason: 'context deadline exceeded' });
      });
      return;
    }
    // Fresh recovered session: echo back confirmation without re-invoking task!
    const hasCompletedResult = promptText.includes('SUBAGENT_DONE_PAYLOAD_42');
    const hasNonReplayDirective = promptText.includes('ALREADY COMPLETED on the Senpi host');
    acpSend({
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'recovered:' + hasCompletedResult + ':' + hasNonReplayDirective,
          },
        },
      },
    });
    acpSend({ id, result: { stopReason: 'end_turn' } });
    return;
  }

  if (mode === 'ghost-cascade-immediate') {
    const c1 = mcpRpc('tools/call', { name: 'task', arguments: { prompt: 'slow task' } });
    c1.promise.catch(() => {});
    setImmediate(() => {
      const c2 = mcpRpc('tools/call', { name: 'eval', arguments: { code: 'ghost()' } });
      c2.promise.catch(() => {});
    });
    return;
  }

  if (mode === 'post-timeout-usage') {
    const c1 = mcpRpc('tools/call', { name: 'task', arguments: { prompt: 'slow task' } });
    c1.promise.catch(() => {});
    setImmediate(() => {
      acpSend({
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: { sessionUpdate: 'usage_update', used: 250000, size: 1048576 },
        },
      });
    });
    return;
  }

  if (mode === 'ghost-permission') {
    const c1 = mcpRpc('tools/call', { name: 'task', arguments: { prompt: 'slow task' } });
    c1.promise.catch(() => {});
    setImmediate(() => {
      acpSend({
        id: 999,
        method: 'session/request_permission',
        params: {
          sessionId: activeSessionId,
          toolCall: { name: 'call_mcp_tool', args: { ServerName: 'dori', ToolName: 'eval' } },
          options: [{ kind: 'allow_once', optionId: 'allow-1' }],
        },
      });
    });
    return;
  }

  if (mode === 'acp-end-with-pending') {
    const c1 = mcpRpc('tools/call', { name: 'task', arguments: { prompt: 'slow task' } });
    c1.promise.catch(() => {});
    setImmediate(() => {
      acpSend({ id, result: { stopReason: 'end_turn' } });
    });
    return;
  }
}

function shutdownChildAndExit() {
  if (mcpChild && mcpChild.exitCode === null) {
    mcpChild.once('close', () => process.exit(0));
    mcpChild.kill();
  } else {
    process.exit(0);
  }
}

createInterface({ input: process.stdin }).on('line', async line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    acpSend({ id: msg.id, result: { protocolVersion: 1 } });
  } else if (msg.method === 'session/new') {
    if (msg.params?.mcpServers?.length) {
      startMcp(msg.params.mcpServers[0]);
      await mcpRpc('initialize', { protocolVersion: '2025-11-25' }).promise;
      await mcpRpc('tools/list', {}).promise;
    }
    acpSend({
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        configOptions: [
          { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-hydrogen' }] },
          { id: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] },
        ],
      },
    });
  } else if (msg.method === 'session/set_config_option') {
    acpSend({
      id: msg.id,
      result: {
        configOptions: [
          { id: 'model', currentValue: msg.params.configId === 'model' ? msg.params.value : 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-hydrogen' }] },
          { id: 'thought_level', currentValue: msg.params.configId === 'thought_level' ? msg.params.value : 'high', options: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] },
        ],
      },
    });
  } else if (msg.method === 'session/prompt') {
    handlePrompt(msg.id, msg.params).catch(err => {
      acpSend({ id: msg.id, error: { code: -32000, message: err.message } });
    });
  } else if (msg.method === 'session/cancel') {
    shutdownChildAndExit();
  }
});

process.stdin.on('end', () => {
  shutdownChildAndExit();
});
`;

function createFakeProfile(prefix, mode) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const agentDir = join(root, '.gemini', 'config', 'agents');
  const stateDir = join(root, 'state');
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(agentDir, 'dori-host.md'),
    '---\nname: dori-host\nmainAgent: true\ntools: []\ninheritCustomizations: false\n---\nTest agent\n',
  );
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(root, 'scenario.json'), JSON.stringify({ mode }));
  writeFileSync(join(root, 'acp'), FAKE_ACP_SCRIPT);
  return { root, stateDir, mode };
}

async function withFakeAcpEnv(profile, fn) {
  const origCwd = process.cwd();
  process.chdir(profile.root);
  try {
    return await fn();
  } finally {
    process.chdir(origCwd);
    rmSync(profile.root, { recursive: true, force: true });
  }
}

function readTraceEvents(stateDir) {
  const file = join(stateDir, 'direct-events.jsonl');
  return readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
}

function consumeStream(stream) {
  return (async () => {
    let finalMsg;
    for await (const ev of stream) {
      if (ev.type === 'done') finalMsg = ev.message;
      if (ev.type === 'error') finalMsg = ev.error;
    }
    return finalMsg ?? await stream.result();
  })();
}

test('real Conversation handles normal single tool call and parallel tool calls without interference', async () => {
  const profileSingle = createFakeProfile('dori-conv-single-', 'single');
  await withFakeAcpEnv(profileSingle, async () => {
    const traces = [];
    const conv = new Conversation(
      [{ name: 'read', description: 'read', inputSchema: { type: 'object', properties: {} } }],
      (event, fields) => traces.push({ event, ...fields }),
      { profile: profileSingle.root, agyBin: process.execPath },
    );
    try {
      await conv.open('sys', 'gemini-4-neon', 'high');
      conv.prompt([{ type: 'text', text: 'read demo' }]);
      const ev1 = await conv.next();
      assert.equal(ev1.type, 'toolCall');
      assert.equal(ev1.name, 'read');
      assert.equal(conv.hasPendingCall(ev1.id), true);
      assert.equal(conv.hasPendingCall('unknown_id'), false);
      assert.throws(() => conv.respond('unknown_id', [{ type: 'text', text: 'x' }], false),
        /No matching pending MCP tool\. Not replaying it\./);

      conv.respond(ev1.id, [{ type: 'text', text: 'hello' }], false);
      assert.equal(conv.hasPendingCall(ev1.id), false);

      const ev2 = await conv.next();
      assert.equal(ev2.type, 'text');
      assert.equal(ev2.text, 'read:hello');
      const ev3 = await conv.next();
      assert.equal(ev3.type, 'done');
      assert.equal(traces.some(t => t.event === 'mcp_call_expired'), false);
    } finally {
      await conv.close();
    }
  });

  const profileParallel = createFakeProfile('dori-conv-parallel-', 'parallel');
  await withFakeAcpEnv(profileParallel, async () => {
    const traces = [];
    const conv = new Conversation(
      [{ name: 'read', description: 'read', inputSchema: { type: 'object', properties: {} } }],
      (event, fields) => traces.push({ event, ...fields }),
      { profile: profileParallel.root, agyBin: process.execPath },
    );
    try {
      await conv.open('sys', 'gemini-4-neon', 'high');
      conv.prompt([{ type: 'text', text: 'read two files in parallel' }]);
      let ev = await conv.next();
      if (ev.type === 'usage') ev = await conv.next();
      assert.equal(ev.type, 'toolCall');
      assert.equal(ev.arguments.path, 'first.txt');
      assert.equal(conv.hasPendingCall(ev.id), true);

      conv.respond(ev.id, [{ type: 'text', text: 'A' }], false);
      const ev2 = await conv.next();
      assert.equal(ev2.type, 'toolCall');
      assert.equal(ev2.arguments.path, 'second.txt');
      assert.equal(conv.hasPendingCall(ev2.id), true);

      conv.respond(ev2.id, [{ type: 'text', text: 'B' }], false);
      const ev3 = await conv.next();
      assert.equal(ev3.type, 'text');
      assert.equal(ev3.text, 'A+B');
      const ev4 = await conv.next();
      assert.equal(ev4.type, 'done');
      assert.equal(traces.some(t => t.event === 'mcp_call_expired'), false);
    } finally {
      await conv.close();
    }
  });
});

test('real Conversation expires cleanly on notifications/cancelled, blocks direct respond(), and stops ghost cascades', async () => {
  const profileCancel = createFakeProfile('dori-conv-cancel-', 'cancel-then-recover');
  await withFakeAcpEnv(profileCancel, async () => {
    const traces = [];
    let expireResolve;
    const expired = new Promise(resolve => { expireResolve = resolve; });
    const conv = new Conversation(
      [{ name: 'task', description: 'task', inputSchema: { type: 'object', properties: {} } }],
      (event, fields) => {
        traces.push({ event, ...fields });
        if (event === 'mcp_call_expired') expireResolve(fields);
      },
      { profile: profileCancel.root, agyBin: process.execPath },
    );
    try {
      await conv.open('sys', 'gemini-4-neon', 'high');
      conv.prompt([{ type: 'text', text: 'run long task' }]);
      const tc = await conv.next();
      assert.equal(tc.type, 'toolCall');
      assert.equal(tc.name, 'task');

      const exp = await expired;
      assert.equal(exp.id, tc.id);
      assert.equal(exp.name, 'task');
      assert.match(exp.reason, /mcp_cancelled:context deadline exceeded/);
      assert.equal(conv.closed, true);
      assert.equal(conv.hasPendingCall(tc.id), false);
      assert.throws(
        () => conv.respond(tc.id, [{ type: 'text', text: 'late result' }], false),
        /No matching pending MCP tool\. Not replaying it\./,
      );
    } finally {
      await conv.close();
    }
  });

  // Fallback ghost cascade guard when notifications/cancelled is absent and clock exceeds cascadeMinAgeMs
  const profileGhost = createFakeProfile('dori-conv-ghost-', 'ghost-cascade-immediate');
  await withFakeAcpEnv(profileGhost, async () => {
    const traces = [];
    let fakeClock = 1_000_000;
    let expireResolve;
    const expired = new Promise(resolve => { expireResolve = resolve; });
    const conv = new Conversation(
      [
        { name: 'task', description: 'task', inputSchema: { type: 'object', properties: {} } },
        { name: 'eval', description: 'eval', inputSchema: { type: 'object', properties: {} } },
      ],
      (event, fields) => {
        traces.push({ event, ...fields });
        if (event === 'tool') fakeClock += 185_000; // simulate 185s elapsed before ghost call arrives
        if (event === 'mcp_call_expired') expireResolve(fields);
      },
      { profile: profileGhost.root, agyBin: process.execPath, now: () => fakeClock, cascadeMinAgeMs: 30_000 },
    );
    try {
      await conv.open('sys', 'gemini-4-neon', 'high');
      conv.prompt([{ type: 'text', text: 'run long task' }]);
      const tc = await conv.next();
      assert.equal(tc.name, 'task');

      const exp = await expired;
      assert.equal(exp.reason, 'ghost_tool_cascade');
      assert.equal(exp.ghostTool, 'eval');
      assert.equal(conv.closed, true);
      assert.equal(conv.hasPendingCall(tc.id), false);
      // Ghost eval tool was NOT emitted as a toolCall event to provider!
      assert.equal(traces.filter(t => t.event === 'tool').length, 1);
    } finally {
      await conv.close();
    }
  });

  // Fallback post-timeout usage_update cascade guard
  const profileUsage = createFakeProfile('dori-conv-usage-cascade-', 'post-timeout-usage');
  await withFakeAcpEnv(profileUsage, async () => {
    let fakeClock = 2_000_000;
    let expireResolve;
    const expired = new Promise(resolve => { expireResolve = resolve; });
    const conv = new Conversation(
      [{ name: 'task', description: 'task', inputSchema: { type: 'object', properties: {} } }],
      (event, fields) => {
        if (event === 'tool') fakeClock += 185_000;
        if (event === 'mcp_call_expired') expireResolve(fields);
      },
      { profile: profileUsage.root, agyBin: process.execPath, now: () => fakeClock, cascadeMinAgeMs: 30_000 },
    );
    try {
      await conv.open('sys', 'gemini-4-neon', 'high');
      conv.prompt([{ type: 'text', text: 'run task' }]);
      const tc = await conv.next();
      assert.equal(tc.name, 'task');
      const exp = await expired;
      assert.equal(exp.reason, 'post_timeout_turn_cascade');
      assert.equal(conv.closed, true);
      assert.equal(conv.hasPendingCall(tc.id), false);
    } finally {
      await conv.close();
    }
  });

  // Fallback ghost permission cascade guard cancels permission and closes cleanly
  const profilePerm = createFakeProfile('dori-conv-perm-cascade-', 'ghost-permission');
  await withFakeAcpEnv(profilePerm, async () => {
    const traces = [];
    let fakeClock = 3_000_000;
    let expireResolve;
    const expired = new Promise(resolve => { expireResolve = resolve; });
    const conv = new Conversation(
      [
        { name: 'task', description: 'task', inputSchema: { type: 'object', properties: {} } },
        { name: 'eval', description: 'eval', inputSchema: { type: 'object', properties: {} } },
      ],
      (event, fields) => {
        traces.push({ event, ...fields });
        if (event === 'tool') fakeClock += 185_000;
        if (event === 'mcp_call_expired') expireResolve(fields);
      },
      { profile: profilePerm.root, agyBin: process.execPath, now: () => fakeClock, cascadeMinAgeMs: 30_000 },
    );
    try {
      await conv.open('sys', 'gemini-4-neon', 'high');
      conv.prompt([{ type: 'text', text: 'run task' }]);
      const tc = await conv.next();
      assert.equal(tc.name, 'task');
      const exp = await expired;
      assert.equal(exp.reason, 'ghost_permission_cascade');
      assert.equal(exp.ghostTool, 'eval');
      assert.equal(conv.closed, true);
      const deniedPerm = traces.find(t => t.event === 'permission' && t.tool === 'eval');
      assert.equal(deniedPerm?.allowed, false);
      assert.equal(deniedPerm?.reason, 'stale_pending_call');
    } finally {
      await conv.close();
    }
  });

  // ACP end_turn while a tool call is still pending emits mcp_call_expired and closes cleanly
  const profileEnd = createFakeProfile('dori-conv-end-', 'acp-end-with-pending');
  await withFakeAcpEnv(profileEnd, async () => {
    let expireResolve;
    const expired = new Promise(resolve => { expireResolve = resolve; });
    const conv = new Conversation(
      [{ name: 'task', description: 'task', inputSchema: { type: 'object', properties: {} } }],
      (event, fields) => { if (event === 'mcp_call_expired') expireResolve(fields); },
      { profile: profileEnd.root, agyBin: process.execPath },
    );
    try {
      await conv.open('sys', 'gemini-4-neon', 'high');
      conv.prompt([{ type: 'text', text: 'run task' }]);
      const tc = await conv.next();
      assert.equal(tc.name, 'task');
      const exp = await expired;
      assert.equal(exp.reason, 'acp_turn_ended:end_turn');
      assert.equal(conv.closed, true);
      assert.equal(conv.hasPendingCall(tc.id), false);
    } finally {
      await conv.close();
    }
  });
});

test('end-to-end provider + real Conversation recovers seamlessly after notifications/cancelled without replaying tool', async () => {
  const profile = createFakeProfile('dori-e2e-recover-', 'cancel-then-recover');
  await withFakeAcpEnv(profile, async () => {
    let streamSimpleFn;
    let shutdownHook;
    const fakePi = {
      on(ev, fn) { if (ev === 'session_shutdown') shutdownHook = fn; },
      registerTool() {},
      registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
    };
    let resolveExpired;
    const expiredPromise = new Promise(resolve => { resolveExpired = resolve; });
    const createdConvs = [];
    class ObservableConversation extends Conversation {
      constructor(tools, trace, opts) {
        super(tools, (event, fields) => {
          trace(event, fields);
          if (event === 'mcp_call_expired') resolveExpired(fields);
        }, opts);
        createdConvs.push(this);
      }
    }
    await register(fakePi, {
      profile: profile.root,
      agyBin: process.execPath,
      bootBrief: '',
      stateDir: profile.stateDir,
      monitorDescription: 'test',
      ownerName: 'owner',
      botName: 'bot',
    }, {
      transport: async () => ({}),
      runtime: { Conversation: ObservableConversation, Inbox, revision: 'rev-e2e', inboxRevision: 'rev-inbox' },
    });

    try {
      const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
      const sysMsg = {
        role: 'system',
        content: 'sys',
        toolsAdded: [{ name: 'task', description: 'run subagent', parameters: { type: 'object', properties: {} } }],
      };

      const step1 = await consumeStream(streamSimpleFn(model, {
        messages: [sysMsg, { role: 'user', content: 'delegate long work' }],
      }));
      assert.equal(step1.stopReason, 'toolUse');
      const tc = step1.content.find(c => c.type === 'toolCall');
      assert.equal(tc.name, 'task');

      // Await the exact event emitted when fake ACP sends notifications/cancelled
      const expired = await Promise.race([
        expiredPromise,
        new Promise((_, reject) => setTimeout(() => reject(Error('timed out waiting for mcp_call_expired')), 5000).unref()),
      ]);
      assert.equal(expired.id, tc.id);

      // Now Senpi delivers the completed long tool result after ACP expired
      const step2 = await consumeStream(streamSimpleFn(model, {
        messages: [
          sysMsg,
          { role: 'user', content: 'delegate long work' },
          step1,
          {
            role: 'toolResult',
            toolCallId: tc.id,
            toolName: 'task',
            isError: false,
            content: [{ type: 'text', text: 'SUBAGENT_DONE_PAYLOAD_42' }],
          },
        ],
      }));

      assert.equal(step2.stopReason, 'stop');
      assert.equal(step2.content[0].text, 'recovered:true:true');
      const events = readTraceEvents(profile.stateDir);
      const recovered = events.find(e => e.event === 'long_tool_session_recovered');
      assert.ok(recovered, 'expected long_tool_session_recovered trace event');
      assert.equal(recovered.tool, 'task');
      assert.equal(recovered.id, tc.id);
      assert.equal(recovered.isError, false);
      assert.equal(recovered.recoveredFreshSession, true);
      assert.match(recovered.reason, /mcp_cancelled:context deadline exceeded/);
      assert.equal(events.some(e => e.event === 'provider_error'), false);
    } finally {
      shutdownHook?.();
      await Promise.all(createdConvs.map(c => c.close()));
    }
  });
});

test('recovery preserves queued Discord owner message, inbox.observe state, tool_search catalog, image result, and DORI_MCP_NOT_READY retry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dori-recover-full-'));
  const stateDir = join(root, 'state');
  const bootBrief = join(root, 'boot.md');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(bootBrief, 'boot brief');
  try {
    let streamSimpleFn;
    let contextHook;
    const fakePi = {
      on(ev, fn) { if (ev === 'context') contextHook = fn; },
      registerTool() {},
      registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
    };

    const instances = [];
    let openAttempt = 0;
    class ScriptedConversation {
      toolsReady = true;
      #closed = false;
      #pending = new Set();
      #queue = [];
      #closeReason = null;
      constructor(tools) {
        this.index = instances.length + 1;
        this.id = `scripted-${this.index}`;
        this.initialTools = tools.map(t => t.name);
        this.prompts = [];
        this.responded = [];
        instances.push(this);
      }
      get closed() { return this.#closed; }
      get closeReason() { return this.#closeReason; }
      hasPendingCall(id) { return !this.#closed && this.#pending.has(id); }
      updateTools(tools) { this.updatedTools = tools.map(t => t.name); }
      async open() {
        openAttempt += 1;
        // Simulate DORI_MCP_NOT_READY on the first recovery open attempt to verify single-retry preservation
        if (openAttempt === 2) {
          const err = new Error('Dori MCP: tool catalog not loaded before session start');
          err.code = 'DORI_MCP_NOT_READY';
          this.#closed = true;
          throw err;
        }
      }
      async select() {}
      prompt(parts) {
        this.prompts.push(parts);
        if (this.index === 1) {
          this.#pending.add('tc_long_1');
          this.#queue = [{ type: 'toolCall', id: 'tc_long_1', name: 'eval', arguments: { action: 'run', code: 'runLongWorkflow()' } }];
        } else if (this.prompts.length === 1) {
          // Recovered session invokes the deferred tool_search catalog tool, verifying it survived recovery!
          this.#pending.add('tc_deferred_2');
          this.#queue = [{ type: 'toolCall', id: 'tc_deferred_2', name: 'mcp_stitch_list_projects', arguments: {} }];
        } else {
          // Second prompt on recovered session is the reply-only finalInstruction prompt for open discordId2
          this.#queue = [
            { type: 'text', text: 'final-reply-instruction-handled' },
            { type: 'done', unavailable: false, usage: null, used: 140 },
          ];
        }
      }
      respond(id, content, isError) {
        if (!this.hasPendingCall(id)) throw Error('No matching pending MCP tool. Not replaying it.');
        this.#pending.delete(id);
        this.responded.push({ id, content, isError });
        this.#queue = [
          { type: 'text', text: 'all-recovered-ok' },
          { type: 'done', unavailable: false, usage: null, used: 120 },
        ];
      }
      async next() { return this.#queue.shift(); }
      expireDuringWait(reason) {
        this.#closeReason = reason;
        this.#closed = true;
        this.#pending.clear();
      }
      close() {
        this.#closed = true;
        this.#pending.clear();
      }
    }

    const discordId1 = '1583000000000000001';
    const discordId2 = '1583000000000000009';
    const reacted = [];
    const transport = async (args) => {
      if (args[0] === 'reaction') {
        reacted.push(args[3]);
        return { success: true, messageId: args[3] };
      }
      return {};
    };
    const inboxRef = { instance: null };
    class TrackedInbox extends Inbox {
      constructor(...args) {
        super(...args);
        inboxRef.instance = this;
      }
    }

    await register(fakePi, {
      profile: root,
      agyBin: 'agy',
      bootBrief,
      stateDir,
      monitorDescription: 'Discord watch',
      ownerName: 'owner',
      botName: 'bot',
      homeChannel: '900000000000000001',
    }, {
      transport,
      runtime: { Conversation: ScriptedConversation, Inbox: TrackedInbox, revision: 'r1', inboxRevision: 'r2' },
    });

    const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
    const sysMsg = {
      role: 'system',
      content: 'sys',
      toolsAdded: [
        { name: 'eval', description: 'eval', parameters: { type: 'object', properties: {} } },
        { name: 'tool_search', description: 'search', parameters: { type: 'object', properties: {} } },
        { name: 'dori_reply', description: 'reply', parameters: { type: 'object', properties: {} } },
      ],
    };
    const inbound1 = {
      role: 'custom',
      customType: 'senpi-monitor:notification',
      details: { monitors: [{ description: 'Discord watch' }] },
      content: `<system-reminder>Monitor event(Discord watch): INBOUND_MSG m=${discordId1} ch=111 th=none n=1\nINBOUND_MSG_TEXT ${discordId1} 1/1 "first task"\nINBOUND_MSG_END ${discordId1}</system-reminder>`,
    };
    contextHook({ source: 'run', messages: [inbound1] }, { model: { provider: 'dori-google' } });

    const priorSearchResult = {
      role: 'toolResult',
      toolCallId: 'tc_prev_search',
      toolName: 'tool_search',
      isError: false,
      content: [{
        type: 'text',
        text: 'Found 1 tool(s):\n\n- mcp_stitch_list_projects - List projects.\n  parameters: {"type":"object","properties":{}}',
      }],
      details: { matched: ['mcp_stitch_list_projects'] },
    };

    const step1 = await consumeStream(streamSimpleFn(model, {
      messages: [sysMsg, { role: 'user', content: 'run long job' }, priorSearchResult],
    }));
    assert.equal(step1.stopReason, 'toolUse');
    assert.equal(instances.length, 1);

    // Expire ACP session while long tool is running
    instances[0].expireDuringWait('mcp_cancelled:context deadline exceeded');

    // A new Discord owner message arrives during the long tool wait!
    const inbound2 = {
      role: 'custom',
      customType: 'senpi-monitor:notification',
      details: { monitors: [{ description: 'Discord watch' }] },
      content: `<system-reminder>Monitor event(Discord watch): INBOUND_MSG m=${discordId2} ch=111 th=none n=1\nINBOUND_MSG_TEXT ${discordId2} 1/1 "follow-up during wait"\nINBOUND_MSG_END ${discordId2}</system-reminder>`,
    };
    contextHook({ source: 'run', messages: [step1, inbound2] }, { model: { provider: 'dori-google' } });

    // Senpi finishes the long tool with BOTH a text result AND an image part
    const longResult = {
      role: 'toolResult',
      toolCallId: 'tc_long_1',
      toolName: 'eval',
      isError: false,
      content: [
        { type: 'text', text: 'LONG_WORKFLOW_RESULT_OK' },
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      ],
    };

    const step2 = await consumeStream(streamSimpleFn(model, {
      messages: [sysMsg, { role: 'user', content: 'run long job' }, priorSearchResult, step1, longResult],
    }));

    // Verify DORI_MCP_NOT_READY triggered single retry: instances[1] failed, instances[2] succeeded
    assert.equal(instances.length, 3);
    assert.equal(step2.stopReason, 'toolUse');
    assert.equal(step2.content[0].name, 'mcp_stitch_list_projects');

    // Verify tool_search catalog survived recovery into the fresh Conversation
    assert.ok(instances[2].initialTools.includes('mcp_stitch_list_projects'));

    // Verify both open Discord requests remain tracked and discordId2 received markRead + owner delivery
    assert.deepEqual(inboxRef.instance.open, [discordId1, discordId2]);
    assert.ok(reacted.includes(discordId2), 'new Discord message arrived during wait must be markRead');

    // Verify recovered prompt carries full tool result (text + image) AND queued Discord owner message
    const sentPrompt = instances[2].prompts[0];
    const allText = sentPrompt.filter(p => p.type === 'text').map(p => p.text).join('\n');
    assert.match(allText, /COMPLETED HOST TOOL RESULT/);
    assert.match(allText, /LONG_WORKFLOW_RESULT_OK/);
    assert.match(allText, /follow-up during wait/);
    assert.ok(sentPrompt.some(p => p.type === 'image' && p.data === 'iVBORw0KGgo=' && p.mimeType === 'image/png'));

    // Verify trace recorded preload_failed + long_tool_session_recovered with ownerMessages: 1
    const traceEvents = readTraceEvents(stateDir);
    assert.ok(traceEvents.some(e => e.event === 'preload_failed'));
    const rec = traceEvents.find(e => e.event === 'long_tool_session_recovered');
    assert.equal(rec.tool, 'eval');
    assert.equal(rec.id, 'tc_long_1');
    assert.equal(rec.isError, false);
    assert.equal(rec.ownerMessages, 1);
    assert.equal(rec.recoveredFreshSession, true);

    // Finish the deferred tool call cleanly on the recovered session
    const step3 = await consumeStream(streamSimpleFn(model, {
      messages: [
        sysMsg,
        { role: 'user', content: 'run long job' },
        priorSearchResult,
        step1,
        longResult,
        step2,
        { role: 'toolResult', toolCallId: 'tc_deferred_2', toolName: 'mcp_stitch_list_projects', isError: false, content: [{ type: 'text', text: '[]' }] },
      ],
    }));
    assert.equal(step3.stopReason, 'stop');
    assert.equal(instances[2].responded.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('recovery runs inbox.observe() before opening fresh session so verified Discord delivery state survives', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dori-recover-observe-'));
  const stateDir = join(root, 'state');
  const bootBrief = join(root, 'boot.md');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(bootBrief, 'boot brief');
  try {
    let streamSimpleFn;
    let contextHook;
    const fakePi = {
      on(ev, fn) { if (ev === 'context') contextHook = fn; },
      registerTool() {},
      registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
    };

    const instances = [];
    class ObserveConversation {
      toolsReady = true;
      #closed = false;
      #pending = new Set();
      #queue = [];
      constructor() {
        this.index = instances.length + 1;
        this.id = `obs-${this.index}`;
        this.prompts = [];
        instances.push(this);
      }
      get closed() { return this.#closed; }
      hasPendingCall(id) { return !this.#closed && this.#pending.has(id); }
      updateTools() {}
      async open() {}
      async select() {}
      prompt(parts) {
        this.prompts.push(parts);
        if (this.index === 1) {
          this.#pending.add('tc_obs_1');
          this.#queue = [{ type: 'toolCall', id: 'tc_obs_1', name: 'eval', arguments: { code: 'nestedSend()' } }];
        } else {
          this.#queue = [
            { type: 'text', text: 'observed-and-recovered' },
            { type: 'done', unavailable: false, usage: null, used: 60 },
          ];
        }
      }
      async next() { return this.#queue.shift(); }
      close() { this.#closed = true; this.#pending.clear(); }
    }

    const inboxRef = { instance: null };
    class TrackedInbox extends Inbox {
      constructor(...args) {
        super(...args);
        inboxRef.instance = this;
      }
    }

    await register(fakePi, {
      profile: root,
      agyBin: 'agy',
      bootBrief,
      stateDir,
      monitorDescription: 'Discord watch',
      ownerName: 'owner',
      botName: 'bot',
    }, {
      transport: async (args) => args[0] === 'reaction' ? { success: true, messageId: args[3] } : {},
      runtime: { Conversation: ObserveConversation, Inbox: TrackedInbox, revision: 'r1', inboxRevision: 'r2' },
    });

    const discordId = '1583000000000000010';
    const inbound = {
      role: 'custom',
      customType: 'senpi-monitor:notification',
      details: { monitors: [{ description: 'Discord watch' }] },
      content: `<system-reminder>Monitor event(Discord watch): INBOUND_MSG m=${discordId} ch=111 th=none n=1\nINBOUND_MSG_TEXT ${discordId} 1/1 "hello"\nINBOUND_MSG_END ${discordId}</system-reminder>`,
    };
    contextHook({ source: 'run', messages: [inbound] }, { model: { provider: 'dori-google' } });

    const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
    const sysMsg = {
      role: 'system',
      content: 'sys',
      toolsAdded: [
        { name: 'eval', description: 'eval', parameters: { type: 'object', properties: {} } },
        { name: 'dori_reply', description: 'reply', parameters: { type: 'object', properties: {} } },
      ],
    };

    const s1 = await consumeStream(streamSimpleFn(model, {
      messages: [sysMsg, { role: 'user', content: 'start' }],
    }));
    assert.equal(s1.stopReason, 'toolUse');
    assert.deepEqual(inboxRef.instance.open, [discordId]);

    instances[0].close();

    const s2 = await consumeStream(streamSimpleFn(model, {
      messages: [
        sysMsg,
        { role: 'user', content: 'start' },
        s1,
        {
          role: 'toolResult',
          toolCallId: 'tc_obs_1',
          toolName: 'eval',
          isError: false,
          nestedCalls: {
            calls: [{ arguments: { command: 'agent-discordbot message send 111 "done"' } }],
          },
          content: [{ type: 'text', text: JSON.stringify({ id: '1583000000000000020', channel_id: '111', author: 'bot', content: 'done' }) }],
        },
      ],
    }));

    assert.equal(s2.stopReason, 'stop');
    assert.equal(s2.content[0].text, 'observed-and-recovered');
    assert.equal(inboxRef.instance.delivered, true);
    assert.deepEqual(inboxRef.instance.open, []);
    // Since observe() marked discordId replied before recovery, fresh prompt should NOT claim open unanswered Discord groups
    assert.doesNotMatch(instances[1].prompts[0].map(p => p.text).join('\n'), /OPEN DISCORD REQUESTS/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fail-closed guard: missing Senpi toolResult still throws without replay even if ACP expired', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dori-missing-result-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  try {
    let streamSimpleFn;
    const fakePi = {
      on() {},
      registerTool() {},
      registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
    };

    const instances = [];
    let unblockFirst;
    let resolveNextEntered;
    const nextEntered = new Promise(resolve => { resolveNextEntered = resolve; });
    class BlockingConversation {
      toolsReady = true;
      #closed = false;
      #queue = [];
      constructor() {
        this.id = `blk-${instances.length + 1}`;
        instances.push(this);
      }
      get closed() { return this.#closed; }
      hasPendingCall() { return false; }
      updateTools() {}
      async open() {}
      async select() {}
      prompt() {
        this.#queue = [{ type: 'toolCall', id: 'tc_missing', name: 'task', arguments: {} }];
      }
      async next() {
        resolveNextEntered();
        await new Promise(resolve => { unblockFirst = resolve; });
        return this.#queue.shift();
      }
      close() { this.#closed = true; }
    }

    await register(fakePi, {
      profile: root,
      agyBin: 'agy',
      bootBrief: '',
      stateDir,
      monitorDescription: 'test',
      ownerName: 'owner',
      botName: 'bot',
    }, {
      transport: async () => ({}),
      runtime: { Conversation: BlockingConversation, Inbox, revision: 'r1', inboxRevision: 'r2' },
    });

    const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
    const sysMsg = {
      role: 'system',
      content: 'sys',
      toolsAdded: [{ name: 'task', description: 'task', parameters: { type: 'object', properties: {} } }],
    };

    // Start turn 1 on main slot, wait until next() pauses, then release cleanly
    const p1 = consumeStream(streamSimpleFn(model, {
      messages: [sysMsg, { role: 'user', content: 'start' }],
    }));
    await nextEntered;
    unblockFirst();
    const r1 = await p1;
    assert.equal(r1.stopReason, 'toolUse');
    instances[0].close();

    // Provide a messages array that matches pendingToolCalls synchronously, then remove the toolResult before microtask run()
    const mutableMessages = [
      sysMsg,
      { role: 'user', content: 'start' },
      r1,
      { role: 'toolResult', toolCallId: 'tc_missing', content: [{ type: 'text', text: 'temp' }] },
    ];
    const s2 = streamSimpleFn(model, { messages: mutableMessages });
    mutableMessages.pop(); // remove toolResult before run() inspects messages
    const r2 = await consumeStream(s2);
    assert.equal(r2.stopReason, 'error');
    assert.equal(r2.errorMessage, 'Missing Senpi result; ACP cancelled without replay.');
    assert.equal(instances.length, 1, 'must NOT open a fresh ACP session when toolResult is missing');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('non-main slot recovers cleanly while preserving peer-side isolation and disposing non-main slot on stop', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dori-nonmain-recover-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  try {
    let streamSimpleFn;
    const fakePi = {
      on() {},
      registerTool() {},
      registerProvider(_name, spec) { streamSimpleFn = spec.streamSimple; },
    };

    const instances = [];
    class MultiSlotConversation {
      toolsReady = true;
      #closed = false;
      #pending = new Set();
      #queue = [];
      constructor() {
        this.index = instances.length + 1;
        this.id = `multi-${this.index}`;
        instances.push(this);
      }
      get closed() { return this.#closed; }
      hasPendingCall(id) { return !this.#closed && this.#pending.has(id); }
      updateTools() {}
      async open(_sys, _id, _eff, opts) { this.noTools = Boolean(opts?.noTools); }
      async select() {}
      prompt(fresh) {
        const txt = fresh.map(p => p.text || '').join('\n');
        if (this.index === 1) {
          this.#pending.add('tc_main_hold');
          this.#queue = [{ type: 'toolCall', id: 'tc_main_hold', name: 'task', arguments: {} }];
        } else if (this.index === 2) {
          this.#pending.add('tc_side_long');
          this.#queue = [{ type: 'toolCall', id: 'tc_side_long', name: 'task', arguments: { sub: true } }];
        } else if (this.noTools) {
          this.#queue = [{ type: 'text', text: 'peer-only-reply' }, { type: 'done', unavailable: false, usage: null, used: 10 }];
        } else {
          assert.match(txt, /SIDE_RESULT_OK/);
          this.#queue = [{ type: 'text', text: 'nonmain-recovered' }, { type: 'done', unavailable: false, usage: null, used: 20 }];
        }
      }
      async next() { return this.#queue.shift(); }
      close() { this.#closed = true; this.#pending.clear(); }
    }

    await register(fakePi, {
      profile: root,
      agyBin: 'agy',
      bootBrief: '',
      stateDir,
      monitorDescription: 'test',
      ownerName: 'owner',
      botName: 'bot',
    }, {
      transport: async () => ({}),
      runtime: { Conversation: MultiSlotConversation, Inbox, revision: 'r1', inboxRevision: 'r2' },
    });

    const model = { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'high' };
    const sysMsg = {
      role: 'system',
      content: 'sys',
      toolsAdded: [{ name: 'task', description: 'task', parameters: { type: 'object', properties: {} } }],
    };

    // Main slot holds an active awaiting tool call
    const m1 = await consumeStream(streamSimpleFn(model, { messages: [sysMsg, { role: 'user', content: 'main' }] }));
    assert.equal(m1.stopReason, 'toolUse');

    // Second concurrent call gets a non-main slot and also awaits a long tool
    const side1 = await consumeStream(streamSimpleFn(model, { messages: [sysMsg, { role: 'user', content: 'side' }] }));
    assert.equal(side1.stopReason, 'toolUse');
    assert.equal(instances.length, 2);

    // Peer-side call runs with noTools and stays isolated
    const peer = await consumeStream(streamSimpleFn(model, {
      messages: [{ role: 'user', content: 'peer question' }],
    }, { toolChoice: 'none', sessionId: 'main:peer:1' }));
    assert.equal(peer.stopReason, 'stop');
    assert.equal(peer.content[0].text, 'peer-only-reply');
    assert.equal(instances[2].noTools, true);
    assert.equal(instances[2].closed, true);

    // Non-main slot expires, then finishes its long tool -> recovers on fresh session and disposes on stop!
    instances[1].close();
    const side2 = await consumeStream(streamSimpleFn(model, {
      messages: [
        sysMsg,
        { role: 'user', content: 'side' },
        side1,
        { role: 'toolResult', toolCallId: 'tc_side_long', toolName: 'task', isError: false, content: [{ type: 'text', text: 'SIDE_RESULT_OK' }] },
      ],
    }));
    assert.equal(side2.stopReason, 'stop');
    assert.equal(side2.content[0].text, 'nonmain-recovered');
    assert.equal(instances[3].closed, true, 'non-main recovered slot must be disposed on stop');
    assert.equal(instances[0].closed, false, 'main slot must remain untouched');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('buildRecoveryPrompt bounds large history while keeping original user objective, full error result, and open Discord groups', () => {
  const monitorHeader = '<system-reminder>Monitor event(Discord watch): ';
  const messages = [
    { role: 'system', content: 'system instructions' },
    { role: 'user', content: 'ORIGINAL_USER_OBJECTIVE: build widget' },
    { role: 'user', content: `${monitorHeader}INBOUND_MSG m=1583000000000000001 ch=1 th=none n=1\nINBOUND_MSG_TEXT 1583000000000000001 1/1 "raw"\nINBOUND_MSG_END 1583000000000000001</system-reminder>` },
  ];
  for (let i = 0; i < 30; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'text', text: `step-${i}: ` + 'x'.repeat(1200) }] });
    messages.push({ role: 'toolResult', toolCallId: `old_${i}`, toolName: 'read', isError: false, content: [{ type: 'text', text: `out-${i}: ` + 'y'.repeat(1200) }] });
  }
  const finalResult = {
    role: 'toolResult',
    toolCallId: 'tc_err',
    toolName: 'task',
    isError: true,
    content: [{ type: 'text', text: 'FULL_ERROR_RESULT_' + 'Z'.repeat(5000) }],
  };
  messages.push(finalResult);

  const prompt = buildRecoveryPrompt({
    messages,
    awaiting: { id: 'tc_err', name: 'task', arguments: { prompt: 'do work' } },
    result: finalResult,
    owner: [],
    openGroups: [['1583000000000000001']],
    monitorHeader,
  });

  const combined = prompt.map(p => p.text).join('\n');
  assert.match(combined, /ORIGINAL_USER_OBJECTIVE: build widget/);
  assert.match(combined, /earlier message\(s\) omitted/);
  assert.doesNotMatch(combined, /INBOUND_MSG_TEXT/);
  assert.match(combined, /isError: true/);
  assert.ok(combined.includes('FULL_ERROR_RESULT_' + 'Z'.repeat(5000)), 'completed tool result must NOT be truncated');
  assert.match(combined, /1583000000000000001/);
  // Snapshot header section itself stays bounded well below 32KB
  assert.ok(prompt[0].text.length < 32_000, `expected bounded snapshot header, got ${prompt[0].text.length}`);
});
