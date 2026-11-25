// Regression and integration tests for the roundtrip harness (label: contract-fake). The real
// discord-watch.mjs runs against a mock gateway client/listener and the pipeline runs with
// recording fakes; no Discord, GPU, WSL, or PiOMO body is contacted.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { describe, it } from 'node:test';

import { HOME_CHANNEL_ID, evaluateConfirmChannel } from './confirm-gate.mjs';
import { E2E_CODES } from './errors.mjs';
import {
  BOT_ID,
  CONFIRM_CHANNEL_ID,
  GUILD_ID,
  OTHER_CHANNEL_ID,
  OWNER_ID,
  countInbound,
  createFakeLiveRuntime,
  createMessage,
  runPipeline,
  startWatch,
} from './roundtrip-fixtures.mjs';
import { buildTimings, createTimeline } from './telemetry.mjs';

describe('confirmation-channel isolation', () => {
  it('refuses the home channel itself', () => {
    const verdict = evaluateConfirmChannel({ channelId: HOME_CHANNEL_ID, guildId: GUILD_ID });
    assert.equal(verdict.isolated, false);
    assert.equal(verdict.code, E2E_CODES.CONFIRM_CHANNEL_NOT_ISOLATED);
    assert.equal(verdict.reason, 'home_channel');
  });

  it('refuses a thread whose parent is the home channel', () => {
    const verdict = evaluateConfirmChannel({ channelId: OTHER_CHANNEL_ID, parentId: HOME_CHANNEL_ID, guildId: GUILD_ID });
    assert.equal(verdict.code, E2E_CODES.CONFIRM_CHANNEL_NOT_ISOLATED);
    assert.equal(verdict.reason, 'thread_under_home_channel');
  });

  it('refuses a DM channel', () => {
    const verdict = evaluateConfirmChannel({ channelId: OTHER_CHANNEL_ID, guildId: GUILD_ID, isDMBased: true });
    assert.equal(verdict.code, E2E_CODES.CONFIRM_CHANNEL_NOT_ISOLATED);
    assert.equal(verdict.reason, 'direct_message_or_non_guild');
  });

  it('refuses a non-guild channel', () => {
    const verdict = evaluateConfirmChannel({ channelId: OTHER_CHANNEL_ID, guildId: null });
    assert.equal(verdict.code, E2E_CODES.CONFIRM_CHANNEL_NOT_ISOLATED);
    assert.equal(verdict.reason, 'direct_message_or_non_guild');
  });

  it('accepts the isolated confirm channel', () => {
    const verdict = evaluateConfirmChannel({ channelId: CONFIRM_CHANNEL_ID, parentId: null, guildId: GUILD_ID, isDMBased: false });
    assert.equal(verdict.isolated, true);
    assert.equal(verdict.code, null);
  });
});

describe('discord-watch isolation (real runDoriOwnerWatch)', () => {
  it('emits no INBOUND_MSG for non-mention 취소/수정/확인 in the confirm channel', async (t) => {
    const watch = await startWatch();
    t.after(() => rmSync(watch.dir, { recursive: true, force: true }));
    await watch.send(createMessage({ content: '취소' }));
    await watch.send(createMessage({ content: '수정: 정정된 요청입니다' }));
    await watch.send(createMessage({ content: '확인' }));
    assert.equal(countInbound(watch.logs, CONFIRM_CHANNEL_ID), 0);
    assert.equal(countInbound(watch.logs), 0);
  });

  it('routes a bot mention in the same channel, which is why the gate rejects mentions', async (t) => {
    const watch = await startWatch();
    t.after(() => rmSync(watch.dir, { recursive: true, force: true }));
    await watch.send(createMessage({ content: `<@${BOT_ID}> 확인`, mentions: [{ id: BOT_ID }] }));
    assert.equal(countInbound(watch.logs, CONFIRM_CHANNEL_ID), 1);
  });
});

