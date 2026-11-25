import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPcm16kDownmixer, encodeWav } from './wav.mjs';
import {
  classifyDebugLine,
  deriveDecryptVerdict,
  inspectDaveState,
  redactDebugMessage,
  waitForDaveReady,
} from './dave-observer.mjs';
import { DEFAULTS, NotInVoiceError, resolveDiscordAuth, resolveTargets, subscribeToSpeaker } from './receive-session.mjs';
import { readDiscordCredentials } from './credentials.mjs';
import { writeCaptureWav } from './capture.mjs';
import { INJECTED_DAVE_ERROR, parseArgs, runInjectDaveDecryptFailure, runNotInVoice } from './receive.mjs';

// The receipt must record whichever @discordjs/voice is actually installed, not a pinned literal.
const INSTALLED_VOICE_VERSION = JSON.parse(
  readFileSync(new URL('../node_modules/@discordjs/voice/package.json', import.meta.url), 'utf8'),
).version;

function captureConsoleError(run) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));
  try {
    return { result: run(), text: () => lines.join('\n') };
  } finally {
    console.error = original;
  }
}

async function captureConsoleErrorAsync(run) {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));
  try {
    return { result: await run(), text: () => lines.join('\n') };
  } finally {
    console.error = original;
  }
}

test('parseArgs maps each mode and value flag', () => {
  const precheck = parseArgs(['--precheck', '--guild', '1', '--channel', '2', '--owner', '3']);
  assert.deepEqual(precheck.errors, []);
  assert.equal(precheck.options.mode, 'precheck');
  assert.equal(precheck.options.guildId, '1');
  assert.equal(precheck.options.channelId, '2');
  assert.equal(precheck.options.ownerId, '3');
  const samples = parseArgs(['--live-capture', '--capture-samples', '3', '--out', 'x.json']);
  assert.equal(samples.options.captureSamples, 3);
  assert.equal(samples.options.outPath, 'x.json');
  assert.equal(parseArgs(['--not-in-voice']).options.mode, 'not-in-voice');
  assert.equal(parseArgs(['--inject-dave-decrypt-failure']).options.mode, 'inject-dave-decrypt-failure');
});

test('parseArgs rejects unknown, duplicate, and malformed arguments', () => {
  assert.match(parseArgs(['--bogus']).errors[0], /unknown argument/);
  assert.match(parseArgs(['--precheck', '--live-capture']).errors[0], /multiple modes/);
  assert.match(parseArgs(['--precheck', '--capture-samples', 'zero']).errors[0], /positive number/);
  assert.match(parseArgs(['--precheck', '--guild']).errors[0], /requires a value/);
});

test('resolveTargets prefers explicit flags, then the credentials server, then defaults', () => {
  assert.deepEqual(resolveTargets({ guildId: '9', channelId: '8', ownerId: '7' }), { guildId: '9', channelId: '8', ownerId: '7' });
  assert.deepEqual(resolveTargets({ currentServer: '5' }), { guildId: '5', channelId: DEFAULTS.channelId, ownerId: DEFAULTS.ownerId });
  assert.deepEqual(resolveTargets(), { guildId: DEFAULTS.guildId, channelId: DEFAULTS.channelId, ownerId: DEFAULTS.ownerId });
});

