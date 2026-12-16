import type { Clock, Ran, Runner } from "./run.ts";

export type Target = { readonly pane?: string; readonly tab?: string; readonly paneCreatedMs?: number; readonly removedMs?: number; readonly handedMs?: number };
type Stage = "identity" | "get" | "kill" | "poll" | "rm" | "verify" | "herdr";
export type Closure = { readonly ok: boolean; readonly stage: Stage; readonly reason: string; readonly handedMs?: number };

export const protectedPane = (id: string): boolean => /(?:^|\/)(?:t8s|t9d)$/i.test(id) || /viewer/i.test(id);

const absent = (r: Ran): boolean => {
  if (r.code !== 3) return false;
  const value: unknown = JSON.parse(r.out.trim() || r.err);
  return !!value && typeof value === "object" && "error" in value && !!value.error &&
    typeof value.error === "object" && "kind" in value.error && value.error.kind === "not_found";
};

class ClosureError extends Error {}

export const removePane = async (run: Runner, clock: Clock, target: Target): Promise<Closure> => {
  let stage: Stage = "identity";
  let handedMs = target.handedMs;
  const refuse = (reason: string): Closure => ({ ok: false, stage, reason, handedMs });
  const { pane, paneCreatedMs } = target;
  if (!pane || protectedPane(pane) || !paneCreatedMs || !Number.isSafeInteger(paneCreatedMs) || paneCreatedMs < 1)
    return refuse("protected or unknown pane identity; sync --write before closing a legacy lane");
  // Reserve time for the runner's timeout delivery and process teardown.
  const deadline = clock.now() + 4900;
  let stamp: string | undefined;
  const invoke = async (operation: "get" | "kill" | "rm" | "label"): Promise<Ran> => {
    const timeoutMs = deadline - clock.now();
    if (timeoutMs <= 0) throw new ClosureError("deadline exceeded");
    const argv = ["hc", operation, pane, ...(operation === "get" ? ["--json"] : [])];
    if (operation === "label") argv.push(`dori.verified=${stamp}`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([run(argv, { timeoutMs }), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ClosureError("deadline exceeded")), timeoutMs);
      })]);
      if (clock.now() >= deadline) throw new ClosureError("deadline exceeded");
      return result;
    } finally {
      clearTimeout(timer);
    }
  };
  const finished = (r: Ran): boolean => {
    if (r.code !== 0) throw new ClosureError(`hc get exit ${r.code}`);
    const t: unknown = JSON.parse(r.out);
    if (!t || typeof t !== "object" || !("created_ms" in t) || t.created_ms !== paneCreatedMs ||
        ("address" in t ? t.address : "id" in t ? t.id : undefined) !== pane ||
        !("state" in t) || (t.state !== "live" && t.state !== "finished"))
      throw new ClosureError("unknown or reused terminal");
    if (["labels", "title", "name", "status", "argv", "foreground"].some(key => /viewer|OmO (Todo|Collab|Workers|DAG)\b/i.test(JSON.stringify(Reflect.get(t, key)) ?? "")))
      throw new ClosureError("protected viewer");
    if (t.state === "finished") {
      const code = Reflect.get(t, "exit_code");
      const reason = Reflect.get(t, "reason");
      // On Windows an intentional hc kill is reported as reason=killed, exit_code=1.
      if (reason !== "killed" && ((code != null && code !== 0) || (reason != null && !(reason === "exited" && code === 0))))
        throw new ClosureError("uncollected terminal error");
      const end = Reflect.get(t, "finished_ms");
      if (Number.isSafeInteger(end) && end >= paneCreatedMs) stamp = `${paneCreatedMs}:${end}`;
    }
    return t.state === "finished";
  };
  try {
    stage = "get";
    const first = await invoke("get");
    if (handedMs === paneCreatedMs && absent(first))
      return { ok: true, stage: "verify", reason: `pane ${pane} removed; not_found` };
    if (target.removedMs === paneCreatedMs) {
      stage = "verify";
      return absent(first) ? { ok: true, stage, reason: `pane ${pane} removed; not_found` }
        : refuse("removal previously accepted; absence still unverified");
    }
    if (!finished(first)) {
      stage = "kill";
      if ((await invoke("kill")).code !== 0) return refuse("hc kill failed");
      stage = "poll";
      for (let remaining = 50; ; remaining--) {
        if (!remaining || deadline - clock.now() <= 100) return refuse("terminal still live");
        await clock.sleep(100);
        if (finished(await invoke("get"))) break;
      }
    }
    stage = "rm";
    if ((await invoke("rm")).code !== 0) {
      // Let the host retry only this exact finished incarnation. A label is not a removal receipt.
      if (!stamp || (await invoke("label")).code !== 0) return refuse("hc rm failed");
      handedMs = paneCreatedMs;
      if (!absent(await invoke("get"))) return refuse("host removal pending");
      return { ok: true, stage: "verify", reason: `pane ${pane} removed; not_found` };
    }
    stage = "verify";
    return absent(await invoke("get"))
      ? { ok: true, stage, reason: `pane ${pane} removed; not_found` }
      : refuse("expected exit 3 and not_found");
  } catch (error) {
    return refuse(error instanceof SyntaxError ? "invalid hc JSON" : error instanceof Error ? error.message : String(error));
  }
};
