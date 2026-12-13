import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Keep versioned imports in native ESM. The extension's JS loader can
// resolve two query variants of a module to the same cached file.
async function loadRevision(path) {
  const url = new URL(path, import.meta.url);
  const revision = createHash('sha256').update(readFileSync(url)).digest('hex');
  url.searchParams.set('revision', revision);
  return { module: await import(url.href), revision };
}

export async function loadRuntime() {
  const [session, inbox] = await Promise.all([loadRevision('./session.mjs'), loadRevision('./inbox.mjs')]);
  const { Conversation } = session.module;
  const { Inbox } = inbox.module;
  if (typeof Conversation?.prototype?.select !== 'function' ||
      typeof Inbox?.prototype?.reply !== 'function' || typeof Inbox?.prototype?.receiveConverted !== 'function')
    throw new Error('Dori ACP: incompatible session or inbox module');
  return { Conversation, Inbox, revision:session.revision, inboxRevision:inbox.revision };
}