test('credentials JSON parse errors never echo the raw file text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'susemi-credentials-'));
  const credentialsPath = join(dir, 'discordbot-credentials.json');
  // A bare secret is invalid JSON, and Node quotes the whole input in the parser message.
  writeFileSync(credentialsPath, 'FAKE_LEAK_TOKEN_999', 'utf8');
  try {
    assert.throws(() => resolveDiscordAuth({ env: {}, credentialsPath }), (error) => {
      assert.equal(error.code, 'CREDENTIALS_UNREADABLE');
      assert.equal(error.message, 'Discord bot credentials file is unreadable or invalid JSON');
      assert.equal(String(error.stack).includes('FAKE_LEAK_TOKEN_999'), false);
      return true;
    });
    assert.deepEqual(readDiscordCredentials({ env: {}, credentialsPath }), { ok: false, code: 'CREDENTIALS_UNREADABLE' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deriveDecryptVerdict never reports ok without decrypted packets', () => {
  assert.deepEqual(deriveDecryptVerdict({ successes: 3 }), { decrypt: 'ok', reason: 'DAVE_DECRYPTED_PACKETS_OBSERVED' });
  assert.equal(deriveDecryptVerdict({ failures: 1 }).decrypt, 'failed');
  assert.equal(deriveDecryptVerdict({ passthroughs: 4 }).reason, 'DAVE_PASSTHROUGH_ONLY');
  assert.equal(deriveDecryptVerdict({}).decrypt, 'pending_live_speech');
});

test('debug capture tags lines and redacts voice tokens and secret keys', () => {
  assert.equal(classifyDebugLine('[DAVE] Session initialized'), 'DAVE');
  assert.equal(classifyDebugLine('[WS] >> {"op":0}'), 'WS');
  assert.equal(classifyDebugLine('[NW] [DAVE] Transition executed'), 'DAVE');
  assert.equal(classifyDebugLine('[NW] [WS] << {"op":2}'), 'WS');
  assert.equal(classifyDebugLine('[NW] state change:'), 'NW');
  assert.equal(classifyDebugLine('plain state change'), 'OTHER');
  const redacted = redactDebugMessage('[WS] >> {"op":0,"d":{"token":"abc123","secret_key":[1,2,3]}}');
  assert.ok(!redacted.includes('abc123'));
  assert.ok(!redacted.includes('[1,2,3]'));
  assert.match(redacted, /"token":"\[REDACTED\]"/);
  assert.match(redacted, /"secret_key":"\[REDACTED\]"/);
});

test('inspectDaveState reports an absent session honestly', () => {
  const state = inspectDaveState(null, DEFAULTS.ownerId);
  assert.equal(state.source, 'absent');
  assert.equal(state.daveSessionPresent, false);
  assert.equal(state.daveDecryptedPackets, 0);
  assert.equal(state.decrypt, 'pending_live_speech');
});

test('inspectDaveState reads live wrapper and native counters', () => {
  const native = {
    ready: true,
    getDecryptionStats: () => ({ successes: 5, failures: 0, passthroughs: 0, attempts: 5, duration: 42 }),
    canPassthrough: () => false,
    status: 3,
    epoch: 1n,
    ownLeafIndex: 0,
    ciphersuite: 1,
    getUserIds: () => ['owner'],
  };
  const dave = {
    protocolVersion: 1,
    session: native,
    lastTransitionId: 0,
    pendingTransitions: new Map(),
    reinitializing: false,
    consecutiveFailures: 0,
    failureTolerance: 36,
    downgraded: false,
    get voicePrivacyCode() {
      return 'ABC12';
    },
  };
  const connection = {
    state: {
      status: 'ready',
      networking: {
        state: {
          code: 4,
          dave,
          connectionData: { encryptionMode: 'aead_aes256_gcm_rtpsize', connectedClients: new Set(['owner']) },
        },
      },
    },
  };
  const state = inspectDaveState(connection, 'owner');
  assert.equal(state.source, 'live');
  assert.equal(state.daveSessionReady, true);
  assert.equal(state.daveProtocolVersion, 1);
  assert.equal(state.passthroughDisabled, true);
  assert.equal(state.daveDecryptedPackets, 5);
  assert.equal(state.decrypt, 'ok');
  assert.equal(state.ownerInChannel, true);
  assert.equal(state.wrapper.epoch, '1');
  assert.equal(state.wrapper.lastTransitionId, 0);
});

test('waitForDaveReady resolves immediately for a ready session and times out otherwise', async () => {
  const ready = { state: { networking: { state: { dave: { protocolVersion: 1, session: { ready: true } } } } } };
  assert.equal(await waitForDaveReady(ready, { timeoutMs: 100 }), true);
  const notReady = { state: { networking: { state: { dave: { protocolVersion: 1, session: { ready: false } } } } } };
  assert.equal(await waitForDaveReady(notReady, { timeoutMs: 30, intervalMs: 10 }), false);
});

test('subscribeToSpeaker refuses to subscribe without a joined voice connection', () => {
  assert.throws(() => subscribeToSpeaker({ connection: null, userId: DEFAULTS.ownerId }), NotInVoiceError);
  assert.throws(() => subscribeToSpeaker({ connection: { state: { status: 'connecting' } }, userId: DEFAULTS.ownerId }), /not in voice/);
});

test('not-in-voice mode logs the failure and exits 1', () => {
  const captured = captureConsoleError(() => runNotInVoice());
  assert.equal(captured.result, 1);
  assert.match(captured.text(), /not in voice/);
});

test('WAV encoding writes a valid 16-bit PCM header', () => {
  const pcm = Buffer.from([0, 0, 1, 0, 2, 0, 3, 0]);
  const wav = encodeWav(pcm, { sampleRate: 48000, channels: 2 });
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 2);
  assert.equal(wav.readUInt32LE(24), 48000);
  assert.equal(wav.readUInt32LE(28), 192000);
  assert.equal(wav.readUInt16LE(32), 4);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), pcm.length);
});

