export const LEAD_ROLES: readonly ["sisyphus", "hephaestus", "atlas"];
export const DEFAULT_LEAD: "sisyphus";
export type Lead = typeof LEAD_ROLES[number];
type Invalid = {
  readonly lead: null;
  readonly rationale: null;
  readonly reason: "lead-duplicate" | "lead-missing" | "lead-invalid" | "rationale-duplicate" | "rationale-missing" | "rationale-empty";
};
type Declared = { readonly lead: Lead; readonly rationale: string };
export function tldrBlock(text: unknown): { lines: string[]; startLine: number; endLine: number } | null;
export function parseExecutionLead(text: unknown):
  | ({ status: "declared" } & Declared)
  | ({ status: "invalid" } & Invalid)
  | { status: "unspecified"; lead: null; rationale: null }
  | { status: "absent"; lead: null; rationale: null; reason: "tldr-missing" };
type Resolved = ({ ok: true; defaulted?: never } & Declared) | ({ ok: false } & Invalid);
export function resolveExecutionLead(text: unknown): Resolved | { ok: true; lead: "sisyphus"; rationale: null; defaulted: true };
export function validateExecutionLead(text: unknown): Resolved | { ok: false; reason: "lead-missing" | "rationale-placeholder" };
export function selectExecutionPlan(options?: {
  readonly explicitName?: string | null;
  readonly activePlans?: readonly string[];
  readonly pausedPlans?: readonly string[];
  readonly availablePlans?: readonly string[];
}): { kind: "explicit" | "active" | "paused" | "single"; slug: string }
  | { kind: "blocked"; reason: "explicit-ambiguous" | "explicit-not-found" }
  | { kind: "choose"; candidates: string[] } | { kind: "new" };
