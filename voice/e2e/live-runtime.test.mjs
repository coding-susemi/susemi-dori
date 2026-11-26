// Live-runtime regressions: the real createLiveRuntime wired to fake Discord/model boundaries.
// No gateway connection, no ffmpeg, no model worker, and no GPU is touched.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createTestToneWavBuffer } from '../discord/send.mjs';
import { runRoundtrip } from './pipeline.mjs';
import { OUT_DIR, noticePaths } from './runtime.mjs';
import {
  CONFIRM_CHANNEL_ID,
  OWNER_ID,
  createFakeClient,
  createFakeLiveRuntime,
  createFakeStack,
} from './roundtrip-fixtures.mjs';
import { createTimeline } from './telemetry.mjs';

const PIPELINE_OPTIONS = Object.freeze({
  confirmChannelId: CONFIRM_CHANNEL_ID,
  confirmMode: 'interactive',
  replyWavPath: 'C:/fixtures/reply.wav',
});

function ownerMessage(content) {
  return {
    id: `msg-${content}`,
    content,
    channelId: CONFIRM_CHANNEL_ID,
    createdTimestamp: Date.now(),
    author: { id: OWNER_ID, bot: false },
    mentions: { users: new Map() },
  };
}

function fakeUtterance(dave = {}) {
  return {
    // Non-empty audio: the capture gate refuses an empty silent end even after a DAVE snapshot.
    pcm: Buffer.alloc(1920),
    packets: 3,
    bytes: 12,
    durationSec: 0.1,
    decodeErrors: 0,
    dave: {
      daveSessionReady: true,
      daveProtocolVersion: 1,
      passthroughDisabled: true,
      unencryptedPassthroughPackets: 0,
      daveDecryptedPackets: 4,
      decryptFailures: 0,
      decrypt: 'ok',
      ...dave,
    },
  };
}

/** A connection whose DAVE session reports `successes` cumulative decrypted packets for the owner. */
function daveConnection(successes) {
  return {
    state: {
      status: 'ready',
      networking: {
        state: {
          connectionData: { encryptionMode: 'aead_xchacha20_poly1305_rtpsize', connectedClients: new Set([OWNER_ID]) },
          dave: {
            protocolVersion: 1,
            session: {
              ready: true,
              getDecryptionStats: () => ({ successes, failures: 0, passthroughs: 0 }),
              canPassthrough: () => false,
            },
          },
        },
      },
    },
  };
}

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'live-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('live DAVE hard gate', () => {
  for (const [blocker, mutation] of [
    ['daveSessionReady', { daveSessionReady: false }],
    ['unencryptedPassthroughPackets', { unencryptedPassthroughPackets: 2 }],
  ]) {
    it(`blocks a capture whose ${blocker} is unproven and never calls STT`, async () => {
      const stack = createFakeStack();
      const runtime = await createFakeLiveRuntime({
        stack,
        hooks: { capture: async () => fakeUtterance(mutation) },
      });
      runtime.deps.notify = async () => ({ played: false });
      const result = await runRoundtrip({ options: PIPELINE_OPTIONS, deps: runtime.deps, timeline: createTimeline() });
      assert.equal(result.code, 'BLOCKED_BY_DAVE_DECRYPT');
      assert.match(result.message, new RegExp(blocker, 'u'));
      assert.equal(stack.calls.transcribe, 0);
      assert.equal(result.receive, null);
      await runtime.close();
    });
  }

  it('hands over a WAV only once every DAVE proof holds', async (t) => {
    const stack = createFakeStack();
    const runtime = await createFakeLiveRuntime({
      stack,
      hooks: { capture: async () => fakeUtterance({ daveDecryptedPackets: 4 }) },
      stamp: 'fake-live-gate',
    });
    const capturePath = join(OUT_DIR, 'roundtrip-capture-fake-live-gate.wav');
    t.after(() => rmSync(capturePath, { force: true }));
    const capture = await runtime.deps.captureInput();
    assert.equal(capture.mode, 'live-capture');
    assert.equal(capture.dave.decrypt, 'ok');
    assert.equal(capture.daveBefore.daveDecryptedPackets, 0);
    assert.equal(capture.wavPath, capturePath);
    assert.equal(stack.calls.transcribe, 0);
    await runtime.close();
  });

  it('blocks a silent end whose cumulative decrypt count did not advance', async (t) => {
    const stack = createFakeStack();
    const { client } = createFakeClient();
    const stamp = 'fake-live-stale-decrypt';
    const capturePath = join(OUT_DIR, `roundtrip-capture-${stamp}.wav`);
    t.after(() => rmSync(capturePath, { force: true }));
    const runtime = await createFakeLiveRuntime({
      stack,
      client,
      session: { client, connection: daveConnection(7), close: async () => {} },
      hooks: { capture: async () => fakeUtterance({ daveDecryptedPackets: 7 }) },
      stamp,
    });
    runtime.deps.notify = async () => ({ played: false });
    const result = await runRoundtrip({ options: PIPELINE_OPTIONS, deps: runtime.deps, timeline: createTimeline() });
    assert.equal(result.code, 'BLOCKED_BY_DAVE_DECRYPT');
    assert.match(result.message, /daveDecryptedPacketsDelta/u);
    assert.equal(existsSync(capturePath), false);
    assert.equal(stack.calls.transcribe, 0);
    assert.equal(result.receive, null);
    await runtime.close();
  });

  it('blocks an empty silent end even when the session already decrypted packets', async (t) => {
    const stack = createFakeStack();
    const { client } = createFakeClient();
    const stamp = 'fake-live-empty-pcm';
    const capturePath = join(OUT_DIR, `roundtrip-capture-${stamp}.wav`);
    t.after(() => rmSync(capturePath, { force: true }));
    const runtime = await createFakeLiveRuntime({
      stack,
      client,
      session: { client, connection: daveConnection(0), close: async () => {} },
      hooks: { capture: async () => ({ ...fakeUtterance(), packets: 0, bytes: 0 }) },
      stamp,
    });
    runtime.deps.notify = async () => ({ played: false });
    const result = await runRoundtrip({ options: PIPELINE_OPTIONS, deps: runtime.deps, timeline: createTimeline() });
    assert.equal(result.code, 'BLOCKED_BY_DAVE_DECRYPT');
    assert.match(result.message, /capturePackets/u);
    assert.match(result.message, /captureBytes/u);
    assert.equal(existsSync(capturePath), false);
    assert.equal(stack.calls.transcribe, 0);
    assert.equal(result.receive, null);
    await runtime.close();
  });
});

