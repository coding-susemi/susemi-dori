import { randomUUID } from "node:crypto";
import { counter, fields, identifier, parseEvent, sameAudience, snapshot } from "../events.mjs";
import { CongestionError, RESOURCE_POLICY } from "../resources.mjs";
import { PCM, TtsFrames } from "../pcm.mjs";
import { SpeechBoundary } from "../speech.mjs";

// This closed vocabulary is the only independent conversational speech lane.
// No free model output is a tool, approval, status claim or executable command.
const social = new Map([
  ["hello", "Hello."], ["hi", "Hello."], ["thanks", "You're welcome."],
  ["\uc548\ub155", "Hello."], ["\uc548\ub155 \ub3c4\ub9ac\uc57c", "Hello."],
  ["\uc548\ub155\ud558\uc138\uc694", "Hello."], ["\uace0\ub9c8\uc6cc", "You're welcome."],
  ["\uc751", "I'm listening."], ["\uc54c\uaca0\uc5b4", "I'm listening."],
]);
const statusQuestions = new Set(["status", "status?", "how is it going?",
  "\uc9c0\uae08 \uc5b4\ub514\uae4c\uc9c0 \ud588\uc5b4?", "\uc0c1\ud0dc \uc54c\ub824\uc918"]);
const statusText = Object.freeze({
  QUEUED: "The request is queued.",
  UNKNOWN: "The request outcome is unknown.",
  SUBMITTED: "The receiver accepted the request.",
  RUNNING: "The request is running.",
  SUCCEEDED: "The receiver reports completion.",
  FAILED: "The receiver reports failure.",
  CANCELLED: "The receiver reports cancellation. This does not confirm that effects were undone.",
});

function actionShape(action) {
  fields(action, ["actionId", "kind", "description"]);
  Object.values(action).forEach(identifier);
  if (!["install", "delete", "paid", "publish"].includes(action.kind)) {
    throw new TypeError("Unsupported consequential action");
  }
}
const sameAction = (a, b) => a.actionId === b.actionId && a.kind === b.kind &&
  a.description === b.description;

export class VoiceRouter {
  #core; #owner; #session; #body; #control; #tts; #speechBoundary; #player; #clock; #privateText; #id;
  #sequence = 0; #routes = new Map(); #turnSeen = new Map(); #receipts = new Map();
  #normal = null; #speech = []; #speechTask = null; #speaking = null; #epoch = 0;
  #actions = new Map(); #grants = new Map(); #controls = new Set(); #issues = []; #closed = false;

