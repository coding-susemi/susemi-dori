// allow: SIZE_OK — receive-session intents, DAVE-gated rejoinVoice, and lifecycle regression coverage needs >250 LOC
// Session-boundary regressions: the gateway intents openReceiveSession itself constructs, the DAVE
// refusal, and the credential boundary that must never echo the file it could not parse.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client, GatewayIntentBits } from 'discord.js';
import { TOKEN_ENV } from './credentials.mjs';
import { ConfigError, DEFAULTS, openReceiveSession } from './receive-session.mjs';
import { evaluateCaptureNoise, evaluateLiveCaptureOutcome, pcm16Rms } from './receive-live.mjs';
import { deriveDecryptVerdict } from './dave-observer.mjs';
import { parseArgs } from './receive.mjs';
import { resolveBotToken } from './send.mjs';

const VOICE_DIR = fileURLToPath(new URL('..', import.meta.url));

test('openReceiveSession builds its client with every intent the owner reply needs', async () => {
  const constructed = [];
  class MockClient {
    constructor(options) {
      constructed.push(options);
      this.guilds = { cache: new Map([[DEFAULTS.guildId, { voiceAdapterCreator: {} }]]) };
    }
    async login() {}
    isReady() { return true; }
    async destroy() {}
  }
  const connection = { on: () => {}, off: () => {}, destroy: () => {} };
  const session = await openReceiveSession({
    token: 'not-a-real-token',
    hooks: {
      ClientClass: MockClient,
      sodiumReady: Promise.resolve(),
      joinVoice: () => connection,
      waitReady: async () => {},
    },
  });
  assert.equal(constructed.length, 1);
  const client = new Client({ intents: constructed[0].intents });
  for (const name of ['Guilds', 'GuildVoiceStates', 'GuildMessages', 'MessageContent']) {
    assert.equal(client.options.intents.has(GatewayIntentBits[name]), true, `${name} intent missing`);
  }
  await session.close();
});

test('refuses to open a receive session with DAVE encryption disabled', async () => {
  await assert.rejects(openReceiveSession({ token: 'not-a-real-token', daveEncryption: false }), {
    name: 'ConfigError',
    code: 'DAVE_REQUIRED',
    message: 'DAVE encryption cannot be disabled',
  });
});

test('a malformed credentials file stays CREDENTIALS_UNREADABLE without its bytes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'send-credentials-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const credentialsPath = join(dir, 'credentials.json');
  writeFileSync(credentialsPath, '{"bots": {"gaebal-susemi": {"token": "FAKE_SEND_SECRET_999"');

  const direct = resolveBotToken({ env: {}, credentialsPath });
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'CREDENTIALS_UNREADABLE');
  assert.equal(JSON.stringify(direct).includes('FAKE_SEND_SECRET_999'), false);

  const opsLogPath = join(dir, 'ops.log');
  // Both logs stay in this test's temp dir: the CLI must never write into the shared e2e/out tree.
  const run = spawnSync(process.execPath,
    ['discord/send.mjs', '--credentials', credentialsPath, '--ops-log', opsLogPath], {
      cwd: VOICE_DIR,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, [TOKEN_ENV]: '', VOICE_SEND_LOG_DIR: dir },
    });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /CREDENTIALS_UNREADABLE/u);
  const sendLogs = readdirSync(dir).filter((name) => name.startsWith('send-') && name.endsWith('.log'));
  assert.equal(sendLogs.length, 1, `the live run must leave exactly one send log in its own dir, saw ${sendLogs.join(', ')}`);
  const surfaces = {
    stderr: run.stderr,
    stdout: run.stdout,
    'ops.log': readFileSync(opsLogPath, 'utf8'),
    [sendLogs[0]]: readFileSync(join(dir, sendLogs[0]), 'utf8'),
  };
  for (const [surface, text] of Object.entries(surfaces)) {
    assert.equal(text.includes('FAKE_SEND_SECRET_999'), false, `the unparsed token bytes must never reach ${surface}`);
  }
});

function makeConstantPcm16(amplitude, sampleCount = 160) {
  const pcm = Buffer.alloc(sampleCount * 2);
  for (let index = 0; index < sampleCount; index += 1) {
    pcm.writeInt16LE(index % 2 === 0 ? amplitude : -amplitude, index * 2);
  }
  return pcm;
}

