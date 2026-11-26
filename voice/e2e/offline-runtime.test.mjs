// Offline-runtime regressions: a GPU block is announced without Fish-Speech, while an ordinary
// failure notice still goes through TTS. The model stack is a recording fake; no model or GPU runs.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { describe, it } from 'node:test';

import { noticePaths } from './runtime.mjs';
import { createFakeOfflineRuntime, createFakeStack } from './roundtrip-fixtures.mjs';

describe('offline gpu-blocked notices never touch Fish-Speech', () => {
  it('announces a GPU block with a CPU test tone', async (t) => {
    const stack = createFakeStack();
    const runtime = await createFakeOfflineRuntime({ stack });
    t.after(() => rmSync(noticePaths('fake-offline', 'tone.wav'), { force: true }));
    const notice = await runtime.deps.notify({ kind: 'gpu-blocked', code: 'GPU_BUSY_GAME_ACTIVE', message: '게임 실행 중 GPU 절전' });
    assert.equal(notice.mode, 'offline-test-tone');
    assert.equal(notice.reason, 'gpu-blocked-no-tts');
    assert.equal(stack.calls.touchTts, 0);
    assert.equal(stack.calls.synthesize, 0);
    await runtime.close();
  });

  it('still synthesizes an ordinary failure notice', async () => {
    const stack = createFakeStack();
    const runtime = await createFakeOfflineRuntime({ stack });
    const notice = await runtime.deps.notify({ kind: 'failure', code: 'BODY_ENDPOINT_TIMEOUT', message: 'body timeout' });
    assert.equal(stack.calls.touchTts, 1);
    assert.equal(stack.calls.synthesize, 1);
    assert.equal(notice.mode, 'offline-tts');
    assert.equal(notice.fallbackCode, undefined);
    await runtime.close();
  });

  it('checks the guard before a pre-ensureGpu failure notice loads a GPU engine', async (t) => {
    const stack = createFakeStack({ guardLoaded: false });
    stack.guard.ensureCanLoad = async () => ({
      allowed: false, code: 'GPU_BUSY_GAME_ACTIVE', reason: 'gpu_reload_blocked: game_active',
      notice: '게임 실행 중 GPU 절전',
    });
    const runtime = await createFakeOfflineRuntime({ stack });
    t.after(() => rmSync(noticePaths('fake-offline', 'tone.wav'), { force: true }));
    const notice = await runtime.deps.notify({ kind: 'failure', code: 'BLOCKED_BY_DAVE_DECRYPT', message: 'dave decrypt not proven' });
    assert.equal(notice.mode, 'offline-test-tone');
    assert.equal(notice.reason, 'gpu-blocked-no-tts');
    assert.equal(notice.blockedCode, 'GPU_BUSY_GAME_ACTIVE');
    assert.equal(stack.calls.touchTts, 0);
    assert.equal(stack.calls.synthesize, 0);
    await runtime.close();
  });

  it('keeps CPU-engine notices off the GPU gate and off synthesizeFish', async () => {
    const stack = createFakeStack({ engine: 'supertonic3' });
    let gated = 0;
    stack.guard.ensureCanLoad = async () => {
      gated += 1;
      return { allowed: false, code: 'GPU_BUSY_GAME_ACTIVE' };
    };
    const runtime = await createFakeOfflineRuntime({ stack });
    assert.deepEqual(runtime.ttsEngine, { engine: 'supertonic3', usesGpu: false, voiceStyle: 'F1' });
    const notice = await runtime.deps.notify({ kind: 'failure', code: 'BODY_ENDPOINT_TIMEOUT', message: 'body timeout' });
    assert.equal(notice.mode, 'offline-tts');
    assert.equal(notice.fallbackCode, undefined);
    assert.equal(stack.calls.synthesize, 1);
    assert.equal(gated, 0);
    await runtime.close();
  });

  it('synthesizes the reply through tts.synthesize for the resolved engine', async () => {
    const stack = createFakeStack({ engine: 'supertonic3', voiceStyle: 'F2' });
    const runtime = await createFakeOfflineRuntime({ stack });
    const reply = await runtime.deps.synthesizeReply({ text: '답변입니다', wavPath: 'C:/fixtures/reply.wav' });
    assert.equal(stack.calls.synthesize, 1);
    assert.equal(stack.calls.touchTts, 1);
    assert.equal(reply.engine, 'supertonic3');
    await runtime.close();
  });
});
