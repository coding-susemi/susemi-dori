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
