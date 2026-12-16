import { basename, join } from "node:path";
import { terminalBackend } from "./backend.ts";
import type { FlowDeps } from "./done-flow.ts";
import { readScreen, sendVerified, statusLookup } from "./panes.ts";
import { type Lane, type LaneStatus, statusOf, withStatus } from "./registry.ts";

/**
 * One state for "wait": a paused lane is skipped by the freshness sweep and its agent's goal is paused,
 * so neither a nudge nor goal continuation wakes it until it is resumed (issue #11). The lane is marked
 * paused only once the pane shows the goal paused: a silenced lane whose goal still runs is the bug itself.
 */
export type PauseResult = { readonly lane: Lane; readonly lines: readonly string[]; readonly code: 0 | 2 | 3 };

const PAUSABLE: ReadonlySet<LaneStatus> = new Set(["working", "not-done"]);
// What the goal command prints (senpi goal/command-registration.ts): its new status, or that there is no goal,
// in which case nothing can auto-continue either.
// Whole lines only, so a lane's own output that merely mentions them does not count.
const PAUSED_SHOWN = /^\s*(?:Goal paused|cannot update goal: no goal exists)\s*$/gm;
const RESUMED_SHOWN = /^\s*(?:Goal active|cannot update goal: no goal exists)\s*$/gm;
const READ_BACK_MS = 15_000;

const pausedFooter = (screen: string): boolean =>
  screen.split(/\r?\n/).filter(line => line.trim()).slice(-3).some(line =>
    !/^\s*(?:❯|>|›|<hc\b)/.test(line) && /(?:^|\s)Goal paused \(\/goal resume\)(?:\s|$)/.test(line));

const goalPaused = async ({ config }: FlowDeps, lane: Lane): Promise<boolean> => {
  if (!lane.session || !/^[\w-]+$/.test(lane.session)) return false;
  try {
    const name = `${lane.session}.json`;
    const paths = [...new Bun.Glob(`**/${name}`).scanSync({ cwd: config.goalStoreDir })];
    const path = paths[0];
    if (paths.length !== 1 || !path || basename(path) !== name) return false;
    const data: unknown = await Bun.file(join(config.goalStoreDir, path)).json();
    if (!data || typeof data !== "object") return false;
    const goal = "goal" in data ? data.goal : data;
    return !!goal && typeof goal === "object" && "status" in goal && goal.status === "paused";
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof Error && "code" in error) return false;
    throw error;
  }
};

const confirmed = async (deps: FlowDeps, lane: Lane): Promise<boolean> => {
  if (await goalPaused(deps, lane)) return true;
  if (!lane.pendingPause || !lane.pane) return false;
  const screen = await readScreen(deps.run, lane.pane, 200).catch((error: unknown) => {
    if (!(error instanceof Error)) throw error;
    // A failed screen read is not a confirmation. The independent goal store may still confirm.
    return "";
  });
  return (screen.match(PAUSED_SHOWN)?.length ?? 0) > lane.pendingPause.count ||
    (!lane.pendingPause.footer && pausedFooter(screen));
};

const waitForPause = async (deps: FlowDeps, lane: Lane): Promise<boolean> => {
  const deadline = deps.clock.now() + READ_BACK_MS;
  // Also cap attempts for clocks whose sleep is a no-op.
  for (let remaining = READ_BACK_MS; remaining >= 0; remaining -= 200) {
    const bounded: FlowDeps = { ...deps, run: (argv, options) => deps.run(argv, {
      ...options, timeoutMs: Math.max(1, Math.min(1000, deadline - deps.clock.now())),
    }) };
    if (await confirmed(bounded, lane)) return deps.clock.now() <= deadline;
    const left = Math.min(remaining, deadline - deps.clock.now());
    if (left <= 0) break;
    await deps.clock.sleep(Math.min(200, left));
  }
  return false;
};

/** The status a paused lane had before its pause. */
const beforePause = (lane: Lane): LaneStatus => (lane.pausedFrom && PAUSABLE.has(lane.pausedFrom) ? lane.pausedFrom : "working");

export const pauseLane = async (deps: FlowDeps, lane: Lane, note: string): Promise<PauseResult> => {
  const status = statusOf(lane);
  if (status === "paused") return { lane, lines: [`PAUSED ${lane.key} already`], code: 0 };
  if (!PAUSABLE.has(status)) return { lane, lines: [`NOT_PAUSED ${lane.key} is ${status}, not working`], code: 2 };
  if (!lane.pane) return { lane, lines: [`PAUSE_UNVERIFIED ${lane.key} has no pane, so its goal cannot be paused`], code: 3 };
  // The goal first: stopping the running turn must not hand off to a goal continuation.
  const late = await reconcilePause(deps, lane);
  if (late) return late;
  const backend = terminalBackend(deps.run);
  const pane = await backend.get(lane.pane);
  if (!pane || lane.paneCreatedMs !== undefined && pane.paneCreatedMs !== lane.paneCreatedMs)
    return { lane, lines: [`PAUSE_UNVERIFIED ${lane.key} pane gone or reused`], code: 3 };
  const before = await backend.read(lane.pane, 200);
  const pending = { ...lane, pendingPause: { count: before.match(PAUSED_SHOWN)?.length ?? 0, footer: pausedFooter(before), note } };
  if (!await backend.submit(lane.pane, "/goal pause"))
    return { lane, lines: [`PAUSE_UNVERIFIED ${lane.key} /goal pause failed; lane left ${status}`], code: 3 };
  if (await waitForPause(deps, pending)) return finishPause(deps, pending, note);
  await deps.registry.write(pending);
  return { lane: pending, lines: [`PAUSE_UNVERIFIED ${lane.key} /goal pause unconfirmed; lane left ${status}`], code: 3 };
};