test('parseArgs accepts --min-duration-sec and --min-rms and enforces bounds', () => {
  const parsed = parseArgs(['--live-capture', '--capture-samples', '3', '--min-duration-sec', '1.5', '--min-rms', '150']);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.options.mode, 'live-capture');
  assert.equal(parsed.options.captureSamples, 3);
  assert.equal(parsed.options.minDurationSec, 1.5);
  assert.equal(parsed.options.minRms, 150);

  const zeroRms = parseArgs(['--live-capture', '--min-rms', '0']);
  assert.deepEqual(zeroRms.errors, []);
  assert.equal(zeroRms.options.minRms, 0);

  assert.match(parseArgs(['--live-capture', '--min-duration-sec', '0']).errors[0], /positive number/);
  assert.match(parseArgs(['--live-capture', '--min-rms', '-1']).errors[0], /non-negative number/);
});

test('evaluateCaptureNoise rejects short or quiet noise buffers and accepts live speech', () => {
  assert.equal(pcm16Rms(Buffer.alloc(0)), 0);
  const thresholds = { minDurationSec: 1.5, minRms: 150 };
  const cases = [
    { durationSec: 0.70, amplitude: 580, rejected: true, reason: 'too_short' },
    { durationSec: 1.38, amplitude: 407, rejected: true, reason: 'too_short' },
    { durationSec: 0.66, amplitude: 56, rejected: true, reason: 'too_short' },
    { durationSec: 2.0, amplitude: 56, rejected: true, reason: 'low_rms' },
    { durationSec: 2.1, amplitude: 600, rejected: false, reason: null },
  ];
  for (const item of cases) {
    const result = evaluateCaptureNoise(
      { durationSec: item.durationSec, pcm: makeConstantPcm16(item.amplitude) },
      thresholds,
    );
    assert.equal(result.rejected, item.rejected);
    assert.equal(result.reason, item.reason);
    assert.equal(result.durationSec, item.durationSec);
    assert.equal(result.rms, item.amplitude);
  }
});

test('deriveDecryptVerdict returns failed when passthroughs > 0 even with successes > 0', () => {
  const verdict = deriveDecryptVerdict({ successes: 10, failures: 0, passthroughs: 2 });
  assert.equal(verdict.decrypt, 'failed');
  assert.equal(verdict.reason, 'DAVE_PASSTHROUGH_ONLY');
});

test('evaluateLiveCaptureOutcome enforces strict DAVE hard-gate and sample count completeness', () => {
  const validBase = { daveDecryptedPackets: 0, decryptFailures: 0, unencryptedPassthroughPackets: 0 };
  const validFinal = {
    daveSessionReady: true,
    daveProtocolVersion: 1,
    passthroughDisabled: true,
    unencryptedPassthroughPackets: 0,
    daveDecryptedPackets: 50,
    decryptFailures: 0,
    decrypt: 'ok',
  };
  const cases = [
    {
      name: 'zero samples',
      input: { samplesCount: 0, needed: 3, finalDave: validFinal, baseDave: validBase },
      expected: { status: 'PENDING_OWNER_LIVE_SPEECH', exitCode: 1 },
    },
    {
      name: 'passthroughDisabled false',
      input: { samplesCount: 3, needed: 3, finalDave: { ...validFinal, passthroughDisabled: false }, baseDave: validBase },
      expected: { status: 'BLOCKED_BY_DAVE_DECRYPT', exitCode: 1 },
    },
    {
      name: 'daveProtocolVersion 0',
      input: { samplesCount: 3, needed: 3, finalDave: { ...validFinal, daveProtocolVersion: 0 }, baseDave: validBase },
      expected: { status: 'DECRYPT_UNPROVEN', exitCode: 1 },
    },
    {
      name: 'unencryptedPassthroughPackets 1',
      input: {
        samplesCount: 3,
        needed: 3,
        finalDave: { ...validFinal, unencryptedPassthroughPackets: 1 },
        baseDave: validBase,
      },
      expected: { status: 'BLOCKED_BY_DAVE_DECRYPT', exitCode: 1 },
    },
    {
      name: 'daveDelta 0',
      input: {
        samplesCount: 3,
        needed: 3,
        finalDave: validFinal,
        baseDave: { ...validBase, daveDecryptedPackets: 50 },
      },
      expected: { status: 'DECRYPT_UNPROVEN', exitCode: 1 },
    },
    {
      name: 'samplesCount < needed (1 < 3)',
      input: { samplesCount: 1, needed: 3, finalDave: validFinal, baseDave: validBase },
      expected: { status: 'CAPTURE_INCOMPLETE', exitCode: 1 },
    },
    {
      name: 'all gates satisfied',
      input: { samplesCount: 3, needed: 3, finalDave: validFinal, baseDave: validBase },
      expected: { status: 'RECEIVE_CAPTURE_OK', exitCode: 0 },
    },
  ];
  for (const row of cases) {
    assert.deepEqual(evaluateLiveCaptureOutcome(row.input), row.expected, row.name);
  }
});

