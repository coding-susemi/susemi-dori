// Single credential boundary for the Discord voice tools: the environment token first, then the
// bot credential file. Parse failures are reported by code only: a JSON SyntaxError quotes the
// raw file text (token included), so that message never leaves this module.
import { readFileSync } from 'node:fs';

export const CREDENTIALS_PATH = 'C:/Users/USER/.omo-stable-500/home/.config/agent-messenger/discordbot-credentials.json';
export const CREDENTIAL_BOT_NAME = 'gaebal-susemi';
export const TOKEN_ENV = 'SUSEMI_VOICE_DISCORD_TOKEN';
export const CREDENTIALS_UNREADABLE = 'CREDENTIALS_UNREADABLE';
export const CREDENTIALS_UNREADABLE_MESSAGE = 'Discord bot credentials file is unreadable or invalid JSON';

/**
 * @returns {{ ok: true, token: string, source: 'env' | 'credentials', currentServer: string | null }
 *   | { ok: false, code: string, currentServer?: string | null }}
 */
export function readDiscordCredentials({ env = process.env, credentialsPath = CREDENTIALS_PATH } = {}) {
  const envToken = (env[TOKEN_ENV] ?? '').trim();
  if (envToken) return { ok: true, token: envToken, source: 'env', currentServer: null };
  let credentials;
  try {
    credentials = JSON.parse(readFileSync(credentialsPath, 'utf8'));
  } catch { // no-excuse-ok: catch - the parser message quotes the file, so only the typed code escapes.
    return { ok: false, code: CREDENTIALS_UNREADABLE };
  }
  const token = credentials?.bots?.[CREDENTIAL_BOT_NAME]?.token;
  const currentServer = credentials?.current_server ?? null;
  if (typeof token !== 'string' || token.trim() === '') return { ok: false, code: 'TOKEN_MISSING', currentServer };
  return { ok: true, token: token.trim(), source: 'credentials', currentServer };
}
