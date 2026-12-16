import { existsSync } from "node:fs";

import { terminalBackend } from "./backend.ts";
import { protectedPane, type Closure } from "./pane-close.ts";
import { type DoriConfig, fill } from "./config.ts";
import { type Lane, type Registry, statusOf, withStatus } from "./registry.ts";
import { type Clock, iso, type Runner } from "./run.ts";
import { sendVerified } from "./panes.ts";
import { checkDone, type SignalIo } from "./signals.ts";
import { Supervision } from "./supervision.ts";
import { Lessons, type LessonInput } from "./lessons.ts";
import { isReleaseCandidate } from "../../../../src/rc-queue.ts";

export type FlowDeps = {
  readonly run: Runner;
  readonly clock: Clock;
  readonly registry: Registry;
  readonly config: DoriConfig;
  readonly exists?: (path: string) => boolean;
  readonly signalIo?: SignalIo;
};

const signalIo = (deps: FlowDeps, lane: Lane): SignalIo => ({ cwd: lane.cwd ?? deps.config.defaultCwd, ...deps.signalIo });

const windowMs = (deps: FlowDeps): number => deps.config.closeAfterMin * 60_000;

export const claimDone = async (deps: FlowDeps, lane: Lane, evidence: string): Promise<string> => {
  const at = iso(deps.clock);
  await deps.registry.write(withStatus(lane, "done-claimed", evidence, at, { claim: { at, evidence, emitted: false } }));
  if (lane.pane) {
    const closesAt = new Date(deps.clock.now() + windowMs(deps)).toISOString().slice(11, 16);
    await sendVerified(deps.run, deps.clock, lane.pane, `[LEAD] done claim recorded for ${lane.key}: this lane closes automatically at ${closesAt}Z (${deps.config.closeAfterMin} minutes) unless the lead objects with reasons. Stay idle until then; an objection arrives here as [LEAD] not done.`);
  }
  return `LANE_DONE_CLAIMED ${lane.key} ${lane.pane ?? "-"} ${evidence}`;
};

export const objectDone = async (deps: FlowDeps, lane: Lane, reasons: readonly string[]): Promise<string> => {
  const at = iso(deps.clock);
  await deps.registry.write(withStatus(lane, "not-done", reasons.join("; "), at, { objection: { at, reasons } }));
  if (lane.pane) await sendVerified(deps.run, deps.clock, lane.pane, `[LEAD] not done: ${reasons.join("; ")}; keep working, claim again when fixed`);
  return `LANE_NOT_DONE ${lane.key} ${reasons.join("; ")}`;
};

export const discoverWorktrees = async (lane: Lane, run: Runner, extraRoots: readonly string[] = []): Promise<string[]> => {
  const found = new Set<string>(lane.worktrees ?? []);
  const ours = (name: string) => name === lane.key || name.startsWith(`${lane.key}-`);
  for (const root of new Set([lane.cwd ?? "", ...extraRoots].filter(Boolean))) {
    const r = await run(["git", "-C", root, "worktree", "list", "--porcelain"]);
    if (r.code !== 0) continue;
    let path = "";
    for (const line of r.out.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice(9);
      else if (line.startsWith("branch ") && path !== root && (ours(line.split("/").pop() ?? "") || ours(path.split("/").pop() ?? ""))) found.add(path);
    }
  }
  return [...found];
};

export const unpushedWork = async (deps: FlowDeps, lane: Lane): Promise<string[]> => {
  const exists = deps.exists ?? existsSync;
  const reasons: string[] = [];
  // A lane that works directly in its cwd has no worktree of its own, and discoverWorktrees only
  // returns worktrees named after the lane key — so that lane used to be checked nowhere and its
  // uncommitted changes passed the close. When the lane does have its own worktree its work is
  // there, and cwd holds the human's checkout, which the lane must not be blocked on.
  const owned = await discoverWorktrees(lane, deps.run, [deps.config.defaultCwd]);
  const roots = owned.length ? owned : [lane.cwd ?? deps.config.defaultCwd];
  for (const wt of roots) {
    if (!exists(wt)) continue;
    // A fallback cwd that is not a git checkout has nothing to push; it must not be reported as unreadable
    // git state, which would hide the real objection underneath it. A worktree the lane owns is always
    // checked: if its git state cannot be read, that blocks the close (#42).
    if (!owned.length) {
      const inside = await deps.run(["git", "-C", wt, "rev-parse", "--is-inside-work-tree"]);
      if (inside.code !== 0 || inside.out.trim() !== "true") continue;
    }
    const dirty = await deps.run(["git", "-C", wt, "status", "--porcelain", "--untracked-files=no"]);
    const ahead = await deps.run(["git", "-C", wt, "rev-list", "--count", "HEAD", "--not", "--remotes"]);
    if (dirty.code !== 0 || ahead.code !== 0) reasons.push(`unpushed work in ${wt} (git state unreadable)`);
    else if (dirty.out.trim() || Number(ahead.out.trim()) > 0) reasons.push(`unpushed work in ${wt}`);
  }
  return reasons;
};

