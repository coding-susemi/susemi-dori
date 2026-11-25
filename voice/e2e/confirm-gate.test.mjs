// Pure unit tests for the owner confirmation gate (label: contract). No Discord, watch, or
// pipeline module is imported.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  confirmPromptText,
  hasBotMention,
  isEligibleConfirmation,
  judgeConfirmation,
  parseConfirmation,
} from './confirm-gate.mjs';
import { E2E_CODES } from './errors.mjs';
import { BOT_ID, CONFIRM_CHANNEL_ID, OTHER_CHANNEL_ID, OWNER_ID } from './roundtrip-test-data.mjs';

describe('owner confirmation gate', () => {
  const parseCases = [
    { input: '취소', expected: { kind: 'cancel', correctedText: null } },
    { input: '확인', expected: { kind: 'confirm', correctedText: null } },
    { input: '  수정:  정정된 요청입니다  ', expected: { kind: 'correct', correctedText: '정정된 요청입니다' } },
    { input: '수정:', expected: { kind: 'reject', code: E2E_CODES.CORRECTION_EMPTY, correctedText: null } },
    { input: '아니 그거 말고', expected: { kind: 'unknown', correctedText: null } },
  ];
  for (const { input, expected } of parseCases) {
    it(`parses ${JSON.stringify(input)} as ${expected.kind}`, () => {
      assert.deepEqual(parseConfirmation(input), expected);
    });
  }

  it('rejects a confirmation that mentions the bot in its content', () => {
    const judgment = judgeConfirmation({ content: `<@${BOT_ID}> 확인`, mentions: [] }, BOT_ID);
    assert.equal(judgment.kind, 'reject');
    assert.equal(judgment.code, E2E_CODES.MENTION_DISALLOWED);
  });

  it('rejects a confirmation whose mentions collection names the bot', () => {
    const judgment = judgeConfirmation({ content: '확인', mentions: [{ id: BOT_ID }] }, BOT_ID);
    assert.equal(judgment.code, E2E_CODES.MENTION_DISALLOWED);
  });

  it('fails closed on a user mention when the bot id is unknown', () => {
    assert.equal(hasBotMention({ content: '<@123> 확인', mentions: [] }, null), true);
  });

  it('builds a confirmation prompt that contains no bot mention', () => {
    assert.equal(hasBotMention({ content: confirmPromptText('전사문'), mentions: [] }, BOT_ID), false);
  });

  const base = { authorId: OWNER_ID, isBot: false, channelId: CONFIRM_CHANNEL_ID, createdTimestamp: 2000 };
  const expected = { ownerId: OWNER_ID, confirmChannelId: CONFIRM_CHANNEL_ID, promptAtMs: 1500 };
  it('accepts an owner reply created after the prompt', () => {
    assert.equal(isEligibleConfirmation(base, expected), true);
  });
  it('rejects a stale reply created before the prompt', () => {
    assert.equal(isEligibleConfirmation({ ...base, createdTimestamp: 1499 }, expected), false);
  });
  it('rejects a bot-authored reply', () => {
    assert.equal(isEligibleConfirmation({ ...base, isBot: true }, expected), false);
  });
  it('rejects a reply routed to another channel', () => {
    assert.equal(isEligibleConfirmation({ ...base, channelId: OTHER_CHANNEL_ID }, expected), false);
  });
  it('rejects a reply from another author', () => {
    assert.equal(isEligibleConfirmation({ ...base, authorId: '1' }, expected), false);
  });
});
