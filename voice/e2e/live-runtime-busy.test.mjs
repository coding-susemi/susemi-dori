// Live-runtime regressions for bounded BRIDGE_BODY_BUSY wait/retry in deps.sendToBody.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { parseRoundtripArgs } from './cli-args.mjs';
import { E2E_CODES } from './errors.mjs';
import { wavDurationMs } from './input-wav.mjs';
import { createLiveRuntime } from './live-runtime.mjs';
import { CONFIRM_CHANNEL_ID, GUILD_ID, OWNER_ID, createFakeClient, createFakeStack } from './roundtrip-fixtures.mjs';

class FakeBridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function openBusyRuntime({ sendBody, playAudio, log, bodyBusyWaitMs = 200, bodyBusyPollMs = 2, bodyTimeoutMs } = {}) {
  const { client } = createFakeClient();
  return createLiveRuntime({
    options: {
      confirmChannelId: CONFIRM_CHANNEL_ID,
      bodySession: 'sess-busy',
      confirmTimeoutMs: 1_000,
      silenceMs: 1_000,
      captureTimeoutMs: 1_000,
      ...(bodyTimeoutMs === undefined ? {} : { bodyTimeoutMs }),
    },
    log: log ?? { line: () => {}, fail: () => {} },
    stamp: 'busy-test',
    hooks: {
      auth: () => ({ token: 'test-token' }),
      targets: () => ({ ownerId: OWNER_ID, guildId: GUILD_ID, channelId: CONFIRM_CHANNEL_ID }),
      open: async () => ({ client, connection: {}, close: async () => {} }),
      stack: () => createFakeStack(),
      ...(playAudio === undefined ? {} : { playAudio }),
      sendBody,
      bodyBusyWaitMs,
      bodyBusyPollMs,
    },
  });
}