// Registry only. Never signal success, kill a terminal, or remove a worktree.
export const retireLane = async (deps: FlowDeps, lane: Lane, note: string) => {
  const refuse = (reason: string) => ({ closed: false, line: `REFUSED ${lane.key}: ${reason}` });
  if (!["working", "paused", "not-done"].includes(statusOf(lane))) return refuse(`lane is ${statusOf(lane)}`);
  if (lane.pane || lane.tab) {
    const backend = terminalBackend(deps.run);
    try {
      const panes = await backend.list();
      if (panes.some(p => p.pane_id === lane.pane || (lane.tab && p.tab_id === lane.tab))) {
        return refuse("lane is still live");
      }
    } catch (error) {
      return refuse(`cannot verify terminal absence: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const at = iso(deps.clock);
  await deps.registry.write(withStatus(lane, "closed", `Retired: ${note}`, at, { closedAt: at, receipt: { retired: true, note } }));
  return { closed: true, line: `RETIRED ${lane.key}: ${note}` };
};

const protectedLane = ({ config }: FlowDeps, lane: Lane) => !!lane.pane && (
  protectedPane(lane.pane) || lane.pane === config.leadPane || config.ignorePanes.includes(lane.pane) || /\bviewer\b/i.test(lane.title)
);

export const closeLane = async (deps: FlowDeps, lane: Lane, note: string, requestedLesson?: Pick<LessonInput, "rule" | "evidence">): Promise<{ readonly closed: boolean; readonly lines: string[] }> => {
  const exists = deps.exists ?? existsSync;
  const checks = await checkDone(lane.done, deps.run, signalIo(deps, lane));
  const lines = checks.map((c) => `SIGNAL ${c.ok ? "OK " : "NOT"} ${c.signal} -> ${c.detail}`);
  // A refused optional lesson must not be persisted in a pending close retry.
  const lesson = requestedLesson && !isReleaseCandidate(requestedLesson) && !isReleaseCandidate(lane.key)
    ? requestedLesson : undefined;
  if (requestedLesson && !lesson) lines.push(`LESSON_WARNING ${lane.key}: RC_NOT_A_LESSON`);
  if (checks.some((c) => !c.ok)) return { closed: false, lines: [...lines, `REFUSED ${lane.key}: a Done signal is not live`] };
  const cleanup: string[] = [];
  if (lane.tab || lane.pane) {
    const result: Closure = protectedLane(deps, lane)
      ? { ok: false, stage: "identity", reason: "protected pane" }
      : await terminalBackend(deps.run).close({ ...lane, removedMs: lane.closeRetry?.removedMs, handedMs: lane.closeRetry?.handedMs }, deps.clock);
    if (!result.ok) {
      const attempt = (lane.closeRetry?.attempt ?? 0) + 1;
      const retryAt = deps.clock.now() + Math.min(900_000, 30_000 * 2 ** (attempt - 1));
      const removedMs = result.stage === "verify" ? lane.paneCreatedMs : lane.closeRetry?.removedMs;
      const closeRetry = { attempt, retryAt, note, lesson, removedMs, handedMs: result.handedMs };
      const receipt = { ...result, attempt, retryAt };
      const refusal = `REFUSED ${lane.key}: ${JSON.stringify(receipt)}`;
      await deps.registry.write(withStatus(lane, "verified-done", refusal, iso(deps.clock), { receipt, closeRetry }));
      return { closed: false, lines: [...lines, refusal] };
    }
    cleanup.push(result.reason);
  }
  // Cost is recorded on a best-effort basis: a failing hook is printed and never keeps a verified lane open.
  try {
    const cost = await new Supervision({ ...deps, stateDir: deps.config.stateDir }, deps.config.supervision).close(lane);
    if (cost) lines.push(`COST ${lane.key} tokens=${cost.tokens ?? "unknown"} costUsd=${cost.costUsd ?? "unknown"}`);
  } catch (error) {
    lines.push(`COST ${lane.key} not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
  const hook = deps.config.hooks.threadDone;
  if (hook && lane.thread !== "none") {
    const r = await deps.run(fill(hook, { thread: lane.thread, text: note, key: lane.key }));
    cleanup.push(r.code === 0 ? "thread marked done" : `thread hook failed: ${r.err.slice(0, 160)}`);
  }
  const root = lane.cwd ?? deps.config.defaultCwd;
  for (const wt of (await discoverWorktrees(lane, deps.run, [deps.config.defaultCwd])).filter(exists)) {
    const r = await deps.run(["git", "-C", root, "worktree", "remove", wt]);
    cleanup.push(r.code === 0 ? `worktree ${wt} removed` : `worktree ${wt} kept: ${r.err.slice(0, 120)}`);
  }
  const at = iso(deps.clock);
  const receipt = { checks, note, cleanup };
  await deps.registry.write(withStatus(lane, "closed", note, at, { closedAt: at, receipt, closeRetry: undefined }));
  if (lesson) {
    try {
      const added = new Lessons(deps.config.stateDir).add({ ...lesson, lane: lane.key, cwd: root }, deps.clock.now());
      lines.push(`LESSON ${added.id}`);
    } catch (error) {
      // Lesson capture is optional; report failure without undoing a completed close.
      lines.push(`LESSON_WARNING ${lane.key}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { closed: true, lines: [...lines, `CLOSED ${lane.key} ${JSON.stringify(receipt)}`] };
};

const settle = async (deps: FlowDeps, lane: Lane, evidence: string): Promise<string> => {
  const blocked = await unpushedWork(deps, lane);
  if (blocked.length) return objectDone(deps, lane, blocked);
  const failing = (await checkDone(lane.done, deps.run, signalIo(deps, lane))).filter((c) => !c.ok).map((c) => `${c.signal} -> ${c.detail}`);
  if (failing.length) return objectDone(deps, lane, failing);
  const verified = withStatus(lane, "verified-done", "Done signals read back live", iso(deps.clock));
  await deps.registry.write(verified);
  const result = await closeLane(deps, verified, `Done: ${evidence}`);
  if (!result.closed) return result.lines.at(-1) ?? `REFUSED ${lane.key}`;
  return `LANE_CLOSED ${lane.key} ${result.lines.at(-1)?.split(" ").slice(2).join(" ") ?? ""}`;
};

export const watchTick = async (deps: FlowDeps): Promise<string[]> => {
  const out: string[] = [];
  for (const listed of await deps.registry.list()) {
    if (protectedLane(deps, listed)) continue;
    if (statusOf(listed) === "verified-done") {
      const retry = listed.closeRetry;
      if (retry && deps.clock.now() < retry.retryAt) continue;
      const blocked = await unpushedWork(deps, listed);
      if (blocked.length) {
        out.push(`REFUSED ${listed.key}: ${blocked.join("; ")}`);
        continue;
      }
      const result = await closeLane(deps, listed, retry?.note ?? `Done: ${listed.claim?.evidence ?? listed.done}`, retry?.lesson);
      const line = result.lines.at(-1);
      if (line) out.push(result.closed ? `LANE_${line}` : line);
      continue;
    }
    if (statusOf(listed) !== "done-claimed" || !listed.claim) continue;
    let lane = listed;
    const claim = listed.claim;
    if (!claim.emitted) {
      out.push(`LANE_DONE_CLAIMED ${lane.key} ${lane.pane ?? "-"} ${claim.evidence}`);
      lane = { ...lane, claim: { ...claim, emitted: true } };
      await deps.registry.write(lane);
    }
    if (deps.clock.now() - Date.parse(claim.at) < windowMs(deps)) continue;
    out.push(await settle(deps, lane, claim.evidence));
  }
  return out;
};
