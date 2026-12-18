// Execution-lead contract for Native plans.
//
// One owner for the plan bytes: the authoring check, the execution router and the
// tests all call these functions, so the same file cannot be classified twice with
// different answers. Pure ESM: Node built-ins only, no SDK import.

export const LEAD_ROLES = Object.freeze(['sisyphus', 'hephaestus', 'atlas']);
export const DEFAULT_LEAD = 'sisyphus';

const TLDR_HEADING = /^## TL;DR\b/;
const HEADING = /^## /;
const LEAD_FIELD = /^Execution lead:(.*)$/;
const RATIONALE_FIELD = /^Execution rationale:(.*)$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

// The contract reads only the TL;DR section at column 0. Indented fields,
// fields in another section, and fields inside a fenced example are not
// declarations; a plan that never states a lead stays the legacy default.
export function tldrBlock(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let startLine = null;
  let fence = null;
  let comment = false;
  const body = [];
  for (const [index, line] of lines.entries()) {
    // A fence in a comment (or a comment in a fence) is literal text.
    const marker = comment ? null : FENCE.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }

    // Leave a space so removing a comment cannot create a column-zero field.
    let visible = '';
    let offset = 0;
    while (offset < line.length) {
      const delimiter = comment ? '-->' : '<!--';
      const at = line.indexOf(delimiter, offset);
      if (at < 0) {
        if (!comment) visible += line.slice(offset);
        break;
      }
      if (!comment) visible += line.slice(offset, at);
      visible += ' ';
      comment = !comment;
      offset = at + delimiter.length;
    }

    if (startLine === null) {
      if (TLDR_HEADING.test(visible)) startLine = index + 1;
    } else if (HEADING.test(visible)) {
      return { lines: body, startLine, endLine: index };
    } else {
      body.push(visible);
    }
  }
  return startLine === null ? null : { lines: body, startLine, endLine: lines.length };
}

export function parseExecutionLead(text) {
  const block = tldrBlock(text);
  if (!block) return { status: 'absent', lead: null, rationale: null, reason: 'tldr-missing' };

  const leads = [];
  const rationales = [];
  for (const line of block.lines) {
    const lead = LEAD_FIELD.exec(line);
    if (lead) leads.push(lead[1].trim());
    const rationale = RATIONALE_FIELD.exec(line);
    if (rationale) rationales.push(rationale[1].trim());
  }

  if (leads.length === 0 && rationales.length === 0) {
    return { status: 'unspecified', lead: null, rationale: null };
  }
  if (leads.length > 1) return { status: 'invalid', lead: null, rationale: null, reason: 'lead-duplicate' };
  if (leads.length === 0) return { status: 'invalid', lead: null, rationale: null, reason: 'lead-missing' };
  const lead = leads[0];
  if (!LEAD_ROLES.includes(lead)) {
    return { status: 'invalid', lead: null, rationale: null, reason: 'lead-invalid' };
  }
  if (rationales.length > 1) {
    return { status: 'invalid', lead: null, rationale: null, reason: 'rationale-duplicate' };
  }
  if (rationales.length === 0) {
    return { status: 'invalid', lead: null, rationale: null, reason: 'rationale-missing' };
  }
  const rationale = rationales[0];
  if (!rationale) return { status: 'invalid', lead: null, rationale: null, reason: 'rationale-empty' };
  return { status: 'declared', lead, rationale };
}

// Unspecified (or absent) keeps the historical Sisyphus default. Invalid bytes
// do not silently resolve to a role; callers must stop before handing the plan
// to execution, exactly like the authoring check.
export function resolveExecutionLead(text) {
  const parsed = parseExecutionLead(text);
  switch (parsed.status) {
    case 'declared':
      return { ok: true, lead: parsed.lead, rationale: parsed.rationale };
    case 'unspecified':
    case 'absent':
      return { ok: true, lead: DEFAULT_LEAD, rationale: null, defaulted: true };
    case 'invalid':
      return { ok: false, lead: null, rationale: null, reason: parsed.reason };
    default:
      throw new TypeError(`Unknown execution lead status: ${parsed.status}`);
  }
}

// New plans must justify an explicit choice; legacy execution may still default.
export function validateExecutionLead(text) {
  const result = resolveExecutionLead(text);
  if (!result.ok) return result;
  if (result.defaulted) return { ok: false, reason: 'lead-missing' };
  const { rationale } = result;
  if (/^<.*>$/.test(rationale) || LEAD_ROLES.includes(rationale) || rationale === LEAD_ROLES.join('|')) {
    return { ok: false, reason: 'rationale-placeholder' };
  }
  return result;
}

const unique = (values) => [...new Set(values.filter((value) => typeof value === 'string' && value))];

// Selection order from the installed ulw-execute Phase 1: an explicit name,
// then the single active Boulder, then the single paused Boulder, then the
// single available plan. Two or more candidates are a UI choice, never a guess.
export function selectExecutionPlan({
  explicitName = null,
  activePlans = [],
  pausedPlans = [],
  availablePlans = [],
} = {}) {
  const available = unique(availablePlans);
  if (explicitName) {
    const exact = available.filter((name) => name === explicitName);
    if (exact.length === 1) return { kind: 'explicit', slug: exact[0] };
    // Native accepts a partial stem when exactly one plan matches it; an
    // ambiguous prefix is not a guess, it is a stop.
    const prefixed = available.filter((name) => name.startsWith(explicitName));
    if (prefixed.length === 1) return { kind: 'explicit', slug: prefixed[0] };
    return { kind: 'blocked', reason: prefixed.length > 1 ? 'explicit-ambiguous' : 'explicit-not-found' };
  }

  const active = unique(activePlans);
  if (active.length === 1) return { kind: 'active', slug: active[0] };
  if (active.length > 1) {
    const candidates = active.filter((name) => available.includes(name));
    if (candidates.length === 1) return { kind: 'active', slug: candidates[0] };
    if (candidates.length > 1) return { kind: 'choose', candidates };
  }

  const paused = unique(pausedPlans);
  if (paused.length === 1) return { kind: 'paused', slug: paused[0] };
  if (paused.length > 1) {
    const candidates = paused.filter((name) => available.includes(name));
    if (candidates.length === 1) return { kind: 'paused', slug: candidates[0] };
    if (candidates.length > 1) return { kind: 'choose', candidates };
  }

  if (available.length === 1) return { kind: 'single', slug: available[0] };
  if (available.length > 1) return { kind: 'choose', candidates: available };
  return { kind: 'new' };
}