export const reconcilePause = async (deps: FlowDeps, lane: Lane): Promise<PauseResult | undefined> => {
  if (!PAUSABLE.has(statusOf(lane)) || !lane.pane || !await confirmed(deps, lane)) return;
  return finishPause(deps, lane, lane.pendingPause?.note ?? "goal store confirmed pause");
};

const finishPause = async (deps: FlowDeps, lane: Lane, note: string): Promise<PauseResult> => {
  if (!lane.pane) return { lane, lines: [`PAUSE_UNVERIFIED ${lane.key} missing pane`], code: 3 };
  const status = statusOf(lane);
  const at = new Date(deps.clock.now()).toISOString();
  const paused = withStatus(lane, "paused", note, at, { pausedFrom: status, pendingPause: undefined, pausedSeenWorking: undefined, lastFreshnessNote: undefined });
  const backend = terminalBackend(deps.run);
  const pane = await backend.get(lane.pane);
  if (!pane || lane.paneCreatedMs !== undefined && pane.paneCreatedMs !== lane.paneCreatedMs)
    return { lane, lines: [`PAUSE_UNVERIFIED ${lane.key} pane gone or reused`], code: 3 };
  const running = pane.agent_status === "working";
  if (running && (await backend.escape(lane.pane)).code !== 0) {
    await deps.registry.write(lane);
    return { lane, lines: [`PAUSE_UNVERIFIED ${lane.key} goal paused, running turn interruption failed`], code: 3 };
  }
  await deps.registry.write(paused);
  return { lane: paused, lines: [`PAUSED ${lane.key} goal paused${running ? ", running turn interrupted" : ""}`], code: 0 };
};

export const resumeLane = async (deps: FlowDeps, lane: Lane, note: string): Promise<PauseResult> => {
  if (statusOf(lane) !== "paused") return { lane, lines: [`NOT_RESUMED ${lane.key} is ${statusOf(lane)}, not paused`], code: 2 };
  if (!lane.pane) return { lane, lines: [`RESUME_UNVERIFIED ${lane.key} has no pane, so its goal cannot be resumed`], code: 3 };
  const count = (await readScreen(deps.run, lane.pane, 200)).match(RESUMED_SHOWN)?.length ?? 0;
  let goal = (await sendVerified(deps.run, deps.clock, lane.pane, "/goal resume")) === "failed" ? "failed" : "unconfirmed";
  for (let attempt = 0; goal === "unconfirmed" && attempt < 8; attempt++) {
    if (((await readScreen(deps.run, lane.pane, 200)).match(RESUMED_SHOWN)?.length ?? 0) > count) goal = "confirmed";
    else await deps.clock.sleep(700);
  }
  if (goal !== "confirmed") return { lane, lines: [`RESUME_UNVERIFIED ${lane.key} /goal resume ${goal}; lane left paused`], code: 3 };
  const now = deps.clock.now();
  // Quiet time starts again at the resume: a long pause must not turn into an instant nudge.
  const resumed = withStatus(lane, beforePause(lane), note, new Date(now).toISOString(), { lastReplyAt: now, pausedFrom: undefined, pausedSeenWorking: undefined, lastFreshnessNote: undefined });
  await deps.registry.write(resumed);
  return { lane: resumed, lines: [`RESUMED ${lane.key} as ${statusOf(resumed)}, goal resumed`], code: 0 };
};

export type PausedCheck = { readonly lane: Lane; readonly outcome: "working-while-paused" } | null;

/**
 * Resume is explicit only: `dori resume`, on the owner's word. Activity never ends a pause, because a paused
 * lane can still be woken (a background result, a queued message, a turn after Escape) and its owner said
 * wait. A paused lane whose pane reads working on two ticks in a row is reported so the lead can ask; it
 * stays paused.
 */
export const checkPausedLane = async (deps: FlowDeps, lane: Lane): Promise<PausedCheck> => {
  if (statusOf(lane) !== "paused" || !lane.pane) return null;
  const working = (await statusLookup(deps.run, lane.pane)).status === "working";
  if (!working) {
    // Idle again: the next working stretch is new information and is reported again.
    if (lane.pausedSeenWorking || lane.lastFreshnessNote) await deps.registry.write({ ...lane, pausedSeenWorking: undefined, lastFreshnessNote: undefined });
    return null;
  }
  if (!lane.pausedSeenWorking) {
    await deps.registry.write({ ...lane, pausedSeenWorking: true });
    return null;
  }
  return { lane, outcome: "working-while-paused" };
};
