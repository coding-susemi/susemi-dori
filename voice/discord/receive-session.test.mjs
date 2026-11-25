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
import { DEFAULTS, openReceiveSession } from './receive-session.mjs';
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
