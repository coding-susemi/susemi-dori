import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const tuningByModel = new Map([
  ['gemini-4-hydrogen', 'Hydrogen: Once the key questions are settled, stop deliberating. Take the next concrete action or give the evidence-backed answer now.'],
  ['gemini-4-neon', 'Neon: Read the target files and relevant tests before editing. Inspect the diff and run the affected checks before claiming success. State what remains unverified.'],
  ['gemini-helium', 'Helium: Once the key questions are settled, make targeted edits without re-reading unchanged files. Run the affected checks before claiming success and state what remains unverified.']
]);

export function geminiPreset(model, {selectedTools, customPrompt}) {
  if (model?.provider !== 'dori-google' || customPrompt !== undefined ||
      (model.promptPreset && model.promptPreset !== 'auto')) return;
  const tuning = tuningByModel.get(model.id);
  if (!tuning) return;
  const core = [
    'Use only exact tool names exposed in the current catalog. Never guess a name or assume a tool ran.',
    selectedTools.includes('eval') && 'Batch independent calls in one eval cell with parallel(thunks). Sequence only dependent calls.',
    selectedTools.includes('web_search')
      ? 'For time-sensitive or latest claims, use web_search first, anchored to the current date. Check dates and cite sources.'
      : 'For time-sensitive or latest claims, check dated sources with available tools or state that freshness is unverified.',
    'On failure, inspect the error and change strategy. Never repeat an identical failed call or try unrelated fixes at once.',
    'After planning a tool call, execute it or explain the blocker. Never end a turn with only thinking or empty text.'
  ].filter(Boolean).join('\n');
  return {core, tuning, workstationDialect:'gemini'};
}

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
      typeof Conversation?.prototype?.hasPendingCall !== 'function' ||
      typeof Conversation?.prototype?.cancelForContinuation !== 'function' ||
      typeof Inbox?.prototype?.reply !== 'function' || typeof Inbox?.prototype?.receiveConverted !== 'function')
    throw new Error('Dori ACP: incompatible session or inbox module');
  return { Conversation, Inbox, revision:session.revision, inboxRevision:inbox.revision };
}
