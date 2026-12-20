import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

const { default: register, toolSearchCatalogTools } = await import('../direct/provider.js');
const { sessionUpdateToEvent } = await import('../direct/session.mjs');

test('Dori replies remain available for genuine live monitor events after a provider switch', async t => {
  const { Inbox } = await import('../direct/inbox.mjs');
  const root = mkdtempSync(join(tmpdir(), 'dori-switch-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const hooks = new Map(), tools = new Map();
  const id = '900000000000000002', text = '새 메시지';
  const source = {id, channel_id:'321', author:'owner', content:text};
  const sends = [];
  const transport = async args => {
    if (args[0] === 'reaction') return {success:true, messageId:args[3]};
    if (args[1] === 'list') return {messages:[source]};
    sends.push(args);
    return {id:'900000000000000003',channel_id:'321',author:'bot',content:args[3]};
  };
  await register({
    on(name, handler) { hooks.set(name, handler); },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerProvider() {},
  }, {profile:root, stateDir:root, bootBrief:join(root,'boot.md'), monitorDescription:'watch',
    ownerName:'owner', botName:'bot'}, {transport, runtime:{Inbox}});
  const notice = {role:'custom',customType:'senpi-monitor:notification',details:{monitors:[{description:'watch'}]},
    content:`<system-reminder>Monitor event(watch): INBOUND_MSG m=${id} ch=321 th=none n=1\nINBOUND_MSG_TEXT ${id} 1/1 "${text}"\nINBOUND_MSG_END ${id}</system-reminder>`};
  const context = (message, source) => hooks.get('context')({messages:[message],source}, {model:{provider:'other'}});
  const reply = () => tools.get('dori_reply').execute('call',{id,text:'확인'});
  await context(notice,'projection');
  await context({...notice, role:'user'});
  await assert.rejects(reply(), /No open Discord request/);
  await context(notice);
  await reply();
  await context(notice);
  await assert.rejects(reply(), /No open Discord request/);
  assert.deepEqual(sends,[['message','send','321','확인']]);
});

test('split Discord wakes wait for END and deliver the verified request once, not the raw fragments', async t => {
  const { Inbox } = await import('../direct/inbox.mjs');
  const root = mkdtempSync(join(tmpdir(), 'dori-split-wake-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const id = '900000000000000001';
  const bootBrief = join(root, 'boot.md');
  writeFileSync(bootBrief, 'test');
  writeFileSync(join(root, 'inbound-lastid.txt'), id);
  const prompts = [], reactions = [];
  class Conversation {
    async open() {}
    prompt(parts) { prompts.push(parts); }
    async next() { return {type:'done'}; }
    close() {}
  }
  const transport = async args => {
    if (args[0] === 'reaction') {
      reactions.push(args[3]);
      return {success:true, messageId:args[3]};
    }
    assert.equal(args[1], 'list');
    return {messages:[{id, channel_id:'321', author:'owner', content:'새 요청'}]};
  };
  let stream;
  await register({on(){},registerTool(){},registerProvider(_,s){stream=s.streamSimple;}},
    {profile:root, stateDir:root, bootBrief, monitorDescription:'watch', ownerName:'owner'},
    {transport, runtime:{Conversation, Inbox}});
  const wake = async line => {
    const content = `<system-reminder>Monitor event(watch): ${line}</system-reminder>`;
    const events = stream({id:'test',api:'dori-agy'}, {messages:[{role:'user',content}]});
    for await (const _ of events) {}
    const result = await events.result();
    assert.equal(result.stopReason, 'stop', result.errorMessage);
  };
  await wake(`INBOUND_MSG m=${id} ch=321 th=none n=2\nINBOUND_MSG_TEXT ${id} 1/2 "새 "`);
  await wake(`INBOUND_MSG_TEXT ${id} 2/2 "요청"`);
  assert.deepEqual([prompts,reactions],[[],[]]);
  await wake(`INBOUND_MSG_END ${id}`);
  assert.deepEqual(reactions,[id]);
  assert.equal(prompts.length,1);
  assert.match(prompts[0][0].text,/새 요청/);
  assert.doesNotMatch(prompts[0][0].text,/INBOUND_MSG/);
});

test('sessionUpdateToEvent maps both agent_thought_chunk and agent_message_chunk', () => {
  assert.deepEqual(
    sessionUpdateToEvent({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'think ' } }),
    { type: 'thought', text: 'think ' },
  );
  assert.deepEqual(
    sessionUpdateToEvent({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } }),
    { type: 'text', text: 'reply' },
  );
  assert.equal(sessionUpdateToEvent({ sessionUpdate: 'usage_update', used: 10 }), null);
});

test('provider streamSimple emits thinking blocks before text and toolCall with valid contentIndex', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dori-thought-test-'));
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
        { type: 'thought', text: 'step 1 ' },
        { type: 'thought', text: 'step 2' },
        { type: 'text', text: 'answer ' },
        { type: 'text', text: 'ready' },
        { type: 'toolCall', id: 'tc_1', name: 'read', arguments: { path: 'a.txt' } },
      ],
      [
        { type: 'thought', text: 'more thinking' },
        { type: 'done', unavailable: false, usage: null, used: 100 },
      ],
    ];

    class FakeConversation {
      id = 'fake-acp-thought';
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
      respond() {
        this.#queue = [...(scriptedTurns.shift() ?? [])];
      }
      close() {}
    }

    await register(fakePi, {
      profile: root,
      agyBin: join(root, 'missing-agy.exe'),
      bootBrief: '',
      stateDir,
      monitorDescription: 'test',
      ownerName: 'owner',
      botName: 'bot',
      homeChannel: '1498069129964552404',
    }, {
      transport: async () => ({}),
      runtime: {
        Conversation: FakeConversation,
        Inbox: class {
          active = false; open = []; groups = []; limit = undefined; delivered = false;
          awaitingNewer = false; allAcknowledged = false;
          receive() { return []; }
          clearLimit() {}
          before() {}
          observe() {}
          settle() { return 0; }
          finish() { return 0; }
        },
        revision: 'rev-1',
        inboxRevision: 'rev-2',
      },
    });

    const sysMsg = {
      role: 'system',
      content: 'sys',
      toolsAdded: [{ name: 'read', description: 'read', parameters: { type: 'object', properties: {} } }],
    };

    const events = [];
    const stream1 = streamSimpleFn(
      { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'xhigh' },
      { messages: [sysMsg, { role: 'user', content: 'hi' }] },
      { reasoning: 'xhigh' },
    );
    for await (const ev of stream1) events.push(ev);

    const types1 = events.map(e => `${e.type}:${e.contentIndex ?? ''}`);
    assert.deepEqual(types1, [
      'start:',
      'thinking_start:0',
      'thinking_delta:0',
      'thinking_delta:0',
      'thinking_end:0',
      'text_start:1',
      'text_delta:1',
      'text_delta:1',
      'text_end:1',
      'toolcall_start:2',
      'toolcall_delta:2',
      'toolcall_end:2',
      'done:',
    ]);
    const done1 = await stream1.result();
    assert.equal(done1.content[0].type, 'thinking');
    assert.equal(done1.content[0].thinking, 'step 1 step 2');
    assert.equal(done1.content[1].type, 'text');
    assert.equal(done1.content[1].text, 'answer ready');
    assert.equal(done1.content[2].type, 'toolCall');

    const events2 = [];
    const stream2 = streamSimpleFn(
      { id: 'gemini-4-neon', api: 'dori-agy', defaultThinkingLevel: 'xhigh' },
      {
        messages: [
          sysMsg,
          { role: 'user', content: 'hi' },
          done1,
          { role: 'toolResult', toolCallId: 'tc_1', content: [{ type: 'text', text: 'ok' }] },
        ],
      },
      { reasoning: 'xhigh' },
    );
    for await (const ev of stream2) events2.push(ev);
    const done2 = await stream2.result();
    assert.equal(done2.content[0].type, 'thinking');
    assert.equal(done2.content[0].thinking, 'more thinking');
    assert.equal(done2.content[1].type, 'text');
    assert.match(done2.content[1].text, /모델이 답변을 반환하지 않아/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('toolSearchCatalogTools extracts catalog tools from tool_search results while excluding eval-only and errored results', () => {
  const tools = toolSearchCatalogTools([
    {
      role: 'toolResult',
      toolName: 'tool_search',
      isError: true,
      content: [{ type: 'text', text: '- mcp_stitch_bad - ignore\n  parameters: {"type":"object","properties":{}}' }],
      details: { matched: ['mcp_stitch_bad'] },
    },
    {
      role: 'toolResult',
      toolName: 'tool_search',
      isError: false,
      content: [{
        type: 'text',
        text: [
          'Found 1 tool(s) matching "stitch". Nothing was activated; call one by name and it activates on that first call:',
          '',
          '- mcp_stitch_create_project - Create a Stitch project.',
          '  parameters: {"type":"object","properties":{"title":{"type":"string"}}}',
          '',
          'Eval-only tools matching "stitch" (registered, but not in your direct tool list; nothing was activated). Call them inside an eval cell:',
          '',
          '- eval_secret_helper - Should not leak into catalog',
        ].join('\n'),
      }],
      details: { matched: ['mcp_stitch_create_project'], evalOnly: ['eval_secret_helper'] },
    },
  ]);

  assert.deepEqual(tools, [{
    name: 'mcp_stitch_create_project',
    description: 'Create a Stitch project.',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
  }]);
});

test('provider updates session catalog with tool_search results and permits calling deferred catalog tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dori-toolsearch-test-'));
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

    const updatedSnapshots = [];
    const scriptedTurns = [
      [{ type: 'toolCall', id: 'tc_search', name: 'tool_search', arguments: { query: 'stitch project' } }],
      [{ type: 'toolCall', id: 'tc_stitch', name: 'mcp_stitch_list_projects', arguments: {} }],
      [{ type: 'text', text: 'stitch ok' }, { type: 'done', unavailable: false, usage: null, used: 50 }],
    ];

    class FakeConversation {
      id = 'fake-acp-toolsearch';
      toolsReady = true;
      #queue = [];
      constructor(tools) {
        updatedSnapshots.push(tools.map(t => t.name));
      }
      updateTools(tools) {
        updatedSnapshots.push(tools.map(t => t.name));
      }
      async open() {}
      async select() {}
      prompt() {
        this.#queue = [...(scriptedTurns.shift() ?? [])];
      }
      async next() {
        return this.#queue.shift();
      }
      respond() {
        this.#queue = [...(scriptedTurns.shift() ?? [])];
      }
      close() {}
    }

    await register(fakePi, {
      profile: root,
      agyBin: join(root, 'missing-agy.exe'),
      bootBrief: '',
      stateDir,
      monitorDescription: 'test',
      ownerName: 'owner',
      botName: 'bot',
      homeChannel: '1498069129964552404',
    }, {
      transport: async () => ({}),
      runtime: {
        Conversation: FakeConversation,
        Inbox: class {
          active = false; open = []; groups = []; limit = undefined; delivered = false;
          awaitingNewer = false; allAcknowledged = false;
          receive() { return []; }
          clearLimit() {}
          before() {}
          observe() {}
          settle() { return 0; }
          finish() { return 0; }
        },
        revision: 'rev-1',
        inboxRevision: 'rev-2',
      },
    });

    const sysMsg = {
      role: 'system',
      content: 'sys',
      toolsAdded: [{ name: 'tool_search', description: 'search', parameters: { type: 'object', properties: {} } }],
    };

    const s1 = streamSimpleFn(
      { id: 'gemini-4-hydrogen', api: 'dori-agy', defaultThinkingLevel: 'high' },
      { messages: [sysMsg, { role: 'user', content: 'run stitch' }] },
      { reasoning: 'high' },
    );
    for await (const _ of s1) {}
    const r1 = await s1.result();
    assert.equal(r1.stopReason, 'toolUse');
    assert.equal(r1.content[0].name, 'tool_search');

    const s2 = streamSimpleFn(
      { id: 'gemini-4-hydrogen', api: 'dori-agy', defaultThinkingLevel: 'high' },
      {
        messages: [
          sysMsg,
          { role: 'user', content: 'run stitch' },
          r1,
          {
            role: 'toolResult',
            toolCallId: 'tc_search',
            toolName: 'tool_search',
            isError: false,
            content: [{ type: 'text', text: 'Found 1 tool(s):\n\n- mcp_stitch_list_projects - List projects.\n  parameters: {"type":"object","properties":{}}' }],
            details: { matched: ['mcp_stitch_list_projects'] },
          },
        ],
      },
      { reasoning: 'high' },
    );
    for await (const _ of s2) {}
    const r2 = await s2.result();
    assert.equal(r2.stopReason, 'toolUse');
    assert.equal(r2.content[0].name, 'mcp_stitch_list_projects');
    assert.ok(updatedSnapshots.at(-1).includes('mcp_stitch_list_projects'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('provider does not block non-Discord inputs (e.g. voice delivery) when an unverified INBOUND_MSG notice is present', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dori-fresh-non-discord-test-'));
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
    const promptsSeen = [];
    class FakeConversation {
      id = 'fake-acp-fresh';
      toolsReady = true;
      updateTools() {}
      async open() {}
      async select() {}
      prompt(parts) {
        promptsSeen.push(parts);
      }
      async next() {
        return { type: 'text', text: 'voice reply ok' };
      }
      close() {}
    }
    let nextCall = 0;
    class FakeConversationDone extends FakeConversation {
      async next() {
        nextCall += 1;
        return nextCall === 1
          ? { type: 'text', text: 'voice reply ok' }
          : { type: 'done', unavailable: false, usage: null, used: 20 };
      }
    }

    const bootPath = join(root, 'boot.md');
    writeFileSync(bootPath, 'boot brief');
    await register(fakePi, {
      profile: root,
      agyBin: join(root, 'missing-agy.exe'),
      bootBrief: bootPath,
      stateDir,
      monitorDescription: '수세미 Discord 소유자 메시지 수신',
      ownerName: 'owner',
      botName: 'bot',
      homeChannel: '1498069129964552404',
    }, {
      transport: async () => ({}),
      runtime: {
        Conversation: FakeConversationDone,
        Inbox: class {
          active = false; open = []; groups = []; limit = undefined; delivered = false;
          awaitingNewer = false; allAcknowledged = false;
          receive() { return []; }
          async receiveConverted() { return []; }
          clearLimit() {}
          before() {}
          observe() {}
          settle() { return 0; }
          finish() { return 0; }
        },
        revision: 'rev-1',
        inboxRevision: 'rev-2',
      },
    });

    const staleNotice = '<system-reminder>Monitor event(수세미 Discord 소유자 메시지 수신): INBOUND_MSG m=1584138795274477709 ch=1498069129964552404 th=none rp=none f=0 cp=0 n=1\nINBOUND_MSG_TEXT 1584138795274477709 1/1 "old"\nINBOUND_MSG_END 1584138795274477709</system-reminder>';
    // 1. Voice input alongside stale/unverified INBOUND_MSG succeeds and strips the notice
    const sVoice = streamSimpleFn(
      { id: 'gemini-4-hydrogen', api: 'dori-agy', defaultThinkingLevel: 'high' },
      { messages: [{ role: 'user', content: staleNotice }, { role: 'user', content: '[음성] 이응아' }] },
      { reasoning: 'high' },
    );
    for await (const _ of sVoice) {}
    const rVoice = await sVoice.result();
    assert.equal(rVoice.stopReason, 'stop');
    assert.equal(promptsSeen.length, 1);
    assert.equal(promptsSeen[0].some(p => p.text?.includes('INBOUND_MSG')), false);
    assert.equal(promptsSeen[0].some(p => p.text?.includes('[음성] 이응아')), true);

    // 2. Unverified INBOUND_MSG alone with no fresh non-Discord input still throws
    const sOnlyNotice = streamSimpleFn(
      { id: 'gemini-4-hydrogen', api: 'dori-agy', defaultThinkingLevel: 'high' },
      { messages: [{ role: 'user', content: staleNotice }] },
      { reasoning: 'high' },
    );
    for await (const _ of sOnlyNotice) {}
    const rOnlyNotice = await sOnlyNotice.result();
    assert.equal(rOnlyNotice.stopReason, 'error');
    assert.match(rOnlyNotice.errorMessage, /No fresh verified Discord message/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
