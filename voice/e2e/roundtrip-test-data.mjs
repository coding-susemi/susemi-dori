// Test-only ids and the Discord message factory shared by the roundtrip suites. No Discord or
// production module is imported here, so the pure gate tests do not depend on the gateway harness.
import { DEFAULT_CONFIRM_CHANNEL_ID } from './confirm-gate.mjs';

export const OWNER_ID = '682201334220324894';
export const BOT_ID = '424242424242424242';
export const GUILD_ID = '1471365369813008481';
export const CONFIRM_CHANNEL_ID = DEFAULT_CONFIRM_CHANNEL_ID;
export const OTHER_CHANNEL_ID = '1471365369813008999';

let nextMessageId = 1_000_000_000_000_001n;

export function createMessage({
  content,
  channelId = CONFIRM_CHANNEL_ID,
  guildId = GUILD_ID,
  mentions = [],
  authorId = OWNER_ID,
  bot = false,
} = {}) {
  return {
    id: String(nextMessageId++),
    content,
    channel_id: channelId,
    guild_id: guildId,
    author: { id: authorId, bot },
    mentions,
    attachments: [],
    message_reference: null,
  };
}