function buildSynthWav({ byteRate = 48_000, dataBytes, listPayloadBytes = 0 } = {}) {
  const listChunkBytes = listPayloadBytes > 0 ? 8 + listPayloadBytes + (listPayloadBytes % 2) : 0;
  const buf = Buffer.alloc(12 + 24 + listChunkBytes + 8);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(buf.length - 8 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24_000, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  let offset = 36;
  if (listPayloadBytes > 0) {
    buf.write('LIST', offset, 'ascii');
    buf.writeUInt32LE(listPayloadBytes, offset + 4);
    offset += listChunkBytes;
  }
  buf.write('data', offset, 'ascii');
  buf.writeUInt32LE(dataBytes, offset + 4);
  return buf;
}

describe('live runtime sendToBody BRIDGE_BODY_BUSY retry', () => {
  it('retries past transient BRIDGE_BODY_BUSY and succeeds when the 2nd attempt returns OK', async (t) => {
    const lines = [];
    const seen = [];
    let calls = 0;
    const runtime = await openBusyRuntime({
      log: { line: (msg) => lines.push(msg), fail: () => {} },
      sendBody: async (arg) => {
        seen.push(arg);
        calls += 1;
        if (calls === 1) throw new FakeBridgeError('BRIDGE_BODY_BUSY', 'body is busy');
        return { answer: 'OK' };
      },
    });
    t.after(() => runtime.close());
    const result = await runtime.deps.sendToBody({ text: '오늘 날씨 어때' });
    assert.deepEqual(result, { answer: 'OK' });
    assert.equal(calls, 2);
    assert.deepEqual(seen, [
      { transcript: '오늘 날씨 어때', bodySession: 'sess-busy', timeoutMs: 240_000 },
      { transcript: '오늘 날씨 어때', bodySession: 'sess-busy', timeoutMs: 240_000 },
    ]);
    assert.deepEqual(
      lines.filter((line) => line === 'body: busy; waiting for current turn'),
      ['body: busy; waiting for current turn'],
    );
  });

  it('fails immediately without retrying on BODY_ENDPOINT_CLOSED', async (t) => {
    let calls = 0;
    const runtime = await openBusyRuntime({
      sendBody: async () => {
        calls += 1;
        throw new FakeBridgeError('BODY_ENDPOINT_CLOSED', 'endpoint closed');
      },
    });
    t.after(() => runtime.close());
    await assert.rejects(
      () => runtime.deps.sendToBody({ text: '테스트' }),
      (error) => error.code === 'BODY_ENDPOINT_CLOSED',
    );
    assert.equal(calls, 1);
  });

  it('aborts cleanly on runtime.abort while waiting on BRIDGE_BODY_BUSY', async (t) => {
    let calls = 0;
    let runtime;
    runtime = await openBusyRuntime({
      bodyBusyWaitMs: 5_000,
      bodyBusyPollMs: 5_000,
      log: {
        line: (msg) => {
          if (msg === 'body: busy; waiting for current turn') {
            queueMicrotask(() => runtime.abort('SIGINT'));
          }
        },
        fail: () => {},
      },
      sendBody: async () => {
        calls += 1;
        throw new FakeBridgeError('BRIDGE_BODY_BUSY', 'body is busy');
      },
    });
    t.after(() => runtime.close());
    await assert.rejects(
      () => runtime.deps.sendToBody({ text: '테스트' }),
      (error) => error.code === E2E_CODES.INTERRUPTED,
    );
    assert.equal(calls, 1);
  });

  it('rethrows BRIDGE_BODY_BUSY once the wait budget expires', async (t) => {
    const lines = [];
    const runtime = await openBusyRuntime({
      bodyBusyWaitMs: 15,
      bodyBusyPollMs: 5,
      log: { line: (msg) => lines.push(msg), fail: () => {} },
      sendBody: async () => {
        throw new FakeBridgeError('BRIDGE_BODY_BUSY', 'still busy');
      },
    });
    t.after(() => runtime.close());
    await assert.rejects(
      () => runtime.deps.sendToBody({ text: '테스트' }),
      (error) => error.code === 'BRIDGE_BODY_BUSY',
    );
    assert.equal(lines.includes('body: busy; waiting for current turn'), true);
  });

  it('forwards custom --body-timeout-ms as timeoutMs to sendBody', async (t) => {
    const parsed = parseRoundtripArgs(['--body-timeout-ms', '360000']);
    assert.deepEqual(parsed.errors, []);
    const seen = [];
    const runtime = await openBusyRuntime({
      bodyTimeoutMs: parsed.options.bodyTimeoutMs,
      sendBody: async (arg) => {
        seen.push(arg);
        return { answer: 'OK' };
      },
    });
    t.after(() => runtime.close());
    await runtime.deps.sendToBody({ text: '긴 작업 확인' });
    assert.deepEqual(seen, [
      { transcript: '긴 작업 확인', bodySession: 'sess-busy', timeoutMs: 360_000 },
    ]);
  });
});

describe('wavDurationMs and live runtime playback timeout scaling', () => {
  it('computes duration across an intervening LIST chunk and ignores non-RIFF input', () => {
    const wav = buildSynthWav({ byteRate: 48_000, dataBytes: 48_000 * 95, listPayloadBytes: 5 });
    assert.equal(wavDurationMs(wav), 95_000);
    assert.equal(wavDurationMs(Buffer.from('not-a-wav')), 0);
    assert.equal(wavDurationMs(null), 0);
  });

  it('passes >= 120_000 timeoutMs for short clips and wavDurationMs + 30_000 for >60s clips', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'live-runtime-wav-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const shortPath = join(dir, 'short.wav');
    const longPath = join(dir, 'long.wav');
    writeFileSync(shortPath, buildSynthWav({ byteRate: 48_000, dataBytes: 48_000 * 2 }));
    writeFileSync(longPath, buildSynthWav({ byteRate: 48_000, dataBytes: 48_000 * 95, listPayloadBytes: 6 }));

    const seenTimeouts = [];
    const runtime = await openBusyRuntime({
      playAudio: async (_conn, _clip, opts) => {
        seenTimeouts.push(opts.timeoutMs);
        return { elapsedMs: 1, playbackDurationMs: 1 };
      },
    });
    t.after(() => runtime.close());

    await runtime.deps.playReply({ wavPath: shortPath });
    await runtime.deps.playReply({ wavPath: longPath });
    assert.deepEqual(seenTimeouts, [120_000, 125_000]);
  });
});
