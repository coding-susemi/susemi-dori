import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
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
const { sessionUpdateToEvent } = await import('../direct/session.mjs');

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
