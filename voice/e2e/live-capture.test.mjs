// Live-capture noise gate & DAVE fail-fast regressions for captureLiveInput.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { CaptureTimeoutError } from '../discord/capture.mjs';
import { E2E_CODES } from './errors.mjs';
import { captureLiveInput } from './live-capture.mjs';
import { createLiveRuntime } from './live-runtime.mjs';
import { CONFIRM_CHANNEL_ID, GUILD_ID, OWNER_ID, createFakeClient, createFakeStack } from './roundtrip-fixtures.mjs';

function makePcm(amplitude, samples = 1920) {
  const pcm = Buffer.alloc(samples * 2);
  if (amplitude !== 0) {
    for (let i = 0; i < samples; i += 1) {
      pcm.writeInt16LE(amplitude, i * 2);
    }
  }
  return pcm;
}

function makeUtterance({ durationSec = 2.0, amplitude = 500, packets = 20, bytes = 200, dave = {} } = {}) {
  return {
    pcm: makePcm(amplitude),
    packets,
    bytes,
    durationSec,
    decodeErrors: 0,
    dave: {
      daveSessionReady: true,
      daveProtocolVersion: 1,
      passthroughDisabled: true,
      unencryptedPassthroughPackets: 0,
      daveDecryptedPackets: packets,
      decryptFailures: 0,
      decrypt: 'ok',
      ...dave,
    },
  };
}

function makeLog() {
  const lines = [];
  const failLines = [];
  return { lines, failLines, line: (msg) => lines.push(msg), fail: (msg) => { lines.push(msg); failLines.push(msg); } };
}

