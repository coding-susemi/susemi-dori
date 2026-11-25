// Confirmation-channel isolation and the owner confirmation gate.
//
// discord-watch.mjs routes a server message to the general request path when it is in the home
// channel, in a thread under it, a DM, or anywhere it mentions the bot (its `else if (!mentioned)
// return;` branch). The roundtrip therefore accepts owner replies only from a non-home guild
// channel and only when they do not mention the bot, so the watcher never sees them.
import { E2E_CODES, RoundtripError } from './errors.mjs';

export const HOME_CHANNEL_ID = '1498069129964552404';
export const DEFAULT_CONFIRM_CHANNEL_ID = '1471365370723176550';

const MENTION_PATTERN = /<@!?(\d+)>/gu;
const CORRECTION_PATTERN = /^수정\s*[:：]\s*([\s\S]*)$/u;

/** Normalize a discord.js channel and a raw gateway payload onto one shape. */
export function channelMetadataOf(channel) {
  if (channel === null || channel === undefined) {
    return { channelId: '', parentId: null, guildId: null, isDMBased: false };
  }
  const isDMBased = typeof channel.isDMBased === 'function' ? channel.isDMBased() : Boolean(channel.isDMBased);
  return {
    channelId: String(channel.id ?? ''),
    parentId: channel.parentId ?? channel.parent_id ?? null,
    guildId: channel.guildId ?? channel.guild_id ?? null,
    isDMBased: Boolean(isDMBased),
  };
}

/** A confirmation channel is isolated only when it cannot reach the watcher's request path. */
export function evaluateConfirmChannel({ channelId, parentId = null, guildId = null, isDMBased = false }) {
  if (typeof channelId !== 'string' || channelId === '') {
    return { isolated: false, code: E2E_CODES.CONFIRM_CHANNEL_METADATA_UNAVAILABLE, reason: 'channel_unresolved' };
  }
  if (channelId === HOME_CHANNEL_ID) {
    return { isolated: false, code: E2E_CODES.CONFIRM_CHANNEL_NOT_ISOLATED, reason: 'home_channel' };
  }
  if (parentId !== null && String(parentId) === HOME_CHANNEL_ID) {
    return { isolated: false, code: E2E_CODES.CONFIRM_CHANNEL_NOT_ISOLATED, reason: 'thread_under_home_channel' };
  }
  if (isDMBased || !guildId) {
    return { isolated: false, code: E2E_CODES.CONFIRM_CHANNEL_NOT_ISOLATED, reason: 'direct_message_or_non_guild' };
  }
  return { isolated: true, code: null, reason: null };
}

/** A bot mention is disqualifying because it also makes the message an inbound Dori request.
 *  Without a known bot id any user mention is refused: the gate never fails open. */
export function hasBotMention({ content = '', mentions = [] }, botId) {
  const mentioned = new Set();
  for (const match of String(content).matchAll(MENTION_PATTERN)) mentioned.add(match[1]);
  for (const user of mentions ?? []) {
    if (user !== null && user !== undefined) mentioned.add(String(user.id));
  }
  if (mentioned.size === 0) return false;
  if (botId === null || botId === undefined || String(botId) === '') return true;
  return mentioned.has(String(botId));
}

/** `취소` cancels, `수정: <문장>` carries the only text the body may receive, `확인` confirms. */
export function parseConfirmation(text) {
  const value = String(text ?? '').trim();
  if (value === '확인') return { kind: 'confirm', correctedText: null };
  if (value === '취소') return { kind: 'cancel', correctedText: null };
  const correction = CORRECTION_PATTERN.exec(value);
  if (correction !== null) {
    const correctedText = correction[1].trim();
    if (correctedText === '') return { kind: 'reject', code: E2E_CODES.CORRECTION_EMPTY, correctedText: null };
    return { kind: 'correct', correctedText };
  }
  return { kind: 'unknown', correctedText: null };
}

/** Judge one owner message. The mention check runs before parsing so `<@bot> 확인` is refused. */
export function judgeConfirmation(reply, botId) {
  const content = reply?.content ?? '';
  if (hasBotMention({ content, mentions: reply?.mentions ?? [] }, botId)) {
    return { kind: 'reject', code: E2E_CODES.MENTION_DISALLOWED, correctedText: null };
  }
  return parseConfirmation(content);
}

/** Stale messages never confirm a prompt that had not been posted when they were written. */
export function isEligibleConfirmation(
  { authorId, isBot, channelId, createdTimestamp },
  { ownerId, confirmChannelId, promptAtMs },
) {
  return isBot !== true
    && String(authorId) === String(ownerId)
    && String(channelId) === String(confirmChannelId)
    && Number.isFinite(createdTimestamp)
    && createdTimestamp >= promptAtMs;
}

/** The unmanned QA path injects the same confirmation events a live owner would type. */
export function createScriptedConfirmation(replies = ['확인']) {
  const queue = [...replies];
  return {
    mode: 'qa-auto-confirm',
    async next() {
      if (queue.length === 0) {
        throw new RoundtripError(E2E_CODES.CONFIRM_TIMEOUT, 'the scripted confirmation queue is empty');
      }
      return {
        id: `qa-confirm-${queue.length}`,
        content: queue.shift(),
        mentions: [],
        authorId: 'qa-auto-confirm',
        channelId: 'qa-auto-confirm',
        createdTimestamp: Number.MAX_SAFE_INTEGER,
        isBot: false,
      };
    },
  };
}

/** The prompt must never contain a bot mention of its own (allowedMentions still parses none). */
export function confirmPromptText(transcript) {
  return ['[음성 전사 확인]', String(transcript ?? '').trim(), '', '확인 / 수정: <정정문> / 취소'].join('\n');
}
