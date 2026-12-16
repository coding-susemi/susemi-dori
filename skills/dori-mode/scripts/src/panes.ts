import { terminalBackend } from "./backend.ts";
import type { Clock, Runner } from "./run.ts";

export type Pane = {
  readonly pane_id: string;
  readonly paneCreatedMs?: number;
  readonly finished?: boolean;
  readonly exitCode?: number;
  readonly workspace_id: string;
  readonly tab_id?: string;
  readonly agent?: string;
  readonly agent_status?: string;
  readonly title?: string;
  readonly terminal_title_stripped?: string;
  readonly cwd?: string;
  readonly labels?: Readonly<Record<string, string>>;
};

export class UnsafeTextError extends Error {}

export const listPanes = (run: Runner): Promise<Pane[]> => terminalBackend(run).list();

export const readScreen = (run: Runner, pane: string, lines?: number): Promise<string> =>
  terminalBackend(run).read(pane, lines);

/** States reported for a pane whose agent is running. A screen read never stands in for these. */
export const ALIVE_STATUSES: ReadonlySet<string> = new Set(["idle", "working", "blocked", "done"]);

export const agentStatus = async (run: Runner, pane: string): Promise<string | undefined> =>
  (await terminalBackend(run).get(pane))?.agent_status;

/** Like agentStatus, but a failed lookup comes back as its error text instead of being swallowed. */
export const statusLookup = async (run: Runner, pane: string): Promise<{ readonly status?: string; readonly error?: string }> => {
  try {
    return { status: await agentStatus(run, pane) };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

export type Delivery = "delivered" | "unconfirmed" | "failed";

/**
 * Types the text and presses Enter exactly once. Delivery is confirmed only by a state change: the pane's agent_status
 * moving to "working" from something else. A pane that was already working cannot show that change, so its send comes
 * back "unconfirmed" and the caller decides. The screen is never read here, and Enter is never pressed again.
 */
export const sendVerified = async (run: Runner, clock: Clock, pane: string, text: string): Promise<Delivery> => {
  if (/`|\$\(/.test(text)) throw new UnsafeTextError("refusing to send text containing a backtick or $(");
  if (/[\x00-\x1f\x7f-\x9f]/.test(text)) throw new UnsafeTextError("refusing to send control characters");
  const before = await statusLookup(run, pane);
  if (before.error) console.error(`sendVerified ${pane}: status lookup failed before send: ${before.error}`);
  if (!await terminalBackend(run).submit(pane, text)) return "failed";
  if (before.status === "working") return "unconfirmed";
  for (let attempt = 0; attempt < 6; attempt++) {
    await clock.sleep(700);
    const after = await statusLookup(run, pane);
    if (after.error) console.error(`sendVerified ${pane}: status lookup failed: ${after.error}`);
    if (after.status === "working") return "delivered";
  }
  return "unconfirmed";
};
