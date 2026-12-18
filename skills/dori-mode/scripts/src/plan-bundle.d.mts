export const PLAN_MAX_BYTES: 45000;
export const MAP_BEGIN: "<!-- plan-phases:begin -->";
export const MAP_END: "<!-- plan-phases:end -->";
export const PHASE_END: "<!-- /plan-bundle -->\n\n";
export function sha256(bytes: import("node:crypto").BinaryLike): string;
export function phaseName(stem: string, i: number): string;
export function manifestPath(root: string): string;
export function phaseMarker(stem: string, i: number, n: number): string;
export function hasPhaseMap(root: string, text: string): boolean;
export class PlanBundleError extends Error {
  constructor(code: string, file: string);
  readonly code: string;
  readonly file: string;
}
type Member = { readonly path: string; readonly sha256: string };
export function readPlanBundle(file: string, options?: { readonly allowChanged?: boolean }): {
  readonly bytes: Buffer;
  readonly source: Buffer;
  readonly sha256: string;
  readonly files: readonly (Member & { readonly name: string; readonly bytes: number; readonly content: Buffer })[];
};
export function snapshotMembers(bytes: Buffer, root: string): Member[] | null;