function makeFakeConnection() {
  const listeners = new Map();
  return {
    destroyCalls: 0,
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(handler);
      return this;
    },
    off(event, handler) {
      listeners.get(event)?.delete(handler);
      return this;
    },
    emit(event, ...args) {
      for (const handler of listeners.get(event) ?? []) handler(...args);
    },
    listenerCount(event) {
      return listeners.get(event)?.size ?? 0;
    },
    destroy() {
      this.destroyCalls += 1;
    },
  };
}

function makeRejoinHarness({ ready = true, guildId = DEFAULTS.guildId } = {}) {
  const constructed = [];
  const joins = [];
  const connections = [];
  const state = { ready, destroyed: 0 };
  class MockClient {
    constructor(options) {
      constructed.push(options);
      this.guilds = { cache: new Map([[guildId, { voiceAdapterCreator: {} }]]) };
    }
    async login() {}
    isReady() { return state.ready; }
    async destroy() { state.destroyed += 1; }
  }
  const joinVoice = (options) => {
    const connection = makeFakeConnection();
    joins.push(options);
    connections.push(connection);
    return connection;
  };
  return {
    constructed,
    joins,
    connections,
    state,
    ClientClass: MockClient,
    joinVoice,
    hooks: { ClientClass: MockClient, sodiumReady: Promise.resolve(), joinVoice, waitReady: async () => {} },
  };
}

function assertNoToken(text, token) {
  assert.equal(String(text).includes(token), false, 'token must never appear in errors');
}

test('includeTypingIntent opt-in adds GuildMessageTyping while the default stays at four intents', async () => {
  const defaultHarness = makeRejoinHarness();
  const defaultSession = await openReceiveSession({
    token: 'not-a-real-token',
    hooks: {
      ClientClass: defaultHarness.ClientClass,
      sodiumReady: Promise.resolve(),
      joinVoice: defaultHarness.joinVoice,
      waitReady: async () => {},
    },
  });
  const defaultIntents = new Client({ intents: defaultHarness.constructed[0].intents }).options.intents;
  assert.equal(defaultIntents.has(GatewayIntentBits.GuildMessageTyping), false);
  for (const name of ['Guilds', 'GuildVoiceStates', 'GuildMessages', 'MessageContent']) {
    assert.equal(defaultIntents.has(GatewayIntentBits[name]), true, `${name} intent missing`);
  }
  assert.equal(defaultIntents.bitfield, new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] }).options.intents.bitfield);
  await defaultSession.close();

  const explicitFalse = makeRejoinHarness();
  const falseSession = await openReceiveSession({
    token: 'not-a-real-token',
    includeTypingIntent: false,
    hooks: {
      ClientClass: explicitFalse.ClientClass,
      sodiumReady: Promise.resolve(),
      joinVoice: explicitFalse.joinVoice,
      waitReady: async () => {},
    },
  });
  const falseIntents = new Client({ intents: explicitFalse.constructed[0].intents }).options.intents;
  assert.equal(falseIntents.has(GatewayIntentBits.GuildMessageTyping), false);
  await falseSession.close();

  const typingHarness = makeRejoinHarness();
  const typingSession = await openReceiveSession({
    token: 'not-a-real-token',
    includeTypingIntent: true,
    hooks: {
      ClientClass: typingHarness.ClientClass,
      sodiumReady: Promise.resolve(),
      joinVoice: typingHarness.joinVoice,
      waitReady: async () => {},
    },
  });
  const typingIntents = new Client({ intents: typingHarness.constructed[0].intents }).options.intents;
  assert.equal(typingIntents.has(GatewayIntentBits.GuildMessageTyping), true, 'GuildMessageTyping intent missing');
  for (const name of ['Guilds', 'GuildVoiceStates', 'GuildMessages', 'MessageContent']) {
    assert.equal(typingIntents.has(GatewayIntentBits[name]), true, `${name} intent missing`);
  }
  assert.deepEqual(typingIntents.toArray().filter((name) => name !== 'None'), [
    'Guilds',
    'GuildVoiceStates',
    'GuildMessages',
    'GuildMessageTyping',
    'MessageContent',
  ]);
  await typingSession.close();
});

