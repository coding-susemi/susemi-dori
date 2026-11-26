// Send-path regressions: a 60-75 s answer clip must not be cut at the 60 s player deadline,
// and one Discord login/voice join is reused for several clips (Todo 6 comparison playback).
// The live session is driven entirely through injected hooks; no gateway, ffmpeg, or audio is used.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';

import { openVoiceSendSession, resolveClipTimeoutMs } from './send.mjs';
import { wavDurationMs } from '../e2e/input-wav.mjs';

const GUILD_ID = 'guild-1';
const CHANNEL_ID = 'channel-1';

/** Mono 24 kHz PCM16 header with an explicit byteRate (48000) and data size. */
function buildWav({ byteRate = 48_000, dataBytes = 0 } = {}) {
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(24_000, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

function clip(seconds) {
  const wav = buildWav({ dataBytes: 48_000 * seconds });
  assert.equal(wavDurationMs(wav), Math.ceil(seconds * 1000));
  return wav;
}

function quietLog() {
  const lines = [];
  return { lines, line: (message) => lines.push(message), fail: (message) => lines.push(message) };
}

describe('resolveClipTimeoutMs', () => {
  it('keeps the 120 s floor for short clips', () => {
    assert.equal(resolveClipTimeoutMs(clip(0.5)), 120_000);
    assert.equal(resolveClipTimeoutMs(clip(2)), 120_000);
    assert.equal(resolveClipTimeoutMs(clip(60)), 120_000);
    assert.equal(resolveClipTimeoutMs(Buffer.from('not-a-wav')), 120_000);
  });

  it('scales to wavDurationMs + 30 s for a 95 s WAV', () => {
    assert.equal(wavDurationMs(clip(95)), 95_000);
    assert.equal(resolveClipTimeoutMs(clip(95)), 125_000);
    assert.equal(resolveClipTimeoutMs(clip(150)), 180_000);
  });
});

describe('openVoiceSendSession lifecycle', () => {
  it('logs in once, joins once, plays sequentially with scaled deadlines, and closes once', async () => {
    const calls = { login: 0, destroy: 0, join: 0, ready: 0, connectionDestroy: 0 };
    const played = [];
    class FakeClient extends EventEmitter {
      constructor() {
        super();
        this.user = { username: 'fake-bot' };
        this.guilds = { cache: new Map([[GUILD_ID, { voiceAdapterCreator: { fake: true } }]]) };
      }

      login(token) {
        calls.login += 1;
        calls.token = token;
        queueMicrotask(() => this.emit('clientReady'));
        return Promise.resolve();
      }

      async destroy() {
        calls.destroy += 1;
      }
    }
    const connection = { destroy: () => { calls.connectionDestroy += 1; } };
    const log = quietLog();
    const session = await openVoiceSendSession({
      token: 'test-token',
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      log,
      hooks: {
        ClientClass: FakeClient,
        joinVoice: (options) => {
          calls.join += 1;
          calls.joinOptions = options;
          return connection;
        },
        entersReady: async (conn, status, timeoutMs) => {
          calls.ready += 1;
          calls.readyArgs = { conn, status, timeoutMs };
          return conn;
        },
        playAudio: async (conn, audio, options) => {
          played.push({ conn, timeoutMs: options.timeoutMs, ffmpegPath: options.ffmpegPath });
          return { elapsedMs: 1, playbackDurationMs: wavDurationMs(audio) };
        },
      },
    });

    const short = clip(2);
    const long = clip(95);
    const first = await session.play(short);
    const second = await session.play(long);
    await session.close();
    await session.close();

    assert.equal(calls.login, 1);
    assert.equal(calls.token, 'test-token');
    assert.equal(calls.join, 1);
    assert.equal(calls.ready, 1);
    assert.equal(calls.joinOptions.channelId, CHANNEL_ID);
    assert.equal(calls.joinOptions.guildId, GUILD_ID);
    assert.equal(calls.joinOptions.selfMute, false);
    assert.equal(calls.joinOptions.selfDeaf, false);
    assert.equal(played.length, 2);
    assert.equal(played[0].conn, connection);
    assert.deepEqual(played.map((entry) => entry.timeoutMs), [120_000, 125_000]);
    assert.equal(typeof played[0].ffmpegPath, 'string');
    assert.equal(first.playbackDurationMs, 2_000);
    assert.equal(second.playbackDurationMs, 95_000);
    assert.equal(calls.connectionDestroy, 1);
    assert.equal(calls.destroy, 1, 'close() is idempotent and destroys the client once');
    assert.equal(log.lines.filter((line) => line.startsWith('playback: start')).length, 2);
  });

  it('honours an explicit per-clip timeoutMs override', async () => {
    const seen = [];
    const session = await openVoiceSendSession({
      token: 'test-token',
      guildId: GUILD_ID,
      channelId: CHANNEL_ID,
      hooks: {
        ClientClass: class extends EventEmitter {
          constructor() {
            super();
            this.user = { username: 'fake-bot' };
            this.guilds = { cache: new Map([[GUILD_ID, { voiceAdapterCreator: {} }]]) };
          }

          login() {
            queueMicrotask(() => this.emit('clientReady'));
            return Promise.resolve();
          }

          async destroy() {}
        },
        joinVoice: () => ({ destroy() {} }),
        entersReady: async () => undefined,
        playAudio: async (_conn, _audio, options) => {
          seen.push(options.timeoutMs);
          return { elapsedMs: 1, playbackDurationMs: 1 };
        },
      },
    });
    await session.play(clip(2), { timeoutMs: 7_000 });
    await session.close();
    assert.deepEqual(seen, [7_000]);
  });
});
