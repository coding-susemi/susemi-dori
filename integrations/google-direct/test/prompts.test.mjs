import assert from 'node:assert/strict';
import { test } from 'node:test';
import { geminiPreset } from '../direct/runtime.mjs';

const provider = 'dori-google';
const hydrogen = {provider, id:'gemini-4-hydrogen'};
const neon = {provider, id:'gemini-4-neon'};
const options = {selectedTools:['eval','web_search','dori_reply']};

test('Hydrogen and Neon share the Gemini execution core but select different tuning', () => {
  const high = geminiPreset(hydrogen, options);
  const fast = geminiPreset(neon, options);
  assert.equal(high.workstationDialect, 'gemini');
  assert.equal(fast.workstationDialect, high.workstationDialect);
  assert.equal(fast.core, high.core);
  assert.notEqual(fast.tuning, high.tuning);
  assert.match(high.tuning, /Hydrogen/);
  assert.match(fast.tuning, /Neon/);
});

test('the core only suggests active host tools and leaves Discord delivery to Dori', () => {
  for (const selectedTools of [[], ['eval'], ['web_search'], options.selectedTools]) {
    const {core} = geminiPreset(neon, {selectedTools});
    assert.equal(core.includes('parallel('), selectedTools.includes('eval'));
    assert.equal(core.includes('web_search'), selectedTools.includes('web_search'));
    assert.equal(core.includes('dori_reply'), false);
  }
});

test('preset selection leaves other models, providers and explicit prompts to Senpi', () => {
  for (const id of ['gpt-6.3-astra','deepseek-v4.1-flash','claude-opus-5-5','kimi-k3',
    'grok-4.7','glm-5.3','gemini-4-argon','gemini-4-neon-preview']) {
    assert.equal(geminiPreset({provider,id}, options), undefined, id);
  }
  assert.equal(geminiPreset({...neon,provider:'google'}, options), undefined);
  assert.equal(geminiPreset({...neon,promptPreset:'gpt-5'}, options), undefined);
  assert.equal(geminiPreset(hydrogen, {...options,customPrompt:'owner'}), undefined);
  assert.equal(geminiPreset(undefined, options), undefined);
});
