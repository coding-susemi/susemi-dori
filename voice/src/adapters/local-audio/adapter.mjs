import { randomUUID } from "node:crypto";
import { EVENT_VERSION, counter, identifier } from "../../core/events.mjs";
import { SpeechBoundary } from "../../core/speech.mjs";
import { canonicalFrame, FRAME_MS, PCM, rms, toAsr, TtsFrames } from "../../core/pcm.mjs";

// This is an admission policy, not an LLM tool router. Everything else goes to body.
const smallTalk = /^(안녕(?: 도리야)?|안녕하세요|좋은 아침이야|오늘도 반가워|고마워|응|알겠어|내 말 잘 들려)[.!?。？！]*$/u;

export class LocalAudioAdapter {
  #core; #owner; #sessionId; #stt; #chat; #tts; #player; #body; #clock; #id; #emit;
  #turn = null; #sequence = 0; #lastFrame = null; #pressed = false; #turnGeneration = 0;
  #speech;
  constructor({ core, owner, sessionId, stt, chat, tts, player, body, clock,
    secretCheck, maxSpeechCharacters = 240,
    chatterDuringWork = /** @type {"mute" | "allow-classified"} */ ("mute"),
    id = /** @type {() => string} */ (randomUUID),
    emit = /** @type {(event: object) => void} */ (() => {}),
    mode = "vad", threshold = 0.01, pauseMs = 300 }) {
    identifier(sessionId);
    if (typeof clock !== "function") throw new TypeError("An injected clock is required");
    if (!["vad", "ptt"].includes(mode)) throw new TypeError("Unknown audio control mode");
    if (!(threshold > 0 && threshold < 1)) throw new TypeError("Invalid VAD threshold");
    counter(pauseMs, FRAME_MS);
    this.mode = mode; this.threshold = threshold; this.pauseMs = pauseMs;
    this.#core = core; this.#owner = { ...owner }; this.#sessionId = sessionId;
    this.#stt = stt; this.#chat = chat; this.#tts = tts; this.#player = player;
    this.#body = body; this.#clock = clock; this.#id = id; this.#emit = emit;
    this.#speech = new SpeechBoundary({ core, sessionId, tts, secretCheck, maxSpeechCharacters, chatterDuringWork });
  }
  get turnGeneration() { return this.#turnGeneration; }
  get currentTurn() { return this.#turn?.id ?? null; }
  #now() { const value = this.#clock(); counter(value); return value; }
  #current(turn) {
    return this.#turn === turn && !turn.controller.signal.aborted && this.#core.state === "READY" &&
      Object.entries(turn.generations).every(([key, value]) => this.#core.generations[key] === value);
  }
  #event(turn, type, text) {
    return { version: EVENT_VERSION, type, source: "stt", actor: this.#owner,
      sessionId: this.#sessionId, audience: turn.audience, ...turn.generations,
      requestId: turn.requestId, sequence: ++this.#sequence, time: this.#now(),
      content: { utteranceId: turn.id, text } };
  }
  #transcript(turn, result) {
    if (!this.#current(turn) || !["CAPTURING", "FINALIZING"].includes(turn.phase)) return false;
    if (result.generation !== undefined && result.generation !== turn.generation) return false;
    if (typeof result.text !== "string") throw new TypeError("Invalid STT transcript");
    turn.text = result.text; // ASR corrections replace the hypothesis, never append it.
    const event = this.#event(turn, "stt_partial", result.text);
    this.#core.receive(event, { source: "stt", actor: this.#owner });
    this.#emit({ type: "transcript", turnId: turn.id, generation: turn.generation, ...result });
    return true;
  }
  #begin() {
    const turn = { id: this.#id(), requestId: this.#id(), generation: ++this.#turnGeneration,
      generations: this.#core.generations, audience: this.#core.currentAudience,
      controller: new AbortController(), phase: "CAPTURING", text: "",
      silenceMs: 0, paused: false, speech: false, sentence: "", outputId: this.#id() };
    this.#turn = turn;
    turn.asr = this.#stt.open({ turnId: turn.id, generation: turn.generation,
      signal: turn.controller.signal, onTranscript: (result) => this.#transcript(turn, result) });
    return turn;
  }
  async receiveFrame(input, authenticated) {
    // These flags and actor come from the authenticated transport, never STT text.
    if (authenticated.actor?.id !== this.#owner.id || authenticated.actor?.role !== "owner" ||
        authenticated.selfBot || authenticated.bot || authenticated.echo) return { dropped: "source" };
    if (this.#core.state !== "READY") return { dropped: "consent" };
    if (this.mode === "ptt" && !this.#pressed) return { dropped: "ptt" };
    const frame = canonicalFrame(input);
    if (this.#lastFrame && (frame.sequence !== this.#lastFrame.sequence + 1 ||
        frame.timestamp !== this.#lastFrame.timestamp + FRAME_MS)) throw new Error("PCM sequence/time gap");
    this.#lastFrame = { sequence: frame.sequence, timestamp: frame.timestamp };
    const voiced = rms(frame) >= this.threshold;
    if (!voiced && !this.#turn) return { dropped: "silence" };
    if (!voiced && this.#turn && this.#turn.phase !== "CAPTURING") return { dropped: "silence" };
    if (voiced && this.#turn?.phase !== "CAPTURING" && this.#turn) this.interrupt();
    const turn = this.#turn ?? this.#begin();
    if (!this.#current(turn)) return { dropped: "generation" };
    if (voiced) { turn.speech = true; turn.silenceMs = 0; turn.paused = false; }
    else turn.silenceMs += FRAME_MS;
    if (!turn.paused && turn.silenceMs >= this.pauseMs) {
      turn.paused = true;
      this.#emit({ type: "pause", turnId: turn.id, generation: turn.generation });
    }
    this.#core.appendInputPcm(turn.id, frame.pcm, PCM, this.#owner);
    await turn.asr.write(toAsr(frame));
    return { admitted: true, turnId: turn.id, sequence: frame.sequence, timestamp: frame.timestamp };
  }
  async pushToTalk(pressed, { complete = true } = {}) {
    if (this.mode !== "ptt") throw new Error("Push-to-talk is not enabled");
    if (typeof pressed !== "boolean") throw new TypeError("Invalid push-to-talk control");
    const released = this.#pressed && !pressed;
    if (!this.#pressed && pressed) this.#lastFrame = null;
    this.#pressed = pressed;
    if (released) return this.finishUtterance({ complete });
    return null;
  }
  // Only a trusted host endpoint decides completion. VAD pauses and ASR finals do not.
  async finishUtterance({ complete }) {
    if (typeof complete !== "boolean") throw new TypeError("Explicit completion required");
    const turn = this.#turn;
    if (!turn || turn.phase !== "CAPTURING") return null;
    if (!complete || !turn.speech) { this.interrupt(); return null; }
    turn.phase = "FINALIZING";
    // All supported hosts share this boundary, including direct Discord completion.
    this.#core.releaseInputPcm(turn.id);
    let result;
    try { result = await turn.asr.finish(); }
    catch (error) { if (this.#current(turn)) this.interrupt(); throw error; }
    if (!this.#current(turn) || turn.phase !== "FINALIZING") return null;
    if (result) this.#transcript(turn, result);
    if (!turn.text.trim()) { this.interrupt(); return null; }
    turn.phase = "FINALIZED";
    if (!smallTalk.test(turn.text.trim())) {
      const event = this.#event(turn, "stt_final", turn.text);
      this.#core.receive(event, { source: "stt", actor: this.#owner });
      this.#emit({ type: "delegated", turnId: turn.id, requestId: turn.requestId });
      // BodyAdapter owns transport custody and all authoritative receipts.
      return this.#body.submitNext();
    }
    turn.phase = "RESPONDING";
    // Latch authority for this whole turn before presenting any terminal. Its
    // acknowledgement may reopen the next turn, never the rest of this one.
    const scope = { sessionId: this.#sessionId, ...turn.generations, audience: turn.audience };
    turn.modelMuted = this.#speech.mutesChatter(scope);
    for (const status of this.#speech.openWorkStatuses(scope)) {
      if (!this.#current(turn) || !this.#speech.audible(scope)) return null;
      turn.status = status;
      this.#emit({ type: "status", turnId: turn.id, ...status });
      await this.#speak(turn, status.text, status);
    }
    if (!this.#current(turn)) return null;
    const onToken = async (token) => {
      if (!this.#current(turn) || turn.modelMuted || turn.phase !== "RESPONDING") return false;
      if (token.generation !== turn.generation) return false;
      if (typeof token.text !== "string") throw new TypeError("Invalid conversational token");
      this.#emit({ type: "token", turnId: turn.id, generation: turn.generation, text: token.text });
      turn.sentence += token.text;
      return true;
    };
    if (!turn.modelMuted) await this.#chat.generate({ text: turn.text, generation: turn.generation,
      signal: turn.controller.signal, onToken,
      policy: "Small talk, backchannel and turn order only. No tools, approvals or work status." });
    if (!this.#current(turn)) return null;
    // Generation completion closes token admission. Decide on the full response
    // before splitting for TTS so later attribution also suppresses earlier audio.
    turn.phase = "SPEAKING";
    const denial = turn.modelMuted ? null :
      this.#speech.completionStatus(turn.sentence, scope, turn.requestId);
    if (denial) {
      turn.modelMuted = true; // Includes COMPLETION_UNCONFIRMED for the whole turn.
      turn.status = denial;
      this.#emit({ type: "status", turnId: turn.id, requestId: turn.requestId, ...denial });
      await this.#speak(turn, denial.text, denial);
    } else if (!turn.modelMuted) {
      for (;;) {
        const boundary = /[.!?。？！](?:\s|$)/u.exec(turn.sentence);
        if (!boundary) break;
        const end = boundary.index + boundary[0].length;
        const sentence = turn.sentence.slice(0, end).trim();
        turn.sentence = turn.sentence.slice(end);
        if (sentence) await this.#speak(turn, sentence);
        if (!this.#current(turn)) return null;
      }
      if (turn.sentence.trim()) await this.#speak(turn, turn.sentence.trim());
    }
    if (!this.#current(turn)) return null;
    turn.phase = "FINISHED";
    return { conversational: true, turnId: turn.id, ...(turn.status ? { status: turn.status } : {}) };
  }
  async #speak(turn, sentence, status = null) {
    const scope = { sessionId: this.#sessionId, ...turn.generations, audience: turn.audience };
    const requestId = status?.requestId;
    if (!status && turn.modelMuted) return;
    if (!this.#current(turn) || !this.#speech.safe(sentence) || !this.#speech.audible(scope)) return;
    const receiptStatus = requestId ? this.#speech.workStatus(scope, requestId) : null;
    this.#emit({ type: "sentence", turnId: turn.id, generation: turn.generation, text: sentence });
    const frames = turn.outputFrames ??= new TtsFrames(this.#now());
    let played = false;
    const play = async (chunks) => {
      for (const frame of chunks) {
        if (!this.#current(turn) || (!status && this.#speech.mutesChatter(scope))) return;
        // Use the core's ONE session budget even for request-free conversation.
        // Reservations live only until the sink consumes a frame; no second PCM pool.
        this.#core.appendInputPcm(turn.outputId, frame.pcm, PCM, this.#owner);
        try {
          const accepted = await this.#player.write(frame, { turnId: turn.id, generation: turn.generation,
            signal: turn.controller.signal });
          if (accepted === false) throw new Error("Playback sink refused frame");
          played = true;
        }
        finally { this.#core.releaseInputPcm(turn.outputId); }
      }
    };
    const options = { text: sentence, requestId: status ? requestId : turn.requestId, generation: turn.generation,
      signal: turn.controller.signal, onChunk: async (chunk) => {
        if (!this.#current(turn) || chunk.generation !== turn.generation) return false;
        await play(frames.push(chunk));
        return this.#current(turn);
      } };
    if (status) await this.#speech.synthesizeStatus(options, scope);
    else await this.#speech.synthesize(options, scope);
    if (this.#current(turn)) await play(frames.push({ pcm: Buffer.alloc(0),
      sampleRate: 24_000, channels: 1, encoding: "s16le" }, true));
    if (receiptStatus && played && this.#current(turn)) this.#speech.acknowledgeStatus(receiptStatus, scope);
  }
  interrupt() {
    const turn = this.#turn;
    this.#turn = null; // Fence reentrant cancellation callbacks before calling any provider.
    this.#turnGeneration++;
    const stopped = this.#core.interrupt();
    if (turn) {
      turn.phase = "DISCARDED";
      turn.controller.abort();
      turn.asr.cancel();
      this.#chat.cancel(turn.generation);
      this.#tts.cancel(turn.generation);
      this.#core.releaseInputPcm(turn.id);
      this.#core.releaseInputPcm(turn.outputId);
    }
    this.#player.stop();
    this.#emit({ type: "discarded", turnId: turn?.id ?? null, generation: this.#turnGeneration });
    return stopped;
  }
  async close() {
    this.interrupt();
    await Promise.all([this.#stt.close?.(), this.#chat.close?.(), this.#tts.close?.()]);
  }
}