test('rejoinVoice inherits mute/deaf, destroys the old connection, and rebinds session refs for close()', async () => {
  const harness = makeRejoinHarness();
  const session = await openReceiveSession({
    token: 'not-a-real-token',
    selfMute: false,
    selfDeaf: true,
    hooks: {
      ClientClass: harness.ClientClass,
      sodiumReady: Promise.resolve(),
      joinVoice: harness.joinVoice,
      waitReady: async () => {},
    },
  });
  const oldConnection = session.connection;
  const oldCapture = session.debugCapture;
  oldConnection.emit('debug', '[WS] old line');
  assert.equal(oldCapture.lines.length, 1);

  const result = await session.rejoinVoice({ channelId: '222222222222222222', guildId: DEFAULTS.guildId });
  assert.equal(harness.joins.length, 2);
  assert.equal(harness.joins[1].channelId, '222222222222222222');
  assert.equal(harness.joins[1].selfMute, false);
  assert.equal(harness.joins[1].selfDeaf, true);
  assert.equal(harness.joins[1].daveEncryption, true);
  assert.equal(oldConnection.destroyCalls, 1);
  assert.notEqual(session.connection, oldConnection);
  assert.equal(session.connection, harness.connections[1]);
  assert.equal(result.connection, harness.connections[1]);
  assert.equal(session.channelId, '222222222222222222');
  assert.equal(session.guildId, DEFAULTS.guildId);

  oldConnection.emit('debug', '[WS] stale line after swap');
  assert.equal(oldCapture.lines.length, 1, 'old debug capture must stop listening after rejoin');
  session.connection.emit('debug', '[WS] new line');
  assert.equal(session.debugCapture.lines.length, 1, 'new debug capture must follow the new connection');

  await session.close();
  assert.equal(harness.connections[1].destroyCalls, 1, 'close() must destroy the new connection');
  assert.equal(harness.state.destroyed, 1);
});

test('rejoinVoice refuses DAVE-off before any join and reports typed errors without echoing the token', async () => {
  const token = 'FAKE_REJOIN_SECRET_TOKEN_456';
  const harness = makeRejoinHarness();
  const session = await openReceiveSession({
    token,
    hooks: {
      ClientClass: harness.ClientClass,
      sodiumReady: Promise.resolve(),
      joinVoice: harness.joinVoice,
      waitReady: async () => {},
    },
  });

  await assert.rejects(session.rejoinVoice({ daveEncryption: false }), (error) => {
    assert.equal(error.name, 'ConfigError');
    assert.equal(error.code, 'DAVE_REQUIRED');
    assertNoToken(error.message, token);
    return true;
  });
  assert.equal(harness.joins.length, 1, 'DAVE refusal must not call joinVoice');
  assert.equal(session.connection, harness.connections[0]);

  await assert.rejects(session.rejoinVoice({ guildId: '999999999999999999' }), (error) => {
    assert.equal(error.name, 'ConfigError');
    assert.equal(error.code, 'GUILD_NOT_FOUND');
    assertNoToken(error.message, token);
    return true;
  });
  assert.equal(harness.joins.length, 1, 'missing guild must not call joinVoice');

  harness.state.ready = false;
  await assert.rejects(session.rejoinVoice(), (error) => {
    assert.equal(error.name, 'ConfigError');
    assert.equal(error.code, 'CLIENT_NOT_READY');
    assertNoToken(error.message, token);
    return true;
  });
  assert.equal(harness.joins.length, 1, 'not-ready client must not call joinVoice');
  await session.close();
});

test('rejoinVoice failure during Ready wait tears down the new connection and keeps the old one live', async () => {
  const harness = makeRejoinHarness();
  let waitCalls = 0;
  const session = await openReceiveSession({
    token: 'not-a-real-token',
    hooks: {
      ClientClass: harness.ClientClass,
      sodiumReady: Promise.resolve(),
      joinVoice: harness.joinVoice,
      waitReady: async () => {
        waitCalls += 1;
        if (waitCalls === 2) throw new ConfigError('LOGIN_TIMEOUT', 'timeout waiting for Discord Ready');
      },
    },
  });
  const oldConnection = session.connection;
  await assert.rejects(session.rejoinVoice(), { name: 'ConfigError', code: 'LOGIN_TIMEOUT' });
  assert.equal(harness.connections.length, 2);
  assert.equal(harness.connections[1].destroyCalls, 1);
  assert.equal(oldConnection.destroyCalls, 0);
  assert.equal(session.connection, oldConnection);
  await session.close();
  assert.equal(oldConnection.destroyCalls, 1);
});

