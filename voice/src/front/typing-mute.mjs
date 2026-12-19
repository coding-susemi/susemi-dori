/**
 * Scoped owner typing auto-mute with bounded completion holding (plan Todo 5).
 *
 * Accepts typing events ONLY from ownerId inside guildId (and allowedChannelIds unless
 * guildScope is true). Routine updates DROP while typing; completed/failed items HOLD up
 * to maxHeld within holdTtlMs; critical alerts, confirmations, safety/DAVE/privacy notices,
 * and explicit speak markers BYPASS. TTL expiry never loosens explicit mute or security blocks.
 */
import { REAL_CLOCK } from "./live-status.mjs";

export const MIN_QUIET_WINDOW_MS = 10_000;
export const MAX_QUIET_WINDOW_MS = 300_000;

export const TYPING_MUTE_DEFAULTS = Object.freeze({
  enabled: false,
  quietWindowMs: 90_000,
  holdTtlMs: 30_000,
  maxHeld: 4,
  guildScope: false,
});

const BYPASS_KINDS = new Set([
  "safety",
  "safety_fault",
  "dave",
  "privacy",
  "confirm",
  "blocker",
  "decision",
  "decision_required",
  "guard_refused",
  "body_paused",
  "outcome_unknown",
]);

const HOLD_KINDS = new Set(["completed", "completion_report", "failed"]);

/** Parse and freeze typing auto-mute configuration with strict range enforcement. */
export function normalizeTypingMuteConfig(input) {
  if (input === undefined || input === null || input === false) {
    return Object.freeze({ ...TYPING_MUTE_DEFAULTS, enabled: false });
  }
  if (input === true) return Object.freeze({ ...TYPING_MUTE_DEFAULTS, enabled: true });
  if (typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("typingMute config must be a boolean or object");
  }
  const quietWindowMs = input.quietWindowMs === undefined ? TYPING_MUTE_DEFAULTS.quietWindowMs : input.quietWindowMs;
  if (
    typeof quietWindowMs !== "number"
    || !Number.isFinite(quietWindowMs)
    || quietWindowMs < MIN_QUIET_WINDOW_MS
    || quietWindowMs > MAX_QUIET_WINDOW_MS
  ) {
    throw new RangeError(`quietWindowMs must be within [${MIN_QUIET_WINDOW_MS}, ${MAX_QUIET_WINDOW_MS}]`);
  }
  const holdTtlMs = input.holdTtlMs === undefined ? TYPING_MUTE_DEFAULTS.holdTtlMs : input.holdTtlMs;
  if (typeof holdTtlMs !== "number" || !Number.isFinite(holdTtlMs) || holdTtlMs <= 0) {
    throw new RangeError("holdTtlMs must be a positive finite number");
  }
  const maxHeld = input.maxHeld === undefined ? TYPING_MUTE_DEFAULTS.maxHeld : input.maxHeld;
  if (typeof maxHeld !== "number" || !Number.isInteger(maxHeld) || maxHeld < 0) {
    throw new RangeError("maxHeld must be a non-negative integer");
  }
  return Object.freeze({
    enabled: input.enabled === true,
    quietWindowMs,
    holdTtlMs,
    maxHeld,
    guildScope: input.guildScope === true,
  });
}

function toAllowedSet(allowedChannelIds) {
  const out = new Set();
  if (allowedChannelIds === undefined || allowedChannelIds === null) return out;
  if (typeof allowedChannelIds === "string" || typeof allowedChannelIds[Symbol.iterator] !== "function") {
    throw new TypeError("allowedChannelIds must be an iterable of channel ID strings");
  }
  for (const id of allowedChannelIds) {
    if (typeof id === "string" && id !== "") out.add(id);
  }
  return out;
}