describe('roundtrip gate to body', () => {
  it('취소 never opens a body turn', async () => {
    const { result, calls } = await runPipeline({ confirmation: '취소' });
    assert.equal(result.status, 'OWNER_CANCELLED');
    assert.equal(result.bodySessionNewRequests, 0);
    assert.deepEqual(calls.body, []);
  });

  it('수정 forwards only the corrected sentence', async () => {
    const { result, calls } = await runPipeline({ confirmation: '수정: 정정된 요청입니다' });
    assert.equal(result.status, 'OK');
    assert.equal(result.bodySessionNewRequests, 1);
    assert.deepEqual(calls.body, ['정정된 요청입니다']);
    assert.equal(result.forwardedText, '정정된 요청입니다');
  });

  it('확인 forwards the original transcript', async () => {
    const { result, calls } = await runPipeline({ confirmation: '확인' });
    assert.equal(result.status, 'OK');
    assert.deepEqual(calls.body, ['테스트 전사입니다']);
    assert.equal(result.forwardedText, '테스트 전사입니다');
  });

  it('does not let the transcript self-confirm or self-cancel', async () => {
    const { result, calls } = await runPipeline({ transcript: '취소', confirmation: '확인' });
    assert.equal(result.status, 'OK');
    assert.deepEqual(calls.body, ['취소']);
  });

  it('rejects a mention confirmation before the body sees it', async () => {
    const { result, calls } = await runPipeline({ confirmation: `<@${BOT_ID}> 확인` });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.code, E2E_CODES.MENTION_DISALLOWED);
    assert.deepEqual(calls.body, []);
    assert.equal(calls.notices[0].code, E2E_CODES.MENTION_DISALLOWED);
  });

  it('rejects an empty correction', async () => {
    const { result, calls } = await runPipeline({ confirmation: '수정:' });
    assert.equal(result.code, E2E_CODES.CORRECTION_EMPTY);
    assert.deepEqual(calls.body, []);
  });

  it('rejects an unrecognized confirmation', async () => {
    const { result, calls } = await runPipeline({ confirmation: '아니 그거 말고' });
    assert.equal(result.code, E2E_CODES.CONFIRM_UNRECOGNIZED);
    assert.deepEqual(calls.body, []);
  });

  for (const code of ['BODY_ENDPOINT_CLOSED', 'BODY_ENDPOINT_TIMEOUT']) {
    it(`plays a failure notice when the body fails with ${code}`, async () => {
      const { result, calls } = await runPipeline({
        body: async () => {
          throw Object.assign(new Error(`${code}: injected`), { code });
        },
      });
      assert.equal(result.status, 'FAILED');
      assert.equal(result.code, code);
      assert.equal(calls.body.length, 1);
      assert.equal(calls.notices.length, 1);
      assert.equal(calls.notices[0].code, code);
      assert.equal(result.notice.played, true);
    });
  }

  it('does not report success when TTS fails', async () => {
    const { result, calls } = await runPipeline({
      synthesizeReply: async () => {
        throw Object.assign(new Error('REFERENCE_AUDIO_MISSING'), { code: 'PENDING_OWNER_VOICE_SAMPLE' });
      },
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.code, 'PENDING_OWNER_VOICE_SAMPLE');
    assert.equal(calls.body.length, 1);
    assert.equal(calls.notices.length, 1);
  });

  it('does not report success when playback fails', async () => {
    const { result, calls } = await runPipeline({
      playReply: async () => {
        throw Object.assign(new Error('player error'), { code: 'PLAYBACK_ERROR' });
      },
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.code, 'PLAYBACK_ERROR');
    assert.equal(calls.notices.length, 1);
  });

  it('blocks the roundtrip and carries the game-active notice', async () => {
    const { result, calls } = await runPipeline({
      ensureGpu: {
        allowed: false,
        code: 'GPU_BUSY_GAME_ACTIVE',
        reason: 'gpu_reload_blocked: game_active',
        notice: '게임 실행 중 GPU 절전',
        matched: ['crimsondesert.exe'],
      },
    });
    assert.equal(result.status, 'GPU_BLOCKED');
    assert.equal(result.code, 'GPU_BUSY_GAME_ACTIVE');
    assert.equal(result.notice.notice, '게임 실행 중 GPU 절전');
    assert.deepEqual(calls.body, []);
    assert.equal(result.transcript, null);
  });

  it('leaves owner comprehension pending instead of claiming it (qa-auto benchmark)', async () => {
    const { result } = await runPipeline();
    assert.equal(result.status, 'OK');
    assert.deepEqual(result.comprehension, {
      ownerHeardSummary: null,
      heardSummaryMatchesBodyFinalAnswer: null,
      status: 'PENDING_OWNER_LIVE_SPEECH',
    });
  });

  it('fails closed on a mention when the runtime forgot the bot id', async () => {
    const { result, calls } = await runPipeline({ confirmation: `수정: other <@${BOT_ID}>`, botId: null });
    assert.equal(result.code, E2E_CODES.MENTION_DISALLOWED);
    assert.deepEqual(calls.body, []);
  });

  it('does not pass an interactive roundtrip on playback alone', async () => {
    const { result } = await runPipeline({ options: { confirmMode: 'interactive' } });
    assert.equal(result.status, E2E_CODES.PENDING_OWNER_LIVE_SPEECH);
    assert.equal(result.code, E2E_CODES.PENDING_OWNER_LIVE_SPEECH);
    assert.equal(result.comprehension.ownerHeardSummary, null);
    assert.equal(result.comprehension.heardSummaryMatchesBodyFinalAnswer, null);
  });

  it('passes an interactive roundtrip only with verified owner comprehension', async () => {
    const { result } = await runPipeline({
      options: { confirmMode: 'interactive' },
      verifyComprehension: async () => ({ ownerHeardSummary: '본체 답변의 핵심', heardSummaryMatchesBodyFinalAnswer: true }),
    });
    assert.equal(result.status, 'OK');
    assert.deepEqual(result.comprehension, {
      ownerHeardSummary: '본체 답변의 핵심',
      heardSummaryMatchesBodyFinalAnswer: true,
      status: 'VERIFIED',
    });
  });

  it('fails with AUDIO_UNINTELLIGIBLE when the owner heard a different answer', async () => {
    const { result, calls } = await runPipeline({
      options: { confirmMode: 'interactive' },
      verifyComprehension: async () => ({ ownerHeardSummary: '다른 답변', heardSummaryMatchesBodyFinalAnswer: false }),
    });
    assert.equal(result.status, 'FAILED');
    assert.equal(result.code, E2E_CODES.AUDIO_UNINTELLIGIBLE);
    assert.equal(result.comprehension.status, 'AUDIO_UNINTELLIGIBLE');
    assert.equal(calls.notices.length, 1);
  });
});

describe('live runtime wiring', () => {
  it('puts the Discord bot id into deps and refuses a mention correction', async () => {
    const runtime = await createFakeLiveRuntime();
    assert.equal(runtime.deps.botId, BOT_ID);
    const { result, calls } = await runPipeline({
      confirmation: `수정: other <@${BOT_ID}>`,
      botId: runtime.deps.botId,
    });
    assert.equal(result.code, E2E_CODES.MENTION_DISALLOWED);
    assert.deepEqual(calls.body, []);
    await runtime.close();
  });
});

describe('timing telemetry', () => {
  it('excludes only the owner-confirm wait from the processing budget', async () => {
    let clock = 1000;
    const timeline = createTimeline({ now: () => clock });
    await timeline.measure('receive', async () => { clock += 100; });
    await timeline.measure('owner-confirm', async () => { clock += 5000; });
    await timeline.measure('body', async () => { clock += 200; });
    const timings = buildTimings(timeline);
    assert.equal(timings.totalMs, 5300);
    assert.equal(timings.ownerConfirmWaitMs, 5000);
    assert.equal(timings.totalElapsedExcludingOwnerConfirmMs, 300);
    assert.deepEqual(timings.stages.map((stage) => stage.name), ['receive', 'owner-confirm', 'body']);
  });
});
