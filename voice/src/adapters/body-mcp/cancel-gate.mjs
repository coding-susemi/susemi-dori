import { randomUUID } from "node:crypto";
import { CANCEL_CONFIRM, CANCEL_DECLINED, NO_RUNNING_WORK, ALREADY_FINISHED } from "../../front/phrases.mjs";

export function createVoiceCancelGate({ port, clock, ttlMs = 30000 }) {
  let current = port;
  let pending;
  let revision = 0;
  const unavailable = () => ({ disposition: "confirmation_unavailable", say: CANCEL_DECLINED });
  const replace = (next) => { revision++; pending = undefined; current = next; };
  return {
    async prepare({ turn }) {
      if (!Number.isSafeInteger(turn) || turn < 0) throw new RangeError("Expected a nonnegative integer turn");
      if (!current) return unavailable();
      const preparing = ++revision;
      pending = undefined;
      const state = await current.state();
      if (preparing !== revision) return unavailable();
      if (!state.streaming) return { disposition: "no_running_work", say: NO_RUNNING_WORK };
      if (state.turnEpoch !== turn) return { disposition: "turn_conflict", say: ALREADY_FINISHED };
      pending = { id: randomUUID(), expires: clock.now() + ttlMs };
      return { confirmationId: pending.id, turn, expiresInMs: ttlMs, say: CANCEL_CONFIRM };
    },
    commit({ confirmationId }) {
      if (!pending || confirmationId !== pending.id) return unavailable();
      const { expires } = pending;
      pending = undefined;
      return { disposition: clock.now() >= expires ? "expired" : "owner_confirmation_required", say: CANCEL_DECLINED };
    },
    setPort: replace,
    close() { replace(undefined); },
  };
}
