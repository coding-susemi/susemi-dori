// Startup-cancellation regressions: a real runWithRuntime drives the real createLiveRuntime while
// the confirm-channel fetch is pending. The child process exits 130/143 from the signal handler, so
// every assertion is a byte marker on stdout; the pending fetch either settles inside the single
// session.close() (SIGINT during a live lookup) or never settles (the abort must win).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const VOICE_DIR = fileURLToPath(new URL('..', import.meta.url));

function moduleUrl(name) {
  return new URL(`./${name}`, import.meta.url).href;
}

function cancelScript({ signal, settleOnClose }) {
  return [
    "import { writeSync } from 'node:fs';",
    `import { createLiveRuntime } from ${JSON.stringify(moduleUrl('live-runtime.mjs'))};`,
    `import { runWithRuntime } from ${JSON.stringify(moduleUrl('startup.mjs'))};`,
    `import { CONFIRM_CHANNEL_ID, GUILD_ID, OWNER_ID } from ${JSON.stringify(moduleUrl('roundtrip-test-data.mjs'))};`,
    `const pressed = ${JSON.stringify(signal)};`,
    `const settleOnClose = ${settleOnClose};`,
    'let closes = 0;',
    'let settleFetch = () => {};',
    'const fetchPromise = new Promise((resolve) => { settleFetch = resolve; });',
    'const channel = { id: CONFIRM_CHANNEL_ID, parentId: null, guildId: GUILD_ID, isDMBased: () => false };',
    'const session = {',
    '  client: {',
    "    user: { id: 'bot' },",
    '    channels: { fetch: () => {',
    "      writeSync(1, 'FETCH_PENDING\\n');",
    '      queueMicrotask(() => process.emit(pressed));',
    '      return fetchPromise;',
    '    } },',
    '  },',
    '  connection: {},',
    '  close: async () => {',
    '    closes += 1;',
    "    writeSync(1, 'SESSION_CLOSE=' + closes + '\\n');",
    "    if (settleOnClose) { settleFetch(channel); writeSync(1, 'FETCH_SETTLED=true\\n'); }",
    '  },',
    '};',
    "const stack = { close: async () => { writeSync(1, 'STACK_CLOSE\\n'); } };",
    "process.on('exit', () => writeSync(1, 'LISTENERS=' + process.listenerCount('SIGINT') + ',' + process.listenerCount('SIGTERM') + '\\n'));",
    'await runWithRuntime({',
    '  proc: process,',
    "  log: { fail: (message) => writeSync(1, 'LOG=' + message + '\\n') },",
    '  createRuntime: async ({ signal: startupSignal, onAcquire }) => {',
    '    try {',
    '      return await createLiveRuntime({',
    '        options: {',
    '          confirmChannelId: CONFIRM_CHANNEL_ID, inputWav: null, idleTimeoutMs: 600000,',
    '          gameProcessNames: null, confirmTimeoutMs: 1000, silenceMs: 1000,',
    '          captureTimeoutMs: 1000, ownerHeardSummary: null, ownerHeardMatches: null,',
    '        },',
    "        log: { line: () => {}, fail: () => {} },",
    "        stamp: 'cancel',",
    '        signal: startupSignal,',
    '        onAcquire,',
    '        hooks: {',
    "          auth: () => ({ token: 'token' }),",
    '          targets: () => ({ ownerId: OWNER_ID, guildId: GUILD_ID, channelId: CONFIRM_CHANNEL_ID }),',
    '          open: async () => session,',
    '          stack: () => stack,',
    '        },',
    '      });',
    '    } catch (error) {',
    "      writeSync(1, 'CREATE_ABORTED=' + (error?.code ?? 'UNKNOWN') + '\\n');",
    '      throw error;',
    '    }',
    '  },',
    "  runPipeline: async () => { writeSync(1, 'PIPELINE\\n'); return {}; },",
    '});',
  ].join('\n');
}

function runScript(source) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: VOICE_DIR,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

function sessionCloseCalls(stdout) {
  return [...stdout.matchAll(/SESSION_CLOSE=(\d+)/gu)].map((match) => Number(match[1]));
}

describe('startup cancellation while the confirm channel is pending', () => {
  for (const [signal, expectedStatus] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    it(`${signal} closes the session exactly once and settles the pending fetch`, () => {
      const run = runScript(cancelScript({ signal, settleOnClose: true }));
      const stdout = run.stdout ?? '';
      assert.equal(run.status, expectedStatus, run.stderr);
      assert.deepEqual(sessionCloseCalls(stdout), [1]);
      assert.match(stdout, /CREATE_ABORTED=INTERRUPTED/u);
      assert.match(stdout, /FETCH_SETTLED=true/u);
      assert.match(stdout, /LISTENERS=0,0/u);
      assert.equal(stdout.includes('PIPELINE'), false);
    });
  }

  it('aborts a permanently pending fetch via the startup signal', () => {
    const run = runScript(cancelScript({ signal: 'SIGINT', settleOnClose: false }));
    const stdout = run.stdout ?? '';
    assert.equal(run.status, 130, run.stderr);
    assert.deepEqual(sessionCloseCalls(stdout), [1]);
    assert.match(stdout, /CREATE_ABORTED=INTERRUPTED/u);
    assert.equal(stdout.includes('FETCH_SETTLED'), false);
    assert.match(stdout, /LISTENERS=0,0/u);
    assert.equal(stdout.includes('PIPELINE'), false);
  });
});
