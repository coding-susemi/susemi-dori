export const EVENT_VERSION = 1;
export const SESSION_STATES = Object.freeze(["UNBOUND", "READY", "PAUSED", "CLOSED"]);
export const REQUEST_STATES = Object.freeze([
  "QUEUED", "SUBMITTED", "RUNNING", "SUCCEEDED", "FAILED", "CANCELLED", "UNKNOWN",
]);
export const PLAYBACK_STATES = Object.freeze([
  "QUEUED", "GENERATING", "PLAYING", "FINISHED", "DROPPED", "FAILED",
]);
export const TERMINAL_STATES = Object.freeze(["SUCCEEDED", "FAILED", "CANCELLED"]);

export function fields(value, required, optional = []) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => ![...required, ...optional].includes(key))) {
    throw new TypeError("Malformed fields (including forbidden owner or approval fields)");
  }
}

export function identifier(value) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError("Invalid identifier");
}

export function counter(value, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new TypeError("Invalid counter");
}

export function actor(value) {
  fields(value, ["id", "role"]);
  identifier(value.id);
  if (!["owner", "member", "body", "system"].includes(value.role)) throw new TypeError("Invalid actor");
}

export function audience(value) {
  fields(value, ["id", "members"]);
  identifier(value.id);
  if (!Array.isArray(value.members) || !value.members.length) throw new TypeError("Invalid audience");
  value.members.forEach(identifier);
  if (new Set(value.members).size !== value.members.length) throw new TypeError("Duplicate audience member");
  return { id: value.id, members: [...value.members].sort() };
}

export function sameAudience(a, b) {
  return JSON.stringify(audience(a)) === JSON.stringify(audience(b));
}

export function snapshot(value) {
  const copy = structuredClone(value);
  function freeze(item) {
    if (item && typeof item === "object") {
      Object.values(item).forEach(freeze);
      Object.freeze(item);
    }
    return item;
  }
  return freeze(copy);
}

const kinds = {
  stt_partial: ["stt", ["utteranceId", "text"]],
  stt_final: ["stt", ["utteranceId", "text"]],
  consent: ["host", ["granted"]],
  interrupt: ["host", []],
  cancel: ["host", ["controlId"]],
  accepted: ["body", []],
  progress: ["body", ["phase", "speakableText"]],
  cancel_requested: ["body", ["controlId"]],
  terminal: ["body", ["state", "speakableText"]],
  playback: ["playback", ["playbackId", "state"]],
};

// `authenticated` comes from the host adapter's verified connection, never from JSON.
// Core validation compares claims with that out-of-band identity; it does not authenticate a transport.
export function parseEvent(input, authenticated) {
  const event = typeof input === "string" ? JSON.parse(input) : input;
  fields(event, ["version", "type", "source", "actor", "audience", "sessionId",
    "bodyGeneration", "transportGeneration", "audienceGeneration", "playbackGeneration",
    "requestId", "sequence", "time", "content"]);
  if (event.version !== EVENT_VERSION) throw new TypeError("Unknown event version");
  const kind = kinds[event.type];
  if (!kind || event.source !== kind[0]) throw new TypeError("Invalid event source/type");
  actor(event.actor);
  fields(authenticated, ["source", "actor"]);
  actor(authenticated.actor);
  if (authenticated.source !== event.source ||
    authenticated.actor.id !== event.actor.id || authenticated.actor.role !== event.actor.role) {
    throw new TypeError("Actor is not host-authenticated");
  }
  const roles = event.source === "body" ? ["body"] :
    event.source === "playback" ? ["system"] : ["owner", "member"];
  if (!roles.includes(event.actor.role)) throw new TypeError("Invalid source actor");
  audience(event.audience);
  identifier(event.sessionId);
  identifier(event.bodyGeneration);
  identifier(event.requestId);
  for (const key of ["transportGeneration", "audienceGeneration", "playbackGeneration", "time"]) {
    counter(event[key]);
  }
  counter(event.sequence, 1);
  fields(event.content, kind[1]);
  const content = event.content;
  if (event.type.startsWith("stt_")) {
    identifier(content.utteranceId);
    if (typeof content.text !== "string" ||
      (event.type === "stt_final" && !content.text.trim())) throw new TypeError("Invalid transcript");
  }
  if (event.type === "consent" && typeof content.granted !== "boolean") {
    throw new TypeError("Invalid consent");
  }
  if (["cancel", "cancel_requested"].includes(event.type)) identifier(content.controlId);
  if (event.type === "progress") identifier(content.phase);
  if (["progress", "terminal"].includes(event.type) && typeof content.speakableText !== "string") {
    throw new TypeError("Invalid speakable text");
  }
  if (event.type === "terminal" && ![...TERMINAL_STATES, "UNKNOWN"].includes(content.state)) {
    throw new TypeError("Invalid terminal receipt");
  }
  if (event.type === "playback") {
    identifier(content.playbackId);
    if (!PLAYBACK_STATES.includes(content.state)) throw new TypeError("Invalid playback state");
  }
  return snapshot({ ...event, audience: audience(event.audience) });
}
