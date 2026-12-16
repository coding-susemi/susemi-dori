import type { Pane } from "./panes.ts";
import { type Clock, type Ran, type Runner, realClock } from "./run.ts";
import { type Closure, type Target, removePane } from "./pane-close.ts";

type Program = { pid?: number; argv?: readonly string[]; createdMs?: number };
type Launch = { key: string; workspace: string; cwd: string; argv: readonly string[] };

export interface TerminalBackend {
  readonly name: "doriterm" | "herdr";
  list(): Promise<Pane[]>;
  listAll(): Promise<Pane[]>;
  get(id: string): Promise<Pane | undefined>;
  read(id: string, lines?: number): Promise<string>;
  /** One paste and one submit, including backends where these are a single operation. */
  submit(id: string, text: string): Promise<boolean>;
  escape(id: string): Promise<Ran>;
  launch(input: Launch, register: (target: Target) => Promise<void>): Promise<void>;
  close(target: Target, clock?: Clock): Promise<Closure>;
  program(id: string): Promise<Program>;
}

export const backendName = () => process.env.DORI_TERM_BACKEND === "herdr" ? "herdr" : "doriterm";
export const currentPane = () => (backendName() === "herdr" ? process.env.HERDR_PANE_ID : process.env.HC_TERMINAL_ID) || "";

const checked = (r: Ran, operation: string): string => {
  if (r.code !== 0) throw new Error(`${operation} failed: ${r.err || r.out}`);
  return r.out;
};

// hc 0.1.22 calls the stable (possibly machine-qualified) id "address".
type Terminal = {
  address?: string; id?: string; state: string;
  exit_code?: number | null;
  status?: { state: string; app?: string; title?: string } | null;
  title?: string; name?: string; labels?: Record<string, string>; cwd?: string;
  pid?: number | null; argv?: string[]; created_ms?: number;
  foreground?: { pid: number; argv: string[]; cwd: string } | null;
};

const toPane = (t: Terminal): Pane => {
  const id = t.address ?? t.id;
  if (!id || typeof id !== "string") throw new Error("hc terminal has no address");
  const labels = t.labels ?? {};
  const title = t.title || t.status?.title || labels.title || t.name;
  return {
    pane_id: id, workspace_id: labels.workspace ?? labels.workspace_id ?? "",
    tab_id: labels.tab ?? labels.tab_id, agent: typeof t.status === "string" ? undefined : t.status?.app,
    agent_status: typeof t.status === "string" ? t.status : t.status?.state,
    title, terminal_title_stripped: title, cwd: t.foreground?.cwd || t.cwd,
    labels, paneCreatedMs: Number.isSafeInteger(t.created_ms) && Number(t.created_ms) > 0 ? t.created_ms : undefined,
    ...(t.state === "finished" ? { finished: true, exitCode: t.exit_code ?? undefined } : {}),
  };
};