test('close() during an in-flight rejoin destroys the pending connection once and blocks late publish', async () => {
  const harness = makeRejoinHarness();
  let releaseReady;
  let waitCalls = 0;
  const session = await openReceiveSession({
    token: 'not-a-real-token',
    hooks: {
      ...harness.hooks,
      waitReady: () => {
        waitCalls += 1;
        if (waitCalls === 1) return Promise.resolve();
        return new Promise((resolveReady) => {
          releaseReady = resolveReady;
        });
      },
    },
  });
  const oldConnection = session.connection;
  const oldCapture = session.debugCapture;
  const rejoinPromise = session.rejoinVoice();
  assert.equal(harness.connections.length, 2);
  const pendingConnection = harness.connections[1];
  await session.close();
  assert.equal(pendingConnection.destroyCalls, 1, 'close must destroy the pending connection exactly once');
  assert.equal(pendingConnection.listenerCount('debug'), 0, 'pending capture must be stopped');
  assert.equal(oldConnection.destroyCalls, 1);

  releaseReady();
  await assert.rejects(rejoinPromise, { name: 'ConfigError', code: 'SESSION_CLOSED' });
  assert.equal(session.connection, oldConnection, 'late Ready must not publish the pending connection');
  assert.equal(session.debugCapture, oldCapture, 'late Ready must not replace the debug capture');
  assert.equal(pendingConnection.destroyCalls, 1, 'pending connection must still be destroyed exactly once');
  assert.equal(pendingConnection.listenerCount('debug'), 0);
  await assert.rejects(session.rejoinVoice(), { name: 'ConfigError', code: 'SESSION_CLOSED' });
  assert.equal(harness.joins.length, 2, 'closed session must not start another join');
});

test('rejoinVoice keeps a same-reference connection alive, swaps captures, and destroys it once on close', async () => {
  const harness = makeRejoinHarness();
  const sharedConnection = makeFakeConnection();
  const joins = [];
  const session = await openReceiveSession({
    token: 'not-a-real-token',
    selfMute: false,
    hooks: {
      ...harness.hooks,
      joinVoice: (options) => {
        joins.push(options);
        return sharedConnection;
      },
    },
  });
  const oldCapture = session.debugCapture;
  sharedConnection.emit('debug', '[WS] before');
  assert.equal(oldCapture.lines.length, 1);

  await session.rejoinVoice();
  assert.equal(joins.length, 2);
  assert.equal(joins[1].selfMute, false);
  assert.equal(joins[1].daveEncryption, true);
  assert.equal(sharedConnection.destroyCalls, 0, 'same-reference connection must not be destroyed by rejoin');
  assert.equal(session.connection, sharedConnection);

  sharedConnection.emit('debug', '[WS] after');
  assert.equal(oldCapture.lines.length, 1, 'old capture must stop listening after rejoin');
  assert.equal(session.debugCapture.lines.length, 1, 'new capture must follow the same connection');
  assert.equal(sharedConnection.listenerCount('debug'), 1, 'only the new capture listener remains');

  await session.close();
  assert.equal(sharedConnection.destroyCalls, 1, 'close must destroy the shared connection exactly once');
});

test('failed rejoin with a same-reference connection does not destroy the live connection', async () => {
  const harness = makeRejoinHarness();
  const sharedConnection = makeFakeConnection();
  let waitCalls = 0;
  const session = await openReceiveSession({
    token: 'not-a-real-token',
    hooks: {
      ...harness.hooks,
      joinVoice: () => sharedConnection,
      waitReady: async () => {
        waitCalls += 1;
        if (waitCalls === 2) throw new Error('ready timeout');
      },
    },
  });
  const oldCapture = session.debugCapture;
  await assert.rejects(session.rejoinVoice(), /ready timeout/);
  assert.equal(sharedConnection.destroyCalls, 0, 'failed same-reference rejoin must not destroy the live connection');
  assert.equal(session.connection, sharedConnection);
  sharedConnection.emit('debug', '[WS] still live');
  assert.equal(oldCapture.lines.length, 1, 'old capture must remain active after a failed same-reference rejoin');
  assert.equal(sharedConnection.listenerCount('debug'), 1, 'failed rejoin capture listener must be detached');
  await session.close();
  assert.equal(sharedConnection.destroyCalls, 1);
});