describe('live owner confirmation over the gateway', () => {
  for (const [content, forwarded, kind] of [
    ['확인', '테스트 전사입니다', 'confirm'],
    ['수정: 정정된 요청입니다', '정정된 요청입니다', 'correct'],
  ]) {
    it(`routes a non-mention ${JSON.stringify(content)} through messageCreate`, async (t) => {
      const dir = tempDir(t);
      const recordingPath = join(dir, 'owner.wav');
      writeFileSync(recordingPath, createTestToneWavBuffer());
      const { client } = createFakeClient();
      const runtime = await createFakeLiveRuntime({
        client,
        options: { inputWav: recordingPath, ownerHeardSummary: '본체 답변의 핵심', ownerHeardMatches: true },
      });
      const bodies = [];
      const replyWavPath = join(dir, 'reply.wav');
      runtime.deps.synthesizeReply = async ({ wavPath }) => {
        writeFileSync(wavPath, createTestToneWavBuffer());
        return { wavPath };
      };
      runtime.deps.sendToBody = async ({ text }) => {
        bodies.push(text);
        return { answer: '본체 답변의 핵심', verifiedInEntries: true, clientMessageId: 'c1', disposition: 'started' };
      };
      const awaitConfirmation = runtime.deps.awaitConfirmation;
      runtime.deps.awaitConfirmation = async () => {
        const pending = awaitConfirmation();
        client.emit('messageCreate', ownerMessage(content));
        return pending;
      };
      const result = await runRoundtrip({
        options: { ...PIPELINE_OPTIONS, replyWavPath },
        deps: runtime.deps,
        timeline: createTimeline(),
      });
      assert.equal(result.status, 'OK', result.message ?? '');
      assert.equal(result.confirmation.kind, kind);
      assert.deepEqual(bodies, [forwarded]);
      await runtime.close();
    });
  }
});