/** Create a scoped owner typing auto-mute controller driven by an injected clock. */
export function createTypingAutoMute(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const clock = opts.clock === undefined ? REAL_CLOCK : opts.clock;
  if (clock === null || typeof clock?.now !== "function") {
    throw new TypeError("createTypingAutoMute needs clock.now");
  }
  const cfg = normalizeTypingMuteConfig(opts.config);
  const ownerId = typeof opts.ownerId === "string" ? opts.ownerId : "";
  const guildId = typeof opts.guildId === "string" ? opts.guildId : "";
  const allowedChannels = toAllowedSet(opts.allowedChannelIds);
  const held = [];
  let mutedUntil = null;
  let explicitMute = opts.explicitMute === true;
  let securityBlocked = opts.securityBlocked === true;

  const isTypingActive = (now) => {
    if (mutedUntil !== null && now >= mutedUntil) mutedUntil = null;
    return mutedUntil !== null;
  };

  const pruneHeld = (now) => {
    let write = 0;
    for (let i = 0; i < held.length; i += 1) {
      if (now < held[i].expiresAt) held[write++] = held[i];
    }
    held.length = write;
  };

  const noteTypingEvent = (event) => {
    const now = clock.now();
    const active = isTypingActive(now);
    if (!cfg.enabled) return { accepted: false, active: false, expiresAt: null, reason: "disabled" };
    if (event === null || typeof event !== "object") {
      return { accepted: false, active, expiresAt: mutedUntil, reason: "malformed_event" };
    }
    if (ownerId === "" || event.userId !== ownerId) {
      return { accepted: false, active, expiresAt: mutedUntil, reason: "wrong_owner" };
    }
    if (guildId === "" || event.guildId !== guildId) {
      return { accepted: false, active, expiresAt: mutedUntil, reason: "wrong_guild" };
    }
    if (!cfg.guildScope && (typeof event.channelId !== "string" || !allowedChannels.has(event.channelId))) {
      return { accepted: false, active, expiresAt: mutedUntil, reason: "wrong_channel" };
    }
    mutedUntil = now + cfg.quietWindowMs;
    return { accepted: true, active: true, expiresAt: mutedUntil, reason: "owner_typing" };
  };

  const noteOwnerSpoke = () => {
    const now = clock.now();
    mutedUntil = null;
    pruneHeld(now);
    if (explicitMute || securityBlocked) return [];
    return held.splice(0);
  };

  const evaluateOutbound = (item) => {
    const now = clock.now();
    pruneHeld(now);
    if (securityBlocked) return { decision: "DROP", reason: "security_blocked" };
    if (explicitMute) return { decision: "DROP", reason: "explicit_mute" };
    if (!cfg.enabled) return { decision: "BYPASS", reason: "disabled" };
    if (!isTypingActive(now)) return { decision: "BYPASS", reason: "not_muted" };

    const entry = item && typeof item === "object" ? item : {};
    const kind = typeof entry.kind === "string" ? entry.kind.trim().toLowerCase() : "";
    if (entry.bypassTypingMute === true) return { decision: "BYPASS", reason: "explicit_speak" };
    if (BYPASS_KINDS.has(kind)) return { decision: "BYPASS", reason: "critical_bypass" };
    if (HOLD_KINDS.has(kind)) {
      if (cfg.maxHeld === 0) return { decision: "DROP", reason: "hold_full" };
      const evicted = held.length >= cfg.maxHeld;
      if (evicted) held.shift();
      const record = { ...entry, kind, heldAt: now, expiresAt: now + cfg.holdTtlMs };
      held.push(record);
      return { decision: "HOLD", reason: "typing_hold", heldCount: held.length, expiresAt: record.expiresAt, evicted };
    }
    return { decision: "DROP", reason: "typing_muted" };
  };

  const snapshot = () => {
    const now = clock.now();
    pruneHeld(now);
    const typingActive = isTypingActive(now);
    return {
      enabled: cfg.enabled,
      typingActive,
      explicitMute,
      securityBlocked,
      muted: explicitMute || securityBlocked || typingActive,
      mutedUntil,
      heldCount: held.length,
    };
  };

  return {
    noteTypingEvent,
    noteOwnerSpoke,
    evaluateOutbound,
    setExplicitMute: (active) => { explicitMute = active === true; },
    setSecurityBlock: (active) => { securityBlocked = active === true; },
    snapshot,
  };
}
