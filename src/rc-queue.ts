import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

export class RcError extends Error {}
type Digest = string & { readonly __digest: unique symbol };
const hash = (v: unknown): v is Digest => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim();
const hashes = (v: unknown): v is Record<string, Digest> =>
  record(v) && Object.keys(v).length > 0 && Object.values(v).every(hash);
const rcPrefix = /^(?:rc|release[-_ ]candidate)(?:$|[-:./_#\s])|^[\da-f]{64}$/i;

/** Recognize the record before a CLI or a lesson parser projects its fields away. */
export function isReleaseCandidate(value: unknown): boolean {
  if (typeof value === "string") {
    const s = value.trim();
    return rcPrefix.test(s) || /["'](?:rcDigest|clusterSignature|proposedDiff)["']\s*:/i.test(s) ||
      /["']kind["']\s*:\s*["']release-candidate["']/i.test(s) || /(?:^|[\\/])rc-queue(?:[\\/.]|$)/i.test(s);
  }
  if (!record(value)) return false;
  return value.kind === "release-candidate" || "rcDigest" in value || "clusterSignature" in value ||
    "proposedDiff" in value || ["id", "lane", "rule", "evidence", "rc", "source"].some(k =>
      typeof value[k] === "string" && isReleaseCandidate(value[k])) || record(value.rc);
}

// Rebuild the public Tier-1 projection in its canonical field order before
// binding a decision. No executable backlog fields are part of this format.
function candidate(value: unknown) {
  if (!record(value)) throw new RcError("INVALID_CANDIDATE");
  const { rcDigest, clusterSignature, proposedDiff, scope, baselineHashes, evidenceRefs, expectedEffect, rollbackRecipe } = value;
  if (!hash(rcDigest) || !hash(clusterSignature) || !text(proposedDiff) ||
      !text(expectedEffect) || !text(rollbackRecipe) || !hashes(baselineHashes) ||
      !Array.isArray(scope) || !scope.length || !scope.every(text) || !scope.every(k => Object.hasOwn(baselineHashes, k)) ||
      !Array.isArray(evidenceRefs) || !evidenceRefs.length || !evidenceRefs.every(hash)) {
    throw new RcError("INVALID_CANDIDATE");
  }
  const body = { clusterSignature, proposedDiff, scope, baselineHashes, evidenceRefs, expectedEffect, rollbackRecipe };
  if (createHash("sha256").update(JSON.stringify(body)).digest("hex") !== rcDigest) {
    throw new RcError("RC_DIGEST_MISMATCH");
  }
  return { rcDigest, ...body };
}

const decisions = { approve: "approved", reject: "rejected", defer: "deferred" } as const;
type Action = keyof typeof decisions;
type Entry = Readonly<ReturnType<typeof candidate> & {
  kind: "release-candidate";
  decision: "pending" | (typeof decisions)[Action];
  reason?: string;
}>;

function parseEntry(key: string, value: unknown): Entry {
  if (!record(value) || value.kind !== "release-candidate" || value.rcDigest !== key) throw new RcError("RC_KEY_MISMATCH");
  const { decision, reason } = value;
  if ((decision !== "pending" && decision !== "approved" && decision !== "rejected" && decision !== "deferred") ||
      (reason !== undefined && !text(reason))) throw new RcError("INVALID_RC_DECISION");
  return Object.freeze({ ...candidate(value), kind: "release-candidate" as const, decision, reason });
}

/** One private, atomically replaced map, deliberately outside backlog/ and lanes/. */
export class RcQueue {
  private readonly path: string;
  constructor(readonly root: string) {
    this.path = join(root, "rc-queue.json");
  }

  list(): readonly Entry[] {
    if (!existsSync(this.path)) return [];
    const raw: unknown = JSON.parse(readFileSync(this.path, "utf8"));
    if (!record(raw)) throw new RcError("INVALID_RC_QUEUE");
    return Object.entries(raw).map(([key, value]) => parseEntry(key, value));
  }

  private update(change: (rows: Map<string, Entry>) => Entry): Entry {
    mkdirSync(this.root, { recursive: true });
    const lock = `${this.path}.lock`;
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    const fd = openSync(lock, "wx", 0o600);
    try {
      const rows = new Map(this.list().map(row => [row.rcDigest, row]));
      const next = change(rows);
      rows.set(next.rcDigest, next);
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(rows)) + "\n", { flag: "wx", mode: 0o600 });
      renameSync(tmp, this.path);
      return next;
    } finally {
      closeSync(fd);
      rmSync(lock);
      rmSync(tmp, { force: true });
    }
  }

  enqueue(value: unknown): Entry {
    const rc = candidate(value);
    return this.update(rows => {
      const old = rows.get(rc.rcDigest);
      if (old) return old;
      for (const row of rows.values()) {
        if (row.clusterSignature === rc.clusterSignature) throw new RcError("RC_ALREADY_PROPOSED");
      }
      return parseEntry(rc.rcDigest, { ...rc, kind: "release-candidate", decision: "pending" });
    });
  }

  decide(rcDigest: string, action: Action, reason?: string): Entry {
    if (!hash(rcDigest) || !Object.hasOwn(decisions, action)) throw new RcError("INVALID_RC_DECISION");
    return this.update(rows => {
      const old = rows.get(rcDigest);
      if (!old) throw new RcError("UNKNOWN_RC_DIGEST");
      if (old.decision === "approved" || old.decision === "rejected") throw new RcError("RC_ALREADY_DECIDED");
      return parseEntry(rcDigest, { ...old, decision: decisions[action], reason });
    });
  }
}

export const RC_USAGE = "dori rc list | rc decide <rcDigest> --decision approve|reject|defer [--reason TEXT]";

export function rcCommand(args: readonly string[], root = process.env.DORI_STATE_DIR ?? process.env.DORI_HOME ??
  join(homedir(), ".dori", "state")): number {
  try {
    const queue = new RcQueue(root);
    if (args.length === 1 && args[0] === "list") {
      console.log(JSON.stringify(queue.list()));
      return 0;
    }
    const [op, id, ...rest] = args;
    const { values } = parseArgs({ args: rest, options: {
      decision: { type: "string", multiple: true }, reason: { type: "string", multiple: true },
    } });
    const action = values.decision?.[0];
    if (op !== "decide" || !id || values.decision?.length !== 1 || (values.reason?.length ?? 0) > 1 ||
        (action !== "approve" && action !== "reject" && action !== "defer")) throw new RcError(RC_USAGE);
    console.log(JSON.stringify(queue.decide(id, action, values.reason?.[0])));
    return 0;
  } catch (error) {
    console.error(error instanceof RcError ? error.message : "RC_COMMAND_REFUSED");
    return 2;
  }
}