  // All ports and authenticated arguments are trusted host APIs, never JSON/STT fields.
  // A secret inventory/classifier is mandatory. Missing or non-true results deny speech.
  constructor({ core, owner, sessionId, normal, control, tts, player, clock, secretCheck,
    privateText, id = /** @type {() => string} */ (randomUUID), maxSpeechCharacters = 240,
    chatterDuringWork = /** @type {"mute" | "allow-classified"} */ ("mute") }) {
    fields(owner, ["id", "role"]);
    identifier(owner.id); identifier(sessionId);
    if (owner.role !== "owner" || typeof clock !== "function" || typeof secretCheck !== "function" ||
      typeof privateText !== "function") throw new TypeError("Owner, clock, secret check and private sink required");
    counter(maxSpeechCharacters, 1);
    this.#core = core; this.#owner = snapshot(owner); this.#session = sessionId;
    this.#body = normal; this.#control = control; this.#tts = tts; this.#player = player;
    this.#clock = clock; this.#privateText = privateText; this.#id = id;
    this.#speechBoundary = new SpeechBoundary({ core, sessionId, tts, secretCheck, maxSpeechCharacters, chatterDuringWork });
  }
  get queuedSpeech() { return this.#speech.length; }
  get issues() { return snapshot(this.#issues); }
  get scope() { return this.#scope(); }
  get activeRequestId() { return this.#core.activeRequestId; }
  #now() { const time = this.#clock(); counter(time); return time; }
  #open() { if (this.#closed) throw new Error("Router closed"); }
  #ownerOnly(auth, text = false) {
    if (auth?.actor?.id !== this.#owner.id || auth.actor.role !== "owner" ||
      (text && auth.source !== "owner-text-control")) {
      throw new Error(text ? "Authenticated owner text control required" : "Authenticated owner required");
    }
  }
  #event(type, requestId, content, actor = this.#owner, source = "host") {
    return { version: 1, type, source, actor, sessionId: this.#session,
      ...this.#core.generations, audience: this.#core.currentAudience, requestId,
      sequence: ++this.#sequence, time: this.#now(), content };
  }
  #scope() {
    return snapshot({ sessionId: this.#session, ...this.#core.generations,
      audience: this.#core.currentAudience });
  }
  #audible(scope) {
    return !this.#closed && this.#speechBoundary.audible(scope);
  }
  #safe(text) {
    return this.#speechBoundary.safe(text);
  }
  #private(requestId, text, reason) {
    // No transport or room sink is ever used as a substitute for the owner-only sink.
    this.#privateText(snapshot({ visibility: "private", ownerId: this.#owner.id,
      requestId, text, reason, time: this.#now() }));
  }
  #issue(code, requestId) {
    if (this.#issues.length === RESOURCE_POLICY.queueDepth) this.#issues.shift();
    this.#issues.push({ code, requestId, time: this.#now() });
    this.#private(requestId, code === "BODY_ADMISSION_REFUSED"
      ? "The body refused this request before submission." : code === "PLAYBACK_FAILED"
        ? "Speech playback failed." : code === "OUTPUT_REJECTED"
          ? "The result could not be presented." : "The request outcome is unknown.", code);
  }

  turn(input, authenticated) {
    this.#open();
    const event = parseEvent(input, authenticated);
    if (!["stt_partial", "stt_final"].includes(event.type)) throw new Error("Transcript events only");
    this.#ownerOnly(authenticated);
    const scope = this.#scope();
    if (!this.#audible(event) || event.playbackGeneration !== scope.playbackGeneration) {
      throw new Error("Stale turn or unconfirmed audience");
    }
    if (event.type === "stt_partial") return this.#core.receive(event, authenticated);
    const key = JSON.stringify([event.transportGeneration, event.requestId]);
    const seen = this.#turnSeen.get(key);
    if (seen && event.sequence <= seen.sequence) {
      if (event.sequence === seen.sequence && JSON.stringify(event) !== seen.event) {
        throw new Error("Conflicting event sequence");
      }
      return { type: "ignored" };
    }
    const text = event.content.text.trim();
    let result;
    if (statusQuestions.has(text)) {
      result = this.status(this.#core.activeRequestId);
    } else if (social.has(text)) {
      this.#enqueueSpeech(social.get(text), null, scope);
      result = { type: "conversation" };
    } else {
      // Corrections are replacement STT hypotheses until this explicit final.
      // Work, facts, approvals and ambiguous intent remain body-owned.
      // Validate the body's actual admission contract before occupying the queue.
      // A refused item must not trap later supported work at the queue head.
      try { this.#body.admit(event); }
      catch {
        this.#issue("BODY_ADMISSION_REFUSED", event.requestId);
        result = { type: "refused", requestId: event.requestId, code: "BODY_ADMISSION_REFUSED" };
      }
      if (!result) {
        result = this.#core.receive(event, authenticated);
        this.#routes.set(event.requestId, scope);
        this.#startWork();
      }
    }
    this.#turnSeen.set(key, { sequence: event.sequence, event: JSON.stringify(event) });
    return result;
  }

  #startWork() {
    if (this.#closed || this.#normal || this.#core.activeRequestId || this.#core.state !== "READY") return;
    const next = this.#core.requests.find((r) => r.state === "QUEUED");
    if (!next) return;
    // Take a scheduler lease before invoking any asynchronous port.
    let received = false;
    const task = Promise.resolve().then(() => this.#body.submitNext()).then((result) => {
      received = true;
      if (result) this.#observe(result);
    }).catch(() => {
      this.#issue(received ? "OUTPUT_REJECTED" : this.#core.request(next.requestId).deadline === null
        ? "BODY_ADMISSION_REFUSED" : "BODY_SUBMISSION_UNCONFIRMED", next.requestId);
    }).finally(() => {
      if (this.#normal === task) {
        this.#normal = null;
        if (this.#core.request(next.requestId).terminal) this.#startWork();
      }
    });
    this.#normal = task;
  }
  async drainWork() { if (this.#normal) await this.#normal; }

  async query(requestId) {
    this.#open();
    // Only this explicit reconciliation waits for the data lane; conversational
    // turns and the independent control lane remain immediately available.
    const task = (this.#normal ?? Promise.resolve()).then(async () => {
      const result = await this.#body.query(requestId);
      this.#observe(result);
      return this.#core.request(requestId);
    });
    this.#normal = task;
    try { return await task; }
    finally {
      if (this.#normal === task) { this.#normal = null; this.#startWork(); }
    }
  }
  receiveBody(input, authenticated) {
    this.#open();
    const event = parseEvent(input, authenticated);
    if (event.source !== "body") throw new Error("Authenticated body receipt required");
    const result = this.#core.receive(event, authenticated);
    this.#present(event.requestId, event.type, event.sequence, event.content);
    this.#startWork();
    return result;
  }
  #observe(result) {
    // BodyAdapter has already authenticated, correlated and reduced these events.
    // Never infer completion from its result, reason, terminal text or a model token.
    const request = this.#core.request(result.request.requestId);
    for (const event of result.events) {
      if (event.requestId !== request.requestId || event.sessionId !== request.sessionId ||
        event.generation !== request.bodyGeneration) throw new Error("Uncorrelated body result");
      if (event.type === "absent") continue;
      this.#present(request.requestId, event.type, event.seq, event);
    }
  }
  #present(requestId, type, sequence, content) {
    if (sequence <= (this.#receipts.get(requestId) ?? 0)) return;
    this.#receipts.set(requestId, sequence);
    if (!["progress", "terminal"].includes(type)) return;
    const request = this.#core.request(requestId);
    if (request.terminal && (type !== "terminal" || sequence !== request.terminal.sequence)) return;
    if (!this.#safe(content.speakableText)) return;
    const state = type === "progress" ? "RUNNING" : content.state;
    const text = statusText[state];
    if (!text) throw new Error("Unsupported receipt status");
    const scope = this.#routes.get(requestId);
    this.#private(requestId, content.speakableText, scope && this.#audible(scope)
      ? "SPEAKABLE_RESULT" : "AUDIENCE_UNCONFIRMED");
    if (scope && this.#audible(scope)) this.#enqueueSpeech(text, requestId, scope);
  }
  status(requestId) {
    this.#open();
    this.#core.expire();
    if (!requestId) return { type: "status", state: "IDLE" };
    const request = this.#core.request(requestId);
    const state = request.terminal?.content.state ?? request.state;
    const text = (request.failure === "STALE_BEFORE_SUBMISSION" && !request.terminal
      ? "The queued request was refused before submission." : statusText[state]) +
      (request.cancelRequested && !request.terminal
      ? " Cancellation was requested; it is not confirmed." : "");
    const scope = this.#routes.get(requestId);
    if (scope && this.#audible(scope)) this.#enqueueSpeech(text, requestId, scope);
    else if (this.#safe(text)) this.#private(requestId, text, "AUDIENCE_UNCONFIRMED");
    return snapshot({ type: "status", requestId, state, cancelRequested: request.cancelRequested });
  }
  tick() { this.#open(); return this.#core.expire(); }

  bargeIn(authenticated) {
    this.#open(); this.#ownerOnly(authenticated);
    const active = this.#speaking;
    this.#epoch++;
    this.#speech = [];
    this.#speaking = null;
    this.#speechTask = null;
    const stop = this.#core.interrupt();
    // Fence callbacks before calling providers. There is intentionally no body signal.
    active?.controller.abort();
    if (active) this.#tts.cancel(active.generation);
    this.#player.stop();
    return stop;
  }
  async cancel(input, authenticated) {
    this.#open(); this.#ownerOnly(authenticated, true);
    fields(input, ["targetRequestId", "controlId"]);
    Object.values(input).forEach(identifier);
    const request = this.#core.request(input.targetRequestId);
    if (request.terminal) return request;
    const event = this.#event("cancel", input.targetRequestId, { controlId: input.controlId });
    const authorized = this.#core.receive(event, { source: "host", actor: this.#owner });
    const result = await this.#control.cancel({ ...authorized, targetRequestId: input.targetRequestId });
    this.#observe(result);
    this.#startWork();
    return this.#core.request(input.targetRequestId);
  }

  registerAction(targetRequestId, action) {
    this.#open(); actionShape(action);
    const request = this.#core.request(targetRequestId);
    if (request.terminal) throw new Error("Action requires a live request");
    const key = JSON.stringify([targetRequestId, action.actionId]);
    if (this.#actions.has(key)) throw new Error("Action already registered");
    if (this.#actions.size >= RESOURCE_POLICY.queueDepth) {
      throw new CongestionError("pendingApprovals", RESOURCE_POLICY.queueDepth, this.#actions.size + 1);
    }
    this.#actions.set(key, snapshot({ targetRequestId, action, sessionId: request.sessionId,
      bodyGeneration: request.bodyGeneration }));
  }
  approve(input, authenticated) {
    this.#open(); this.#ownerOnly(authenticated, true);
    fields(input, ["targetRequestId", "controlId", "action"]);
    identifier(input.targetRequestId); identifier(input.controlId); actionShape(input.action);
    if (this.#controls.has(input.controlId)) throw new Error("Approval control replayed");
    const key = JSON.stringify([input.targetRequestId, input.action.actionId]);
    const pending = this.#actions.get(key);
    if (!pending || !sameAction(pending.action, input.action) ||
      pending.bodyGeneration !== this.#core.generations.bodyGeneration ||
      this.#core.request(input.targetRequestId).terminal) throw new Error("An exact action binding is required");
    this.#controls.add(input.controlId);
    const grant = snapshot({ ...pending, controlId: input.controlId, ownerId: this.#owner.id, time: this.#now() });
    this.#grants.set(key, grant);
    return grant;
  }
  takeApproval(targetRequestId, action) {
    this.#open(); actionShape(action);
    const key = JSON.stringify([targetRequestId, action.actionId]);
    const grant = this.#grants.get(key);
    if (!grant || !sameAction(grant.action, action) ||
      grant.bodyGeneration !== this.#core.generations.bodyGeneration ||
      this.#core.request(targetRequestId).terminal) return null;
    this.#grants.delete(key); this.#actions.delete(key);
    return grant;
  }

  #enqueueSpeech(text, requestId, scope) {
    if (!this.#safe(text) || !this.#audible(scope)) return;
    if (this.#speech.length >= RESOURCE_POLICY.queueDepth) {
      throw new CongestionError("playbackQueue", RESOURCE_POLICY.queueDepth, this.#speech.length + 1);
    }
    const playbackId = this.#id();
    if (requestId) this.#core.queuePlayback(playbackId, requestId);
    this.#speech.push({ text, requestId, playbackId, scope, generation: this.#core.generations.playbackGeneration,
      controller: new AbortController() });
    if (!this.#speechTask) {
      const epoch = this.#epoch;
      this.#speechTask = this.#play(epoch).finally(() => {
        if (epoch === this.#epoch) this.#speechTask = null;
      });
    }
  }
  #currentSpeech(item) {
    return !item.controller.signal.aborted && this.#audible(item.scope) &&
      item.generation === this.#core.generations.playbackGeneration;
  }
  #playback(item, state) {
    if (!item.requestId || !this.#currentSpeech(item)) return;
    const actor = { id: "router-player", role: "system" };
    this.#core.receive(this.#event("playback", item.requestId, { playbackId: item.playbackId, state },
      actor, "playback"), { source: "playback", actor });
  }
  async #play(epoch) {
    while (epoch === this.#epoch && this.#speech.length) {
      const item = this.#speech.shift();
      this.#speaking = item;
      if (!this.#currentSpeech(item)) { this.#speaking = null; continue; }
      const frames = new TtsFrames(this.#now());
      let playing = false, frameCount = 0, sourceBytes = 0;
      const play = async (chunks) => {
        for (const frame of chunks) {
          if (!this.#currentSpeech(item)) return false;
          if (++frameCount > RESOURCE_POLICY.pcmSecondsPerUtterance * 50) {
            throw new CongestionError("pcmSecondsPerUtterance", RESOURCE_POLICY.pcmSecondsPerUtterance, frameCount / 50);
          }
          if (!playing) { this.#playback(item, "PLAYING"); playing = true; }
          if (item.requestId) this.#core.appendPlaybackPcm(item.playbackId, frame.pcm, PCM);
          else this.#core.appendInputPcm(item.playbackId, frame.pcm, PCM, this.#owner);
          try {
            const accepted = await this.#player.write(frame, { signal: item.controller.signal,
              playbackGeneration: item.generation, scope: item.scope });
            if (accepted === false) throw new Error("Playback sink refused frame");
          } finally {
            if (!item.requestId) this.#core.releaseInputPcm(item.playbackId);
          }
        }
        return this.#currentSpeech(item);
      };
      try {
        this.#playback(item, "GENERATING");
        const status = item.requestId ? this.#speechBoundary.workStatus(item.scope, item.requestId, "en") : null;
        const options = { text: item.text, requestId: item.requestId, generation: item.generation,
          signal: item.controller.signal, onChunk: async (chunk) => {
            if (!this.#currentSpeech(item) || chunk.generation !== item.generation) return false;
            sourceBytes += chunk.pcm.byteLength;
            if (sourceBytes > RESOURCE_POLICY.pcmSecondsPerUtterance * 24_000 * 2) {
              throw new CongestionError("pcmSecondsPerUtterance", RESOURCE_POLICY.pcmSecondsPerUtterance,
                sourceBytes / (24_000 * 2));
            }
            return play(frames.push(chunk));
          } };
        if (item.requestId) await this.#speechBoundary.synthesizeStatus(options, item.scope, "en");
        else await this.#speechBoundary.synthesize(options, item.scope);
        if (this.#currentSpeech(item)) {
          await play(frames.push({ pcm: Buffer.alloc(0), sampleRate: 24_000, channels: 1, encoding: "s16le" }, true));
          if (!playing) { this.#playback(item, "PLAYING"); playing = true; }
          this.#playback(item, "FINISHED");
          if (status && frameCount > 0 && this.#currentSpeech(item)) {
            this.#speechBoundary.acknowledgeStatus(status, item.scope);
          }
        }
      } catch {
        if (this.#currentSpeech(item)) this.#playback(item, "FAILED");
        this.#issue("PLAYBACK_FAILED", item.requestId);
      } finally {
        this.#core.releaseInputPcm(item.playbackId);
        if (this.#speaking === item) this.#speaking = null;
      }
    }
  }
  async drainSpeech() { if (this.#speechTask) await this.#speechTask; }
  close() {
    if (this.#closed) return;
    this.bargeIn({ source: "host", actor: this.#owner });
    this.#closed = true;
    this.#actions.clear(); this.#grants.clear(); this.#controls.clear();
    this.#routes.clear(); this.#turnSeen.clear(); this.#receipts.clear();
    // Lifecycle owner decides when to close the session and body transport.
  }
}