test('downmixer converts 3 stereo frames to 1 mono sample and carries leftovers', () => {
  const downmixer = createPcm16kDownmixer();
  const first = Buffer.alloc(8);
  first.writeInt16LE(1000, 0);
  first.writeInt16LE(2000, 2);
  first.writeInt16LE(3000, 4);
  first.writeInt16LE(4000, 6);
  assert.equal(downmixer.push(first).length, 0);
  const second = Buffer.alloc(4);
  second.writeInt16LE(5000, 0);
  second.writeInt16LE(6000, 2);
  const mono = downmixer.push(second);
  assert.equal(mono.length, 2);
  assert.equal(mono.readInt16LE(0), 3500);
});

test('writeCaptureWav produces 48k stereo and 16k mono WAV variants', () => {
  const dir = mkdtempSync(join(tmpdir(), 'susemi-wav-export-'));
  try {
    const pcm = Buffer.alloc(4800 * 4);
    const stereoPath = join(dir, 'receive.wav');
    const monoPath = join(dir, 'stt-sample-1.wav');
    writeCaptureWav(stereoPath, pcm, { sampleRate: 48000 });
    writeCaptureWav(monoPath, pcm, { sampleRate: 16000 });
    const stereo = readFileSync(stereoPath);
    const mono = readFileSync(monoPath);
    assert.equal(stereo.readUInt16LE(22), 2);
    assert.equal(stereo.readUInt32LE(24), 48000);
    assert.equal(stereo.readUInt32LE(40), pcm.length);
    assert.equal(mono.readUInt16LE(22), 1);
    assert.equal(mono.readUInt32LE(24), 16000);
    assert.equal(mono.readUInt32LE(40), pcm.length / 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('injected DAVE decrypt failure hits the real stream error boundary and writes a receipt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'susemi-dave-inject-'));
  const outPath = join(dir, 'dave-decrypt-blocked.json');
  try {
    const captured = await captureConsoleErrorAsync(() => runInjectDaveDecryptFailure({ outPath }));
    assert.equal(captured.result, 1);
    assert.match(captured.text(), /Failed to decrypt: DecryptionFailed\(UnencryptedWhenPassthroughDisabled\)/);
    assert.match(captured.text(), /BLOCKED_BY_DAVE_DECRYPT/);
    const receipt = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(receipt.status, 'BLOCKED_BY_DAVE_DECRYPT');
    assert.equal(receipt.injected, true);
    assert.equal(receipt.error.message, INJECTED_DAVE_ERROR);
    assert.equal(receipt.injectionObserved, true);
    assert.equal(receipt.library.version, INSTALLED_VOICE_VERSION);
    assert.equal(receipt.daveState.decrypt, 'failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