function tempWav(t, name = 'capture.wav') {
  const dir = mkdtempSync(join(tmpdir(), 'live-capture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, name);
}

describe('captureLiveInput noise gate and DAVE fail-fast', () => {
  it('skips an initial short noise click and accepts the subsequent valid utterance', async (t) => {
    const wavPath = tempWav(t);
    const log = makeLog();
    let calls = 0;
    const utterances = [
      makeUtterance({ durationSec: 0.2, amplitude: 500, packets: 4 }),
      makeUtterance({ durationSec: 2.0, amplitude: 500, packets: 40 }),
    ];
    const result = await captureLiveInput({
      connection: {},
      userId: OWNER_ID,
      silenceMs: 1000,
      timeoutMs: 5000,
      wavPath,
      log,
      minDurationSec: 1.2,
      minRms: 120,
      capture: async () => utterances[calls++],
    });
    assert.equal(calls, 2);
    assert.equal(result.durationSec, 2.0);
    assert.equal(result.packets, 40);
    assert.equal(existsSync(wavPath), true);
    assert.equal(log.lines.some((line) => line.startsWith('receive: skip-noise reason=too_short')), true);
  });

  it('skips an initial low-RMS utterance and accepts the subsequent valid utterance', async (t) => {
    const wavPath = tempWav(t);
    const log = makeLog();
    let calls = 0;
    const utterances = [
      makeUtterance({ durationSec: 2.0, amplitude: 0, packets: 20 }),
      makeUtterance({ durationSec: 2.0, amplitude: 500, packets: 40 }),
    ];
    const result = await captureLiveInput({
      connection: {},
      userId: OWNER_ID,
      silenceMs: 1000,
      timeoutMs: 5000,
      wavPath,
      log,
      minDurationSec: 1.2,
      minRms: 120,
      capture: async () => utterances[calls++],
    });
    assert.equal(calls, 2);
    assert.equal(result.durationSec, 2.0);
    assert.equal(existsSync(wavPath), true);
    assert.equal(log.lines.some((line) => line.startsWith('receive: skip-noise reason=low_rms')), true);
  });

  for (const [label, daveMutation] of [
    ['decrypt=failed', { decrypt: 'failed' }],
    ['decryptFailures>0', { decryptFailures: 1 }],
    ['unencryptedPassthroughPackets>0', { unencryptedPassthroughPackets: 1 }],
  ]) {
    it(`fails immediately with BLOCKED_BY_DAVE_DECRYPT on short noise when ${label}`, async (t) => {
      const wavPath = tempWav(t);
      const log = makeLog();
      let calls = 0;
      await assert.rejects(
        () => captureLiveInput({
          connection: {},
          userId: OWNER_ID,
          silenceMs: 1000,
          timeoutMs: 5000,
          wavPath,
          log,
          minDurationSec: 1.2,
          minRms: 120,
          capture: async () => {
            calls += 1;
            return makeUtterance({ durationSec: 0.2, amplitude: 500, dave: daveMutation });
          },
        }),
        (error) => error.code === 'BLOCKED_BY_DAVE_DECRYPT',
      );
      assert.equal(calls, 1);
      assert.equal(existsSync(wavPath), false);
    });
  }

  it('throws CAPTURE_TIMEOUT when the remaining budget expires after skipping noise', async (t) => {
    const wavPath = tempWav(t);
    const log = makeLog();
    let calls = 0;
    await assert.rejects(
      () => captureLiveInput({
        connection: {},
        userId: OWNER_ID,
        silenceMs: 1000,
        timeoutMs: 5000,
        wavPath,
        log,
        minDurationSec: 1.2,
        minRms: 120,
        capture: async () => {
          calls += 1;
          if (calls === 1) return makeUtterance({ durationSec: 0.2, amplitude: 500 });
          throw new CaptureTimeoutError('no speaker audio within 4999 ms');
        },
      }),
      (error) => error.code === E2E_CODES.CAPTURE_TIMEOUT,
    );
    assert.equal(calls, 2);
    assert.equal(existsSync(wavPath), false);
  });

  it('throws CAPTURE_TIMEOUT immediately when the timeout budget is already exhausted', async (t) => {
    const wavPath = tempWav(t);
    await assert.rejects(
      () => captureLiveInput({
        connection: {},
        userId: OWNER_ID,
        silenceMs: 1000,
        timeoutMs: 0,
        wavPath,
        log: makeLog(),
        minDurationSec: 1.2,
        minRms: 120,
        capture: async () => makeUtterance(),
      }),
      (error) => error.code === E2E_CODES.CAPTURE_TIMEOUT,
    );
  });

  it('logs receive: dave-stats with exact counters before throwing BLOCKED_BY_DAVE_DECRYPT', async (t) => {
    const wavPath = tempWav(t);
    const log = makeLog();
    const dave = { daveSessionReady: false, daveDecryptedPackets: 0, decryptFailures: 3, unencryptedPassthroughPackets: 1, decrypt: 'failed' };
    await assert.rejects(
      () => captureLiveInput({ connection: {}, userId: OWNER_ID, silenceMs: 1000, timeoutMs: 5000, wavPath, log, capture: async () => makeUtterance({ dave }) }),
      (error) => error.code === 'BLOCKED_BY_DAVE_DECRYPT',
    );
    const statsLine = log.failLines.find((line) => line.startsWith('receive: dave-stats '));
    assert.ok(statsLine);
    const parsed = JSON.parse(statsLine.slice('receive: dave-stats '.length));
    assert.equal(parsed.dave.daveSessionReady, false);
    assert.equal(parsed.dave.daveDecryptedPackets, 0);
    assert.equal(parsed.dave.decryptFailures, 3);
    assert.equal(parsed.dave.unencryptedPassthroughPackets, 1);
    assert.equal(parsed.daveBefore.source, 'absent');
    assert.ok(parsed.blockers.includes('daveSessionReady'));
    assert.ok(parsed.blockers.includes('decryptFailures'));
    assert.ok(parsed.blockers.includes('unencryptedPassthroughPackets'));
  });
});

describe('createLiveRuntime DAVE readiness wait', () => {
  const openRuntime = ({ log = makeLog(), signal, session, hooks = {} } = {}) => createLiveRuntime({
    options: { confirmChannelId: CONFIRM_CHANNEL_ID, confirmTimeoutMs: 1000, silenceMs: 1000, captureTimeoutMs: 1000 },
    log,
    stamp: 'dave-wait-test',
    signal,
    hooks: {
      auth: () => ({ token: 't' }),
      targets: () => ({ ownerId: OWNER_ID, guildId: GUILD_ID, channelId: CONFIRM_CHANNEL_ID }),
      open: async () => session,
      stack: () => createFakeStack(),
      ...hooks,
    },
  });

  it('calls hooks.waitDaveReady before returning runtime and skips waitForDaveReady when hooks.open is used alone', async () => {
    const { client } = createFakeClient();
    const connection = { id: 'mock-conn' };
    const events = [];
    const log = makeLog();
    const runtime = await openRuntime({
      log,
      session: { client, connection, close: async () => {} },
      hooks: { waitDaveReady: async (conn, opts) => { events.push({ conn, timeoutMs: opts.timeoutMs }); return true; } },
    });
    assert.deepEqual(events, [{ conn: connection, timeoutMs: 15_000 }]);
    assert.equal(typeof runtime.deps.captureInput, 'function');
    assert.equal(log.lines.includes('receive: dave=ready'), true);
    await runtime.close();

    const skipped = await openRuntime({ session: { client, connection: {}, close: async () => {} } });
    await skipped.close();
  });

  it('closes the Discord session if aborted while waiting for DAVE readiness', async () => {
    const { client } = createFakeClient();
    const controller = new AbortController();
    let closes = 0;
    await assert.rejects(
      () => openRuntime({
        signal: controller.signal,
        session: { client, connection: {}, close: async () => { closes += 1; } },
        hooks: { waitDaveReady: async () => { controller.abort(new Error('abort-during-dave')); return false; } },
      }),
      (error) => error.code === E2E_CODES.INTERRUPTED,
    );
    assert.equal(closes, 1);
  });
});
