import { actor, audience, counter, fields, identifier, parseEvent, sameAudience,
  snapshot, TERMINAL_STATES } from "./events.mjs";
import { AudioBudget, CongestionError, RESOURCE_POLICY } from "./resources.mjs";

const playbackEdges = {
  QUEUED: ["GENERATING", "DROPPED", "FAILED"],
  GENERATING: ["PLAYING", "DROPPED", "FAILED"],
  PLAYING: ["FINISHED", "DROPPED", "FAILED"],
  FINISHED: [], DROPPED: [], FAILED: [],
};

export class VoiceCore {
  #clock;
  #timeout;
  #ownerId;
  #state = "UNBOUND";
  #identity = null;
  #audience = null;
  #consent = new Set();
  #requests = new Map();
  #playbacks = new Map();
  #seen = new Map();
  #active = null;
  #audio = new AudioBudget();
  #generations = { bodyGeneration: null, transportGeneration: 0,
    audienceGeneration: 0, playbackGeneration: 0 };

  // These in-process methods are host APIs. Untrusted inputs enter only through receive().
  constructor({ ownerId, clock, timeoutMs = 30_000 }) {
    identifier(ownerId);
    if (typeof clock !== "function") throw new TypeError("An injected clock is required");
    counter(timeoutMs, 1);
    this.#ownerId = ownerId;
    this.#clock = clock;
    this.#timeout = timeoutMs;
  }

  get state() { return this.#state; }
  get generations() { return snapshot(this.#generations); }
  get currentAudience() { return snapshot(this.#audience); }
  get audioBytes() { return this.#audio.bytes; }
  get activeRequestId() { return this.#active; }
  get requests() { return snapshot([...this.#requests.values()]); }
  request(id) { return snapshot(this.#request(id)); }
  playback(id) {
    const playback = this.#playbacks.get(id);
    if (!playback) throw new Error("Unknown playback");
    return snapshot(playback);
  }

  #now() {
    const value = this.#clock();
    counter(value);
    return value;
  }

  bind(identity, listeners) {
    if (this.#state !== "UNBOUND") throw new Error("Session already bound or closed");
    fields(identity, ["sessionId", "bodyGeneration"]);
    Object.values(identity).forEach(identifier);
    const nextAudience = audience(listeners);
    if (!nextAudience.members.includes(this.#ownerId)) throw new Error("Owner absent from audience");
    this.#identity = { sessionId: identity.sessionId };
    this.#generations.bodyGeneration = identity.bodyGeneration;
    this.#audience = nextAudience;
    this.#state = "PAUSED";
  }

  #bound() {
    if (["UNBOUND", "CLOSED"].includes(this.#state)) throw new Error("Session is not bound");
  }

  #owner(value) {
    actor(value);
    if (value.id !== this.#ownerId || value.role !== "owner") throw new Error("Authenticated owner required");
  }

  #ready() {
    if (this.#state !== "READY") throw new Error("Session paused: explicit audience consent required");
  }

  #current(event) {
    this.#bound();
    if (event.sessionId !== this.#identity.sessionId ||
      Object.keys(this.#generations).some((key) => event[key] !== this.#generations[key]) ||
      !sameAudience(event.audience, this.#audience)) throw new Error("Stale identity, generation or audience");
  }

  #request(id) {
    const request = this.#requests.get(id);
    if (!request) throw new Error("Unknown request");
    return request;
  }

  receive(input, authenticated) {
    const event = parseEvent(input, authenticated);
    if (event.source === "body") return this.#receipt(event);
    this.#bound();
    const key = JSON.stringify([event.source, event.actor.id, event.sessionId,
      event.bodyGeneration, event.transportGeneration, event.requestId]);
    if (this.#replayed(key, event)) return { type: "ignored" };
    this.#current(event);
    let result;
    if (event.type === "consent") {
      if (!this.#audience.members.includes(event.actor.id) ||
        (event.actor.id === this.#ownerId) !== (event.actor.role === "owner")) {
        throw new Error("Consent actor is not an audience member");
      }
      if (event.content.granted) {
        this.#consent.add(event.actor.id);
        if (this.#audience.members.every((id) => this.#consent.has(id))) this.#state = "READY";
      } else {
        this.#consent.delete(event.actor.id);
        this.#generations.audienceGeneration++;
        this.pause();
      }
      result = { type: "consent", state: this.#state };
    } else if (event.type.startsWith("stt_")) {
      this.#owner(event.actor);
      this.#ready();
      if (event.type === "stt_partial") result = { type: "partial" };
      else {
        if (this.#requests.has(event.requestId)) throw new Error("Request ID conflict");
        const queued = [...this.#requests.values()].filter((r) => r.state === "QUEUED").length;
        if (queued >= RESOURCE_POLICY.queueDepth) {
          throw new CongestionError("requestQueue", RESOURCE_POLICY.queueDepth, queued + 1);
        }
        const request = { requestId: event.requestId, utteranceId: event.content.utteranceId,
          text: event.content.text, sessionId: event.sessionId, bodyGeneration: event.bodyGeneration,
          actor: event.actor, audience: event.audience, audienceGeneration: event.audienceGeneration,
          state: "QUEUED", cancelRequested: false, deadline: null, terminal: null };
        this.#requests.set(request.requestId, request);
        this.#audio.release("input:" + request.utteranceId);
        result = snapshot(request);
      }
    } else if (event.type === "interrupt") {
      this.#owner(event.actor);
      result = this.interrupt();
    } else if (event.type === "cancel") {
      this.#owner(event.actor);
      const request = this.#request(event.requestId);
      if (this.#active !== request.requestId || TERMINAL_STATES.includes(request.state)) {
        throw new Error("Cancel requires an in-flight request");
      }
      request.cancelRequested = true;
      // The caller sends this on the separate control channel. No backend action occurs here.
      result = snapshot({ type: "cancel", requestId: request.requestId,
        sessionId: request.sessionId, bodyGeneration: request.bodyGeneration,
        controlId: event.content.controlId });
    } else if (event.type === "playback") {
      this.#ready();
      const playback = this.#playbacks.get(event.content.playbackId);
      if (!playback || playback.requestId !== event.requestId ||
        playback.playbackGeneration !== this.#generations.playbackGeneration) {
        throw new Error("Stale or uncorrelated playback");
      }
      if (!playbackEdges[playback.state].includes(event.content.state)) {
        throw new Error("Invalid playback transition");
      }
      playback.state = event.content.state;
      if (["FINISHED", "DROPPED", "FAILED"].includes(playback.state)) {
        this.#audio.release("output:" + playback.playbackId);
      }
      result = snapshot(playback);
    }
    this.#seen.set(key, { sequence: event.sequence, event: JSON.stringify(event) });
    return result;
  }

  #replayed(key, event) {
    const seen = this.#seen.get(key);
    if (!seen || event.sequence > seen.sequence) return false;
    if (event.sequence === seen.sequence && JSON.stringify(event) !== seen.event) {
      throw new Error("Conflicting event sequence");
    }
    return true;
  }

  submitNext() {
    this.#ready();
    if (this.#active) throw new CongestionError("normalInFlight", RESOURCE_POLICY.maxInFlight, 2);
    const request = [...this.#requests.values()].find((r) => r.state === "QUEUED");
    if (!request) return null;
    // A queued request cannot migrate to another body or audience.
    if (request.sessionId !== this.#identity.sessionId ||
      request.bodyGeneration !== this.#generations.bodyGeneration ||
      request.audienceGeneration !== this.#generations.audienceGeneration ||
      !sameAudience(request.audience, this.#audience)) throw new Error("Stale queued request");
    const deadline = this.#now() + this.#timeout;
    counter(deadline);
    this.#active = request.requestId;
    request.state = "UNKNOWN"; // Sending is not acceptance; never automatically retry UNKNOWN.
    request.deadline = deadline;
    return snapshot(request);
  }

  #receipt(event) {
    const request = this.#request(event.requestId);
    if (event.sessionId !== request.sessionId || event.bodyGeneration !== request.bodyGeneration ||
      event.audienceGeneration !== request.audienceGeneration ||
      !sameAudience(event.audience, request.audience)) throw new Error("Uncorrelated body receipt");
    const key = "body:" + event.requestId;
    if (this.#replayed(key, event)) return snapshot(request);
    if (request.state === "QUEUED") throw new Error("Receipt before submission");
    if (request.terminal) {
      // The receiver owns the terminal. A local cancel never implies rollback.
      if (event.type !== "terminal" || event.content.state !== request.terminal.content.state) {
        throw new Error("Receiver terminal is immutable");
      }
    } else {
      const deadline = this.#now() + this.#timeout;
      counter(deadline);
      if (event.type === "accepted") {
        if (request.state === "RUNNING") throw new Error("Accepted receipt cannot regress progress");
        request.state = "SUBMITTED";
      } else if (event.type === "progress") {
        request.state = "RUNNING";
      } else if (event.type === "cancel_requested") {
        request.cancelRequested = true;
      } else if (event.type === "terminal") {
        request.state = event.content.state;
        if (TERMINAL_STATES.includes(request.state)) {
          request.terminal = event;
          if (this.#active === request.requestId) this.#active = null;
        }
      }
      request.deadline = request.terminal ? null : deadline;
    }
    this.#seen.set(key, { sequence: event.sequence, event: JSON.stringify(event) });
    return snapshot(request);
  }

  expire() {
    if (!this.#active) return null;
    const request = this.#request(this.#active);
    if (this.#now() < request.deadline) return null;
    request.state = "UNKNOWN";
    // Uncertain custody still consumes the normal slot until an authoritative receipt resolves it.
    return snapshot(request);
  }

  queuePlayback(playbackId, requestId) {
    this.#ready();
    identifier(playbackId);
    if (this.#playbacks.has(playbackId)) throw new Error("Playback ID conflict");
    const request = this.#request(requestId);
    if (request.bodyGeneration !== this.#generations.bodyGeneration ||
      request.audienceGeneration !== this.#generations.audienceGeneration ||
      !sameAudience(request.audience, this.#audience)) throw new Error("Cross-audience or stale playback");
    const queued = [...this.#playbacks.values()].filter((p) => p.state === "QUEUED").length;
    if (queued >= RESOURCE_POLICY.queueDepth) {
      throw new CongestionError("playbackQueue", RESOURCE_POLICY.queueDepth, queued + 1);
    }
    const playback = { playbackId, requestId, playbackGeneration: this.#generations.playbackGeneration,
      state: "QUEUED" };
    this.#playbacks.set(playbackId, playback);
    return snapshot(playback);
  }

  appendInputPcm(utteranceId, pcm, format, authenticatedActor) {
    this.#owner(authenticatedActor);
    this.#ready();
    identifier(utteranceId);
    return this.#audio.append("input:" + utteranceId, pcm, format);
  }

  appendPlaybackPcm(playbackId, pcm, format) {
    this.#ready();
    const playback = this.playback(playbackId);
    if (!["GENERATING", "PLAYING"].includes(playback.state) ||
      playback.playbackGeneration !== this.#generations.playbackGeneration) {
      throw new Error("Stale or inactive playback");
    }
    return this.#audio.append("output:" + playbackId, pcm, format);
  }

  releaseInputPcm(utteranceId) { this.#audio.release("input:" + utteranceId); }

  interrupt() {
    this.#bound();
    this.#generations.playbackGeneration++;
    const dropped = [];
    for (const playback of this.#playbacks.values()) {
      if (["QUEUED", "GENERATING", "PLAYING"].includes(playback.state)) {
        playback.state = "DROPPED";
        dropped.push(playback.playbackId);
        this.#audio.release("output:" + playback.playbackId);
      }
    }
    return snapshot({ type: "stop_playback", playbackGeneration: this.#generations.playbackGeneration,
      dropped });
  }

  pause() {
    this.#bound();
    for (const request of this.#requests.values()) {
      if (request.state === "QUEUED" &&
        (request.bodyGeneration !== this.#generations.bodyGeneration ||
          request.audienceGeneration !== this.#generations.audienceGeneration)) {
        // No receiver ever took custody, so fail admission without claiming cancellation.
        request.state = "FAILED";
        request.failure = "STALE_BEFORE_SUBMISSION";
      }
    }
    const stop = this.interrupt();
    this.#audio.clear();
    this.#state = "PAUSED";
    return stop;
  }

  resume() {
    this.#bound();
    if (!this.#audience.members.every((id) => this.#consent.has(id))) {
      throw new Error("Explicit audience consent required");
    }
    this.#state = "READY";
  }

  changeAudience(listeners) {
    this.#bound();
    const next = audience(listeners);
    if (!next.members.includes(this.#ownerId)) throw new Error("Owner absent from audience");
    this.#audience = next;
    this.#generations.audienceGeneration++;
    this.#consent.clear();
    return this.pause();
  }

  reconnect() {
    this.#bound();
    this.#generations.transportGeneration++;
    this.#consent.clear();
    return this.pause();
  }

  replaceBody(bodyGeneration) {
    this.#bound();
    identifier(bodyGeneration);
    if (bodyGeneration === this.#generations.bodyGeneration) throw new Error("Body generation unchanged");
    this.#generations.bodyGeneration = bodyGeneration;
    if (this.#active) this.#request(this.#active).state = "UNKNOWN";
    return this.pause();
  }

  close() {
    if (this.#state === "CLOSED") return;
    if (this.#state !== "UNBOUND") this.pause();
    if (this.#active) this.#request(this.#active).state = "UNKNOWN";
    this.#consent.clear();
    this.#state = "CLOSED";
  }
}
