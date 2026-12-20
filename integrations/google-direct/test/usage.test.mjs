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

const { default: register, mapAcpUsage } = await import('../direct/provider.js');
const { Inbox } = await import('../direct/inbox.mjs');

test('mapAcpUsage maps standard turnUsage fields and reasoning subset', () => {
  const mapped = mapAcpUsage({
    inputTokens: 1057,
    outputTokens: 44,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    thoughtTokens: 37,
    totalTokens: 1101,
  }, 1101);
  assert.deepEqual(mapped, {
    input: 1057,
    output: 44,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 37,
    totalTokens: 1101,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
});

test('mapAcpUsage avoids double counting when inputTokens includes cachedReadTokens', () => {
  const mapped = mapAcpUsage({
    inputTokens: 50000,
    outputTokens: 200,
    cachedReadTokens: 45000,
    cachedWriteTokens: 0,
    thoughtTokens: 50,
    totalTokens: 50200,
  });
  assert.equal(mapped.input, 5000);
  assert.equal(mapped.cacheRead, 45000);
  assert.equal(mapped.cacheWrite, 0);
  assert.equal(mapped.output, 200);
  assert.equal(mapped.reasoning, 50);
  assert.equal(mapped.totalTokens, 50200);
});

test('mapAcpUsage preserves uncached inputTokens when already separated from cacheRead', () => {
  const mapped = mapAcpUsage({
    inputTokens: 5000,
    outputTokens: 200,
    cachedReadTokens: 45000,
    totalTokens: 50200,
  });
  assert.equal(mapped.input, 5000);
  assert.equal(mapped.cacheRead, 45000);
  assert.equal(mapped.totalTokens, 50200);
});

test('mapAcpUsage falls back to used token count when turnUsage is absent', () => {
  const mapped = mapAcpUsage(null, 1234);
  assert.equal(mapped.input, 1234);
  assert.equal(mapped.output, 0);
  assert.equal(mapped.totalTokens, 1234);
  assert.equal(mapAcpUsage(null, 0), null);
});

test('provider streamSimple populates output.usage from usage_update and prompt result.usage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dori-usage-test-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  try {
    let streamSimpleFn;
    const fakePi = {
      on() {},
      registerTool() {},
      registerProvider(_name, spec) {
        streamSimpleFn = spec.streamSimple;
      },
    };

    const scriptedTurns = [
      [
        { type: 'text', text: 'hello' },
        {
          type: 'usage',
          used: 1200,
          size: 1048576,
          usage: {
            inputTokens: 1100,
            outputTokens: 100,
            cachedReadTokens: 800,
            cachedWriteTokens: 0,
            thoughtTokens: 20,
            totalTokens: 1200,
          },
        },
        {
          type: 'done',
          unavailable: false,
          used: 1200,
          usage: {
            inputTokens: 1100,
            outputTokens: 100,
            cachedReadTokens: 800,
            cachedWriteTokens: 0,
            thoughtTokens: 20,
            totalTokens: 1200,
          },
        },
      ],
      [
        { type: 'text', text: 'world' },
        {
          type: 'usage',
          used: 1500,
          size: 1048576,
          usage: {
            inputTokens: 1450,
            outputTokens: 50,
            cachedReadTokens: 1000,
            cachedWriteTokens: 0,
            thoughtTokens: 10,
            totalTokens: 1500,
          },
        },
        { type: 'done', unavailable: false, usage: null, used: 1500 },
      ],
    ];

    class FakeConversation {
      id = 'fake-acp-1';
      toolsReady = true;
      #queue = [];
      updateTools() {}
      async open() {}
      async select() {}
      prompt() {
        this.#queue = [...(scriptedTurns.shift() ?? [])];
      }
      async next() {
        return this.#queue.shift();
      }
      close() {}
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
      runtime: {
        Conversation: FakeConversation,
        Inbox,
        revision: 'test-rev',
        inboxRevision: 'test-inbox',
      },
    });

    const model = {
      id: 'gemini-4-hydrogen',
      api: 'dori-agy',
      defaultThinkingLevel: 'high',
    };

    const runTurn = async (promptText) => {
      const stream = streamSimpleFn(model, {
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: promptText },
        ],
      });
      let doneMsg;
      for await (const ev of stream) {
        if (ev.type === 'done') doneMsg = ev.message;
      }
      return doneMsg;
    };

    const msg1 = await runTurn('turn 1');
    assert.equal(msg1.usage.input, 300);
    assert.equal(msg1.usage.cacheRead, 800);
    assert.equal(msg1.usage.output, 100);
    assert.equal(msg1.usage.reasoning, 20);
    assert.equal(msg1.usage.totalTokens, 1200);

    const msg2 = await runTurn('turn 2');
    assert.equal(msg2.usage.input, 450);
    assert.equal(msg2.usage.cacheRead, 1000);
    assert.equal(msg2.usage.output, 50);
    assert.equal(msg2.usage.totalTokens, 1500);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent streamSimple calls isolate per-call Conversation state without colliding', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dori-concurrency-test-'));
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  try {
    let streamSimpleFn;
    const fakePi = {
      on() {},
      registerTool() {},
      registerProvider(_name, spec) {
        streamSimpleFn = spec.streamSimple;
      },
    };

    const instances = [];
    class IsolatedFakeConversation {
      toolsReady = true;
      #active = false;
      #closed = false;
      #queue = [];
      #promptText = '';
      constructor() {
        this.index = instances.length + 1;
        this.id = `fake-acp-${this.index}`;
        instances.push(this);
      }
      updateTools() {}
      async open() {
        await new Promise(r => setTimeout(r, 15));
      }
      async select() {
        if (this.#active || this.#closed) throw Error('Cannot change model during an ACP prompt');
      }
      prompt(fresh) {
        if (this.#active || this.#closed) throw Error('ACP request still active');
        this.#active = true;
        this.#promptText = fresh.map(p => p.text).join('|');
        const used = 100 * this.index;
        this.#queue = [
          { type: 'text', text: `reply:${this.#promptText}@${this.id}` },
          { type: 'usage', used, size: 1048576, usage: { inputTokens: used - 10, outputTokens: 10, totalTokens: used } },
          { type: 'done', unavailable: false, used, usage: { inputTokens: used - 10, outputTokens: 10, totalTokens: used } },
        ];
      }
      async next() {
        if (this.#closed) throw Error('closed');
        await new Promise(r => setTimeout(r, 10));
        const ev = this.#queue.shift();
        if (ev?.type === 'done') this.#active = false;
        return ev;
      }
      close() {
        this.#closed = true;
      }
      get closed() {
        return this.#closed;
      }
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
      runtime: {
        Conversation: IsolatedFakeConversation,
        Inbox,
        revision: 'test-rev',
        inboxRevision: 'test-inbox',
      },
    });

    const model = { id: 'gemini-4-hydrogen', api: 'dori-agy', defaultThinkingLevel: 'high' };
    const runTurn = async (promptText) => {
      const stream = streamSimpleFn(model, {
        messages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: promptText },
        ],
      });
      let doneMsg;
      for await (const ev of stream) {
        if (ev.type === 'done') doneMsg = ev.message;
        if (ev.type === 'error') throw Error(ev.error?.errorMessage || 'stream error');
      }
      return doneMsg;
    };

    const [m1, m2] = await Promise.all([runTurn('alpha'), runTurn('beta')]);
    assert.equal(instances.length, 2);
    assert.equal(m1.content[0].text, 'reply:alpha@fake-acp-1');
    assert.equal(m2.content[0].text, 'reply:beta@fake-acp-2');
    assert.equal(m1.usage.totalTokens, 100);
    assert.equal(m2.usage.totalTokens, 200);
    assert.equal(instances[0].closed, false);
    assert.equal(instances[1].closed, true);

    const m3 = await runTurn('gamma');
    assert.equal(instances.length, 2);
    assert.equal(m3.content[0].text, 'reply:gamma@fake-acp-1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent side-call while main awaits toolResult leaves main session, awaiting, and dori_reply recovery intact', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dori-awaiting-isolation-'));
  const stateDir = join(root, 'state');
  const bootBrief = join(root, 'boot-brief.md');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(bootBrief, 'boot');
  try {
    let streamSimpleFn;
    let contextHook;
    const fakePi = {
      on(ev, fn) {
        if (ev === 'context') contextHook = fn;
      },
      registerTool() {},
      registerProvider(_name, spec) {
        streamSimpleFn = spec.streamSimple;
      },
    };

    const instances = [];
    class ToolAwareConversation {
      toolsReady = true;
      #active = false;
      #closed = false;
      #queue = [];
      #shouldFail = false;
      constructor() {
        this.index = instances.length + 1;
        this.id = `fake-acp-${this.index}`;
        instances.push(this);
      }
      updateTools() {}
      async open() {}
      async select() {
        if (this.#active || this.#closed) throw Error('Cannot change model during an ACP prompt');
      }
      prompt(fresh) {
        this.#active = true;
        const body = fresh.map(p => p.text).join('\n');
        if (this.index === 1) {
          this.#queue = [{ type: 'toolCall', id: 'tc_main_1', name: 'read', arguments: { path: 'a.txt' } }];
        } else if (body.includes('side-fail')) {
          this.#shouldFail = true;
          this.#queue = [];
        } else {
          this.#queue = [
            { type: 'text', text: 'side-ok' },
            { type: 'done', unavailable: false, used: 50, usage: { inputTokens: 40, outputTokens: 10, totalTokens: 50 } },
          ];
        }
      }
      respond(id) {
        assert.equal(id, 'tc_main_1');
        if (this.#queue.length === 0) {
          this.#queue = [
            { type: 'done', unavailable: false, used: 80, usage: { inputTokens: 60, outputTokens: 20, totalTokens: 80 } },
          ];
          this.prompt = (fresh) => {
            assert.match(fresh[0].text, /using only dori_reply/);
            this.#active = false;
            this.#queue = [
              { type: 'text', text: 'main-recovered' },
              { type: 'done', unavailable: false, used: 90, usage: { inputTokens: 70, outputTokens: 20, totalTokens: 90 } },
            ];
          };
        }
      }
      async next() {
        if (this.#closed) throw Error('closed');
        if (this.#shouldFail) throw Error('side failure');
        const ev = this.#queue.shift();
        if (ev?.type === 'done') this.#active = false;
        return ev;
      }
      close() {
        this.#closed = true;
      }
      get closed() {
        return this.#closed;
      }
    }

    const discordId = '1582005393054502900';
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
      runtime: {
        Conversation: ToolAwareConversation,
        Inbox,
        revision: 'test-rev',
        inboxRevision: 'test-inbox',
      },
    });

    const model = { id: 'gemini-4-hydrogen', api: 'dori-agy', defaultThinkingLevel: 'high' };
    const tools = [
      { name: 'read', description: 'read', parameters: { type: 'object', properties: {} } },
      { name: 'dori_reply', description: 'reply', parameters: { type: 'object', properties: {} } },
    ];
    const msgInbound = {
      role: 'custom',
      customType: 'senpi-monitor:notification',
      details: { monitors: [{ description: 'Discord watch' }] },
      content: `<system-reminder>Monitor event(Discord watch): INBOUND_MSG m=${discordId} ch=111 th=none n=1\nINBOUND_MSG_TEXT ${discordId} 1/1 "hello"\nINBOUND_MSG_END ${discordId}</system-reminder>`,
    };
    contextHook({ source: 'run', messages: [msgInbound] }, { model: { provider: 'dori-google' } });

    const consume = async (stream) => {
      for await (const ev of stream) {
        if (ev.type === 'done') return ev.message;
        if (ev.type === 'error') throw Error(ev.error?.errorMessage || 'stream error');
      }
    };

    const mainStep1 = await consume(streamSimpleFn(model, {
      messages: [
        { role: 'system', content: 'sys', toolsAdded: tools },
        msgInbound,
        { role: 'user', content: 'start' },
      ],
    }));
    assert.equal(mainStep1.stopReason, 'toolUse');
    assert.equal(instances[0].closed, false);

    const sideOk = await consume(streamSimpleFn(model, {
      messages: [{ role: 'system', content: 'compact' }, { role: 'user', content: 'summarize' }],
    }));
    assert.equal(sideOk.content[0].text, 'side-ok');
    assert.equal(instances[1].closed, true);

    const peer = await consume(streamSimpleFn(model, {
      messages: [mainStep1,
        { role: 'toolResult', toolCallId: 'tc_main_1', content: 'snapshot only' },
        { role: 'user', content: 'peer question' }],
    }, { sessionId: 'test:peer:pending' }));
    assert.equal(peer.content[0].text, 'side-ok');
    assert.equal(instances[2].closed, true);

    await assert.rejects(() => consume(streamSimpleFn(model, {
      messages: [{ role: 'system', content: 'compact' }, { role: 'user', content: 'side-fail' }],
    })), /side failure/);
    assert.equal(instances[0].closed, false);

    const mainStep2 = await consume(streamSimpleFn(model, {
      messages: [
        { role: 'system', content: 'sys', toolsAdded: tools },
        msgInbound,
        mainStep1,
        { role: 'toolResult', toolCallId: 'tc_main_1', content: [{ type: 'text', text: 'file body' }], isError: false },
      ],
    }));
    assert.equal(mainStep2.stopReason, 'stop');
    assert.match(mainStep2.content[0].text, /main-recovered/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('idle main stays resident across tool-free peer success, failure and abort', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dori-peer-'));
  const bootBrief = join(root, 'boot.md');
  writeFileSync(bootBrief, 'main only');
  const sessions = [];
  let provider, shutdown;
  const tools = [];
  class Session {
    toolsReady = true;
    constructor(tools) {
      this.tools = tools;
      sessions.push(this);
    }
    open(system, model, effort, options) { Object.assign(this, {system, options}); }
    updateTools() {}
    select() {}
    prompt(input) { this.input = input; this.sent = false; }
    next() {
      if (this.input.at(-1).text === 'fail') throw Error('peer failure');
      if (this.sent) return {type:'done'};
      this.sent = true;
      return {type:'text', text:this.input.at(-1).text};
    }
    close() { this.closed = true; }
  }
  await register({
    on(name, fn) { if (name === 'session_shutdown') shutdown = fn; },
    registerProvider(_, spec) { provider = spec; },
    registerTool(tool) { tools.push(tool.name); },
  }, {profile:root, stateDir:root, bootBrief, homeChannel:'123'}, {
    runtime:{Conversation:Session, Inbox}, transport:() => assert.fail('unexpected delivery'),
  });
  t.after(() => { shutdown(); rmSync(root, {recursive:true,force:true}); });
  const model = provider.models.find(m => m.id === 'gemini-helium');
  assert.ok(model);
  assert.deepEqual(tools, ['dori_reply','dori_report']);
  const turn = async (text, options) => {
    const stream = provider.streamSimple(model, {systemPrompt:'peer system', messages:[
      {role:'system', content:'main system', toolsAdded:[{name:'read',parameters:{type:'object'}}]},
      {role:'user', content:text},
    ]}, options);
    return stream.result();
  };
  assert.equal((await turn('first')).stopReason, 'stop');
  assert.equal((await turn('side', {toolChoice:'none'})).stopReason, 'stop');
  assert.equal(sessions[1].system, 'peer system');
  assert.deepEqual(sessions[1].tools, []);
  assert.equal(sessions[1].options.noTools, true);
  assert.equal((await turn('fail', {sessionId:'a:peer:b'})).stopReason, 'error');
  const abort = new AbortController();
  abort.abort();
  assert.equal((await turn('cancel', {toolChoice:'none',signal:abort.signal})).stopReason, 'aborted');
  assert.equal((await turn('second')).stopReason, 'stop');
  assert.deepEqual(sessions.map(s=>s.input.at(-1).text), ['second','side','fail']);
  assert.deepEqual(sessions.map(s=>!!s.closed), [false,true,true]);
  const events = readFileSync(join(root, 'direct-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.filter(e=>e.event==='peer_disposed').map(e=>e.slots), [1,1,1]);
});

test('mapAcpUsage sets contextUsage from used when ACP cumulative turnUsage exceeds context occupancy', () => {
  const mapped = mapAcpUsage({
    inputTokens: 267067,
    outputTokens: 28738,
    cachedReadTokens: 1900976,
    cachedWriteTokens: 0,
    totalTokens: 2196781,
  }, 162865);
  assert.deepEqual(mapped.contextUsage, { input: 162865, output: 0 });
  assert.equal(mapped.totalTokens, 2196781);
});
