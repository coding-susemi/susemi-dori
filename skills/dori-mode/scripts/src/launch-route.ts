import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { LEAD_ROLES, resolveExecutionLead, type Lead } from "./execution-plan.mjs";
import type { LaunchInput } from "./launch.ts";
import { readPlanBundle, sha256, snapshotMembers } from "./plan-bundle.mjs";

export class LaunchError extends Error {
  readonly name = "LaunchError";
}

export type Route = {
  readonly agent: string;
  readonly explicitModel?: string;
  readonly slug?: string;
  readonly relativePlan?: string;
  readonly bundleSha256?: string;
  readonly declaredLead?: Lead;
} & (
  | { readonly kind: "ordinary"; readonly source: "ordinary" | "explicit"; readonly delivery: "argv" | "switch" }
  | { readonly kind: "plan"; readonly source: "planning"; readonly delivery: "ulw-plan" }
  | { readonly kind: "execute"; readonly source: "explicit" | "declared" | "legacy"; readonly delivery: "ulw-execute";
      readonly agent: Lead; readonly slug: string; readonly relativePlan: string; readonly bundleSha256: string }
);

const visibleBrief = (text: string): string => {
  let fence: string | undefined;
  let comment = false;
  return text.split(/\r?\n/).map(line => {
    const marker = comment ? undefined : /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && marker === line.trim()) fence = undefined;
      return "";
    }
    if (marker) {
      fence = marker;
      return "";
    }
    let visible = "";
    for (let start = 0; start < line.length;) {
      const delimiter = comment ? "-->" : "<!--";
      const end = line.indexOf(delimiter, start);
      if (end < 0) return visible + (comment ? "" : line.slice(start));
      if (!comment) visible += line.slice(start, end);
      visible += " ";
      comment = !comment;
      start = end + delimiter.length;
    }
    return visible;
  }).join("\n");
};

const slugPattern = /^[a-z0-9][a-z0-9-]{0,79}$/;
const phase = /-phase\d+$/;
const planSlug = (name: string, dir: string): string => {
  const normalized = name.replaceAll("\\", "/");
  const file = isAbsolute(name) ? relative(dir, name) : normalized.replace(/^\.omo\/plans\//, "");
  const slug = file.replace(/\.md$/, "");
  if (normalized.split("/").includes("..") || !slugPattern.test(slug) || phase.test(slug)
      || (file !== normalized && !file.endsWith(".md"))) throw new LaunchError(`invalid plan root: ${name}`);
  return slug;
};

const sole = (names: readonly string[], dir: string): string => {
  const roots = new Set(names.map(name => planSlug(name, dir)));
  const [slug] = roots;
  if (!slug || roots.size !== 1) throw new LaunchError("expected exactly one plan root");
  return slug;
};

const discover = (text: string, dir: string, explicit?: string): string | undefined => {
  if (explicit !== undefined) return planSlug(explicit, dir);
  const commands = [...text.matchAll(/(?:^|\s)\/(?:skill:)?ulw-execute(?=[ \t]|$)(?:[ \t]+(\S+))?/gm)];
  const named = commands.flatMap(m => m[1] ? [m[1]] : []);
  if (named.length) return sole(named, dir);
  const plans: string[] = [];
  let section = false;
  for (const line of text.split("\n")) {
    const field = /^Plan:\s*(\S+)\s*$/.exec(line)?.[1];
    if (field) plans.push(field);
    const heading = /^##?\s*Execution\s+Plan\b(.*)$/i.exec(line);
    if (/^#+\s/.test(line)) section = Boolean(heading);
    if (heading) section = true;
    if (!section) continue;
    const value = (heading?.[1] ?? line).replace(/^[:\s-]+/, "").trim().replace(/^`|`$/g, "");
    const refs = [...value.matchAll(/(?:^|[\s(`])(\.omo\/plans\/[^\s`)]+\.md)(?=$|[\s`),])/g)];
    if (refs.length) plans.push(...refs.flatMap(m => m[1] ? [m[1]] : []));
    else if (value && (heading || /^[a-z0-9-]+(?:\.md)?$/.test(value))) plans.push(value);
  }
  if (plans.length) return sole(plans, dir);
  if (!commands.length) return undefined;
  checkParents(dir);
  return sole(readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".md") && slugPattern.test(entry.name.slice(0, -3))
      && !phase.test(entry.name.slice(0, -3))).map(entry => entry.name), dir);
};

const checkParents = (dir: string) => {
  for (const path of [dirname(dir), dir]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new LaunchError(`unsafe plan directory: ${path}`);
  }
};

export const resolveRoute = (input: LaunchInput, raw: string, cwd: string): Route => {
  const text = visibleBrief(raw);
  const dir = resolve(cwd, ".omo/plans");
  const slug = discover(text, dir, input.plan);
  const explicitModel = input.model?.trim() || undefined;
  const explicit = input.agent?.trim().toLowerCase();
  const execute = /\bulw-execute\b/i.test(input.title) || /^#\s*Task:.*\bulw-execute\b/im.test(text)
    || /(?:^|\s)\/(?:skill:)?ulw-execute\b/m.test(text);
  const planning = !execute && (/\bulw-plan\b/i.test(input.title)
    || /^#.*(?:\/skill:ulw-plan\b|\(ulw-plan\)|\bPlanning Only\b)/im.test(text.split("\n", 6).join("\n"))
    || /^\s*\/(?:skill:)?ulw-plan\b/im.test(text) || (!slug && explicit === "prometheus"));
  const relativePlan = slug && `.omo/plans/${slug}.md`;
  if (slug) {
    checkParents(dir);
    const file = join(dir, `${slug}.md`);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new LaunchError("plan must be a regular unlinked file");
    if (!relative(resolve(input.brief), file) || (existsSync(file) && !relative(realpathSync(input.brief), realpathSync(file))))
      throw new LaunchError("brief and plan are the same file");
  }
  if (planning) return { kind: "plan", agent: "prometheus", source: "planning", delivery: "ulw-plan", slug, relativePlan, explicitModel };
  if (!slug || !relativePlan) {
    if (execute) throw new LaunchError("execution needs a plan");
    return { kind: "ordinary", agent: input.agent?.trim() || "sisyphus", source: explicit ? "explicit" : "ordinary",
      delivery: explicit && explicit !== "sisyphus" ? "switch" : "argv", explicitModel };
  }
  const override = LEAD_ROLES.find(role => role === explicit);
  if (explicit && !override) throw new LaunchError(`invalid execution agent: ${explicit}`);
  const path = join(dir, `${slug}.md`);
  const bundle = readPlanBundle(path);
  // PiOMO resolves the root declaration, never a TL;DR contributed by a phase.
  const root = bundle.files.length ? readFileSync(path) : bundle.source;
  if (bundle.files.length && sha256(root) !== snapshotMembers(bundle.bytes, path)?.[0]?.sha256)
    throw new LaunchError("plan changed while preparing launch");
  const lead = resolveExecutionLead(root.toString("utf8").replace(/\r\n?/g, "\n"));
  if (!lead.ok) throw new LaunchError(lead.reason);
  return { kind: "execute", agent: override ?? lead.lead, source: override ? "explicit" : lead.defaulted ? "legacy" : "declared",
    delivery: "ulw-execute", slug, relativePlan, bundleSha256: bundle.sha256, declaredLead: lead.defaulted ? undefined : lead.lead, explicitModel };
};