const doriterm = (run: Runner): TerminalBackend => {
  const get = async (id: string): Promise<Terminal> =>
    JSON.parse(checked(await run(["hc", "get", id, "--json"]), "hc get"));
  const list = async (all: boolean): Promise<Pane[]> => {
    const data = JSON.parse(checked(await run(["hc", "ls", ...(all ? ["--all"] : []), "--json"], { timeoutMs: 5000 }), "hc ls"));
    const terminals: Terminal[] = Array.isArray(data) ? data : data.terminals;
    if (!Array.isArray(terminals)) throw new Error("hc ls returned no terminal list");
    return terminals.filter(t => all || t.state !== "finished").map(toPane);
  };
  return {
    name: "doriterm",
    list: () => list(false),
    listAll: () => list(true),
    async get(id) {
      const t = await get(id);
      if (t.state === "finished") return undefined;
      const pane = toPane(t);
      if (pane.pane_id !== id || t.state !== "live") throw new Error("hc get returned a different or unknown terminal");
      return pane;
    },
    async read(id, lines) {
      const raw = checked(await run(["hc", "read", id, "--json", ...(lines ? ["--lines", String(lines)] : [])]), "hc read");
      const { text } = JSON.parse(raw);
      if (typeof text !== "string") throw new Error("hc read returned no screen text");
      return text;
    },
    // hc send already presses Enter. Never follow it with hc keys enter, even on failure.
    async submit(id, text) {
      const normalized = text.trimStart();
      const isSlash = normalized.startsWith("/");
      const payload = isSlash ? normalized : text;
      const argv = ["hc", "send", id, ...(payload.startsWith("-") ? ["--"] : []), payload];
      // hc's sender tag would move a slash command away from column zero.
      const env = { ...process.env };
      if (isSlash) delete env.HC_TERMINAL_ID;
      return (await run(argv, { env })).code === 0;
    },
    escape: (id) => run(["hc", "keys", id, "esc"]),
    async launch({ key, cwd, workspace, argv }, register) {
      // A single string with shell syntax is interpreted as a shell line by hc.
      if (!argv[0] || (argv.length === 1 && !/^[\w./:\\-]+$/.test(argv[0]))) throw new Error("expected a program and separate arguments");
      // run creates the terminal and starts its program atomically. Reserve the key before a fast first report.
      await register({});
      const created = await run(["hc", "run", "--bg", "--json", "--outlive-parent", "--no-notify", "--cwd", cwd,
        "--label", `tab=${key}`, ...(workspace ? ["--label", `workspace=${workspace}`] : []), "--", ...argv]);
      const pane = toPane(JSON.parse(checked(created, "hc run")));
      await register({ pane: pane.pane_id, tab: pane.tab_id, paneCreatedMs: pane.paneCreatedMs });
      // Older hc run replies can omit creation time. Keep the registration even if get fails.
      if (pane.paneCreatedMs === undefined) {
        const live = await this.get(pane.pane_id);
        if (!live?.paneCreatedMs) throw new Error(`unknown live identity: ${pane.pane_id}`);
        await register({ pane: pane.pane_id, tab: pane.tab_id, paneCreatedMs: live.paneCreatedMs });
      }
    },
    close: (target, clock = realClock) => removePane(run, clock, target),
    async program(id) {
      const t = await get(id);
      if (t.state === "finished") return {};
      return { pid: t.foreground?.pid ?? t.pid ?? undefined, argv: t.foreground?.argv ?? t.argv, createdMs: t.created_ms };
    },
  };
};

const herdr = (run: Runner): TerminalBackend => ({
  name: "herdr",
  listAll() { return this.list(); },
  async list() {
    return JSON.parse(checked(await run(["herdr", "pane", "list"]), "herdr pane list")).result.panes;
  },
  async get(id) {
    return (await this.list()).find((p) => p.pane_id === id);
  },
  read: async (id, lines) => (await run(["herdr", "pane", "read", id, "--source", lines ? "recent" : "visible",
    ...(lines ? ["--lines", String(lines)] : [])])).out,
  async submit(id, text) {
    if ((await run(["herdr", "pane", "send-text", id, text])).code !== 0) return false;
    return (await run(["herdr", "pane", "send-keys", id, "enter"])).code === 0;
  },
  escape: (id) => run(["herdr", "pane", "send-keys", id, "escape"]),
  async launch({ key, cwd, workspace, argv }, register) {
    const created = await run(["herdr", "tab", "create", ...(workspace ? ["--workspace", workspace] : []), "--cwd", cwd, "--label", key, "--no-focus"]);
    const { root_pane, tab_id } = JSON.parse(checked(created, "herdr tab create")).result;
    await register({ pane: root_pane.pane_id, tab: tab_id ?? root_pane.tab_id });
    checked(await run(["herdr", "pane", "run", root_pane.pane_id, ...argv]), "herdr pane run");
  },
  async close({ pane, tab }) {
    const kind = tab ? "tab" : "pane", id = tab || pane;
    const ok = !!id && (await run(["herdr", kind, "close", id])).code === 0;
    return { ok, stage: "herdr", reason: `${kind} ${id} ${ok ? "closed" : "not closed"}` };
  },
  async program(id) {
    const info = await run(["herdr", "pane", "process-info", "--pane", id]);
    return { pid: info.code === 0 ? JSON.parse(info.out).result?.process_info?.shell_pid : undefined };
  },
});

export const terminalBackend = (run: Runner): TerminalBackend => backendName() === "herdr" ? herdr(run) : doriterm(run);