describe('gpu-blocked notices never touch Fish-Speech', () => {
  it('announces a GPU block with a CPU test tone', async () => {
    const stack = createFakeStack();
    const runtime = await createFakeLiveRuntime({ stack });
    const notice = await runtime.deps.notify({ kind: 'gpu-blocked', code: 'GPU_BUSY_GAME_ACTIVE', message: '게임 실행 중 GPU 절전' });
    assert.equal(notice.mode, 'discord-test-tone');
    assert.equal(notice.reason, 'gpu-blocked-no-tts');
    assert.equal(stack.calls.touchTts, 0);
    assert.equal(stack.calls.synthesize, 0);
    await runtime.close();
  });

  it('still attempts TTS for an ordinary failure notice', async () => {
    const stack = createFakeStack();
    const runtime = await createFakeLiveRuntime({ stack });
    await runtime.deps.notify({ kind: 'failure', code: 'BODY_ENDPOINT_TIMEOUT', message: 'body timeout' });
    assert.equal(stack.calls.touchTts, 1);
    assert.equal(stack.calls.synthesize, 1);
    await runtime.close();
  });

  it('checks the guard before a pre-ensureGpu failure notice loads a GPU engine', async () => {
    const stack = createFakeStack({ guardLoaded: false });
    stack.guard.ensureCanLoad = async () => ({
      allowed: false, code: 'GPU_BUSY_GAME_ACTIVE', reason: 'gpu_reload_blocked: game_active',
      notice: '게임 실행 중 GPU 절전',
    });
    const runtime = await createFakeLiveRuntime({ stack });
    const notice = await runtime.deps.notify({ kind: 'failure', code: 'BLOCKED_BY_DAVE_DECRYPT', message: 'dave decrypt not proven' });
    assert.equal(notice.mode, 'discord-test-tone');
    assert.equal(notice.reason, 'gpu-blocked-no-tts');
    assert.equal(notice.blockedCode, 'GPU_BUSY_GAME_ACTIVE');
    assert.equal(stack.calls.touchTts, 0);
    assert.equal(stack.calls.synthesize, 0);
    await runtime.close();
  });

  it('plays a pre-ensureGpu failure notice over TTS once the guard allows a reload', async (t) => {
    const stack = createFakeStack({ guardLoaded: false });
    stack.guard.ensureCanLoad = async () => ({ allowed: true, reloaded: true, event: 'gpu_reloaded' });
    const noticePath = noticePaths('fake-live');
    t.after(() => rmSync(noticePath, { force: true }));
    stack.tts.synthesize = async (text, wavPath) => {
      stack.calls.synthesize += 1;
      writeFileSync(wavPath, createTestToneWavBuffer());
      return { wavPath, durationMs: 1, text };
    };
    const runtime = await createFakeLiveRuntime({ stack });
    const notice = await runtime.deps.notify({ kind: 'failure', code: 'BLOCKED_BY_DAVE_DECRYPT', message: 'dave decrypt not proven' });
    assert.equal(notice.mode, 'discord-tts');
    assert.equal(notice.fallbackCode, undefined);
    assert.equal(stack.calls.touchTts, 1);
    assert.equal(stack.calls.synthesize, 1);
    await runtime.close();
  });

  it('keeps CPU-engine notices off the GPU gate and off synthesizeFish', async (t) => {
    const stack = createFakeStack({ engine: 'supertonic3' });
    let gated = 0;
    stack.guard.ensureCanLoad = async () => {
      gated += 1;
      return { allowed: false, code: 'GPU_BUSY_GAME_ACTIVE' };
    };
    const noticePath = noticePaths('fake-live');
    t.after(() => rmSync(noticePath, { force: true }));
    stack.tts.synthesize = async (text, wavPath) => {
      stack.calls.synthesize += 1;
      writeFileSync(wavPath, createTestToneWavBuffer());
      return { wavPath, durationMs: 1, text };
    };
    const runtime = await createFakeLiveRuntime({ stack });
    assert.deepEqual(runtime.ttsEngine, { engine: 'supertonic3', usesGpu: false, voiceStyle: 'F1' });
    const notice = await runtime.deps.notify({ kind: 'failure', code: 'BODY_ENDPOINT_TIMEOUT', message: 'body timeout' });
    // A fake without synthesizeFish proves the notice path uses tts.synthesize only.
    assert.equal(notice.mode, 'discord-tts');
    assert.equal(notice.fallbackCode, undefined);
    assert.equal(stack.calls.synthesize, 1);
    assert.equal(gated, 0);
    await runtime.close();
  });

  it('synthesizes the reply through tts.synthesize for the resolved engine', async () => {
    const stack = createFakeStack({ engine: 'supertonic3', voiceStyle: 'F2' });
    const runtime = await createFakeLiveRuntime({ stack });
    const reply = await runtime.deps.synthesizeReply({ text: '답변입니다', wavPath: 'C:/fixtures/reply.wav' });
    assert.equal(stack.calls.synthesize, 1);
    assert.equal(stack.calls.touchTts, 1);
    assert.equal(reply.engine, 'supertonic3');
    assert.equal(runtime.ttsEngine.engine, 'supertonic3');
    assert.equal(runtime.ttsEngine.voiceStyle, 'F2');
    await runtime.close();
  });
});

describe('runtime cleanup', () => {
  it('closes the model stack even when the Discord session close rejects', async () => {
    const stack = createFakeStack();
    const { client } = createFakeClient();
    const session = { client, connection: {}, close: async () => { throw new Error('session close failed'); } };
    const runtime = await createFakeLiveRuntime({ client, session, stack });
    await assert.rejects(runtime.close(), /session close failed/u);
    assert.equal(stack.calls.close, 1);
  });
});

describe('live runtime voice open options', () => {
  it('passes selfMute: false to hooks.open so TTS playback is audible', async () => {
    let openOptions = null;
    const { client } = createFakeClient();
    const runtime = await createFakeLiveRuntime({
      client,
      hooks: {
        open: async (args) => {
          openOptions = args;
          return { client, connection: {}, close: async () => {} };
        },
      },
    });
    assert.equal(openOptions.selfMute, false);
    await runtime.close();
  });
});
