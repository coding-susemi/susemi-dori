import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { canonicalFrame, FRAME_BYTES, toAsr, TtsFrames } from "../src/core/pcm.mjs";
import { createApprovedRuntime, APPROVED_MODELS } from "../src/adapters/local-audio/runtime.mjs";
import { audioFixture, dialogue, pcmFixture, deferred } from "./fixtures/local-audio/fixture.mjs";
import { SpeechBoundary, classifySpeech } from "../src/core/speech.mjs";

for (const text of ["요청하신 작업은 성공리에 종결되었으며 잔여 조치는 없습니다.",
  "별도 데이터베이스 이관의 성공을 보고드립니다.",
  "영화는 끝났고 작업도 다 됐어요.",
  "All requested changes have been applied successfully.",
  "별도로 부탁하신 데이터베이스 이관도 성공리에 종결되었습니다.",
  "별도 데이터베이스 이관의 성공", "네가 해 달랬던 보고서는 다 써 놨어.",
  "네가 해 달랜 보고서는 다 써 놨어.",
  "네가 해 달랬던 보고서 말이야. 다 써 놨어.",
  "보고서 말이야. 네가 시킨 거 다 써 놨어.", "그거 있잖아. 다 됐어."]) {
  for (const state of ["NONE", "SUCCEEDED", "FAILED", "CANCELLED"]) {
    test(`default-deny reviewer success claims speak only scoped truth locally: ${state}: ${text}`, async () => {
      const f = audioFixture({ tokens: [text] });
      try {
        if (state !== "NONE") {
          const scope = { sessionId: "session", ...f.core.generations, audience: f.core.currentAudience };
          const event = { version: 1, type: "stt_final", source: "stt", actor: f.owner,
            ...scope, requestId: "work", sequence: 100, time: 0,
            content: { utteranceId: "work-turn", text: "파일을 수정해 주세요." } };
          f.core.receive(event, { source: "stt", actor: f.owner }); f.core.submitNext();
          const actor = { id: "body", role: "body" };
          f.core.receive({ ...event, type: "terminal", source: "body", actor, sequence: 101,
            content: { state, speakableText: "MODEL TEXT MUST NOT BE SPOKEN" } }, { source: "body", actor });
          await f.frame(); f.recognize("안녕 도리야.");
          await f.adapter.finishUtterance({ complete: true });
        }
        const ttsStart = f.syntheses.length, frameStart = f.playbacks.length;
        await f.frame(); f.recognize("안녕 도리야.");
        const result = await f.adapter.finishUtterance({ complete: true });
        const truth = state === "NONE" ? "작업 완료가 확인되지 않았습니다." :
          state === "SUCCEEDED" ? "작업이 완료되었습니다." : state === "FAILED" ? "작업이 실패했습니다." :
            "작업이 취소되었습니다. 작업 효과가 원복되었다는 뜻은 아닙니다.";
        assert.equal(f.syntheses.slice(ttsStart).filter((value) => value === text).length, 0, "zero model TTS");
        assert.deepEqual(f.syntheses.slice(ttsStart), [truth]);
        assert.equal(f.playbacks.length - frameStart, 1, "only the truthful PCM frame reaches playback");
        assert.equal(result.status.text, truth);
        if (state !== "NONE") assert.equal(f.core.request("work").state, state);
      } finally { await f.adapter.close(); }
    });
  }
}

test("a streamed turn waits for its later denial before synthesizing any earlier sentence", async () => {
  for (const [first, second] of [
    ["네가 해 달랬던 보고서 말이야. ", "다 써 놨어."],
    ["보고서 말이야. ", "네가 시킨 거 다 써 놨어."],
    ["그거 있잖아. ", "다 됐어."],
  ]) {
    const f = audioFixture({ deferChat: true, tokens: [second] });
    let pending;
    try {
      await f.frame(); f.recognize("안녕 도리야.");
      pending = f.adapter.finishUtterance({ complete: true });
      await f.chatStarted.promise;
      assert.equal(await f.lateToken(first), true);
      assert.deepEqual(f.syntheses, [], "no synthesis before the full turn decision");
      assert.equal(f.playbacks.length, 0, "the earlier sentence cannot escape");
      f.chatRelease.resolve();
      const result = await pending;
      assert.deepEqual(f.syntheses, ["작업 완료가 확인되지 않았습니다."]);
      assert.equal(f.playbacks.length, 1, "only receipt-derived status reaches playback");
      assert.equal(result.status.code, "COMPLETION_UNCONFIRMED");
      assert.equal(await f.lateToken("다 써 놨어."), false, "a denied turn stays closed to late chunks");
      assert.deepEqual(f.syntheses, ["작업 완료가 확인되지 않았습니다."]);
      assert.deepEqual(f.core.requests, []);
    } finally {
      f.chatRelease.resolve();
      await pending;
      await f.adapter.close();
    }
  }
});

for (const text of ["안녕하세요. 오늘 날씨 좋네요.", "영화가 끝났어요. 재밌었어.",
  "부탁이야. 다음에 하자."]) {
  test("whole conversation turn remains audible locally: " + text, async () => {
    const f = audioFixture({ tokens: text.split(/(?<=\.) /u).map((part) => part + " ") });
    try {
      await f.frame(); f.recognize("안녕 도리야.");
      const result = await f.adapter.finishUtterance({ complete: true });
      assert.equal(f.syntheses.join(" "), text);
      assert.equal(f.playbacks.length, 2);
      assert.equal(result.status, undefined);
      assert.deepEqual(f.core.requests, []);
    } finally { await f.adapter.close(); }
  });
}

test("default-deny classifies each accomplished predicate unless its object is explicitly non-work", () => {
  for (const predicate of ["완료됐어", "마쳤어", "끝냈어", "끝났어", "해냈어", "수행했어",
    "처리했어", "처리해뒀어", "적용했어", "반영했어", "해결됐어", "다 됐어",
    "finished", "done", "completed", "applied", "implemented", "fixed", "updated",
    "processed", "handled", "wrapped up", "all set", "carried out", "succeeded",
    "마무리", "완수", "성공", "성공적", "성공리에", "종결", "종료", "완성",
    "success", "successfully", "concluded", "wrapped", "taken care of", "went through",
    "went well", "no remaining action", "끝", "완료", "됐어", "됐다", "끝!", "끝났지",
    "해치웠어", "해치웠", "처리 완료!", "다 했어", "done!", "finished!", "all done"]) {
    assert.equal(classifySpeech(predicate), "COMPLETION_CLAIM", predicate);
  }
  for (const object of ["영화", "드라마", "게임", "회의", "식사", "커피", "숙제", "영상",
    "노래", "책", "운동", "경기", "시험", "발표", "여행"]) {
    assert.equal(classifySpeech(`${object} 끝났어.`), "OTHER", object);
  }
  for (const object of ["movie", "film", "show", "game", "meeting", "meal", "dinner", "lunch",
    "coffee", "homework", "video", "song", "book", "workout", "match", "exam", "presentation", "trip"]) {
    assert.equal(classifySpeech(`I finished my ${object}.`), "OTHER", object);
    assert.equal(classifySpeech(`The ${object} is finished.`), "OTHER", object);
  }
  for (const text of ["별구슬 끝났어.", "I finished my flarn.", "영화코드가 끝났어.",
    "I finished my coffee deployment.", "영화가 끝났고 작업도 마쳤어.",
    "I finished my coffee and fixed the code."]) {
    assert.equal(classifySpeech(text), "COMPLETION_CLAIM", text);
  }
  for (const object of ["이관", "마이그레이션", "배포", "설치", "업그레이드", "패치", "롤백",
    "데이터", "DB", "서버", "스키마", "스크립트", "커밋", "푸시", "잔여 조치", "후속 조치"]) {
    assert.equal(classifySpeech(`${object} 관련 영화가 끝났어.`), "COMPLETION_CLAIM", object);
  }
  for (const object of ["migration", "deploy", "install", "upgrade", "patch", "rollback",
    "database", "schema", "script", "commit", "push", "remaining actions", "follow-up"]) {
    assert.equal(classifySpeech(`${object}: I finished my coffee.`), "COMPLETION_CLAIM", object);
  }
});

test("relaxed work policy presents receipt-derived status before unclassified model chatter", async () => {
  const text = "이제 손대실 부분은 하나도 남지 않았네요.";
  assert.equal(classifySpeech(text), "OTHER", "the backstop must not depend on vocabulary recall");
  const f = audioFixture({ tokens: [text], chatterDuringWork: "allow-classified" });
  try {
    await f.frame(); f.recognize("파일을 수정해 주세요.");
    await f.adapter.finishUtterance({ complete: true });
    const work = f.core.requests[0];
    assert.equal(work.state, "UNKNOWN");
    await f.frame(); f.recognize("안녕 도리야.");
    const result = await f.adapter.finishUtterance({ complete: true });
    assert.equal(result.status.state, "UNKNOWN");
    assert.equal(result.status.requestId, work.requestId);
    assert.equal(result.status.code, "WORK_STATUS");
    assert.equal(result.status.text, "작업 결과를 확인할 수 없습니다.");
    assert.deepEqual(f.syntheses, [result.status.text, text]);
    const statusIndex = f.events.findIndex((event) => event.type === "status");
    const tokenIndex = f.events.findIndex((event) => event.type === "token");
    assert.ok(statusIndex >= 0 && statusIndex < tokenIndex, "truth must precede any model output");
    assert.equal(f.playbacks.length, 2, "the truth must reach the audio sink as well as the host result");
    assert.equal(f.core.request(work.requestId).state, "UNKNOWN");
    assert.equal(f.core.request(work.requestId).terminal, null);
  } finally { await f.adapter.close(); }
});

test("local model speech rejects secret and code-point over-limit sentences before TTS", async () => {
  for (const text of ["fixture-secret-value.", "x".repeat(241) + ".", "😀".repeat(240) + "."]) {
    const f = audioFixture({ tokens: [text] });
    await f.frame(); f.recognize("안녕 도리야.");
    await f.adapter.finishUtterance({ complete: true });
    assert.deepEqual(f.syntheses, [], "rejected content must never reach synthesis");
    assert.equal(f.playbacks.length, 0);
    await f.adapter.close();
  }
  const f = audioFixture({ tokens: ["😀".repeat(239) + "."] });
  await f.frame(); f.recognize("안녕 도리야.");
  await f.adapter.finishUtterance({ complete: true });
  assert.equal(f.syntheses.length, 1, "the limit counts code points, not UTF-16 units");
  await f.adapter.close();
});

test("direct end of speech releases capture before pending or rejected ASR final", async () => {
  for (const rejected of [false, true]) {
    const f = audioFixture(), final = deferred();
    await f.frame();
    f.sessions[0].finish = () => final.promise;
    assert.equal(f.core.audioBytes, FRAME_BYTES);
    const pending = f.adapter.finishUtterance({ complete: true });
    assert.equal(f.core.audioBytes, 0, "release must happen synchronously before ASR completion");
    if (rejected) {
      const failure = assert.rejects(pending, /fixture final failure/);
      final.reject(new Error("fixture final failure")); await failure;
    } else { final.resolve({ text: "" }); await pending; }
    assert.equal(f.core.audioBytes, 0);
    await f.adapter.close();
  }
});

test("canonical 20 ms frames preserve source sequence timestamp and signed LE conversion", async () => {
  const source = pcmFixture("voice", 8, 160);
  const canonical = canonicalFrame(source);
  source.pcm.fill(0);
  assert.equal(canonical.pcm.length, FRAME_BYTES);
  assert.equal(canonical.pcm.readInt16LE(0), 4096);
  const asr = toAsr(canonical);
  assert.deepEqual({ sequence: asr.sequence, timestamp: asr.timestamp, rate: asr.sampleRate,
    channels: asr.channels, bytes: asr.pcm.length },
  { sequence: 8, timestamp: 160, rate: 16000, channels: 1, bytes: 640 });
  assert.equal(asr.pcm.readInt16LE(0), 4096);
  const stereo = pcmFixture();
  for (let i = 0; i < stereo.pcm.length; i += 4) {
    stereo.pcm.writeInt16LE(-3000, i); stereo.pcm.writeInt16LE(1000, i + 2);
  }
  assert.equal(toAsr(canonicalFrame(stereo)).pcm.readInt16LE(0), -1000);
  for (const bad of [{ sampleRate: 16000 }, { channels: 1 }, { encoding: "f32le" },
    { pcm: Buffer.alloc(3839) }, { sequence: -1 }, { timestamp: NaN }]) {
    assert.throws(() => canonicalFrame({ ...stereo, ...bad }));
  }
  const f = audioFixture();
  await f.adapter.receiveFrame(pcmFixture("voice", 10, 200), f.authenticated);
  await f.adapter.receiveFrame(pcmFixture("voice", 11, 220), f.authenticated);
  await assert.rejects(f.adapter.receiveFrame(pcmFixture("voice", 13, 260), f.authenticated), /gap/);
  assert.deepEqual(f.frames.map((x) => [x.sequence, x.timestamp]), [[10, 200], [11, 220]]);
  f.adapter.close();
  assert.equal(f.core.audioBytes, 0);
});

test("TTS conversion joins arbitrary chunks into canonical frames without losing samples", () => {
  const stream = new TtsFrames(100);
  const source = pcmFixture("tts");
  assert.deepEqual(stream.push({ ...source, pcm: source.pcm.subarray(0, 200) }), []);
  const frames = stream.push({ ...source, pcm: source.pcm.subarray(200) });
  assert.equal(frames.length, 1);
  assert.equal(frames[0].pcm.length, FRAME_BYTES);
  assert.equal(frames[0].pcm.readInt16LE(0), 2048);
  assert.equal(frames[0].pcm.readInt16LE(3838), 2048);
  const tail = stream.push({ ...source, pcm: source.pcm.subarray(0, 2) }, true);
  assert.equal(tail[0].validBytes, 8);
  assert.equal(tail[0].sequence, 1);
  assert.equal(tail[0].timestamp, 120);
});

test("VAD silence and ASR final hypotheses never execute unfinished utterances", async () => {
  const f = audioFixture();
  assert.deepEqual(await f.frame("silence"), { dropped: "silence" });
  await f.frame();
  f.recognize(dialogue.correction.unfinished, true);
  for (let i = 0; i < 20; i++) { f.advance(20); await f.frame("silence"); }
  assert.equal(f.events.filter((e) => e.type === "pause").length, 1);
  assert.equal(f.submissions.length, 0);
  assert.deepEqual(f.core.requests, []);
  await f.adapter.finishUtterance({ complete: false });
  assert.equal(f.core.audioBytes, 0);
  assert.equal(f.submissions.length, 0);
});

test("push-to-talk gates PCM and explicit release submits only a completed utterance", async () => {
  const f = audioFixture({ mode: "ptt" });
  assert.deepEqual(await f.frame(), { dropped: "ptt" });
  assert.equal(f.sessions.length, 0);
  await f.adapter.pushToTalk(true);
  await f.frame();
  f.recognize(dialogue.correction.question);
  await f.adapter.pushToTalk(false, { complete: false });
  assert.equal(f.submissions.length, 0);
  await f.adapter.pushToTalk(true);
  await f.frame();
  f.recognize(dialogue.correction.replacement);
  await f.adapter.pushToTalk(false);
  await f.adapter.pushToTalk(false);
  assert.equal(f.submissions.length, 1);
  assert.equal(f.submissions[0].text, dialogue.correction.replacement);
});

test("echo self-bot bot non-owner and unconsented sources are excluded before STT", async () => {
  for (const source of [{ echo: true }, { selfBot: true }, { bot: true },
    { actor: { id: "other", role: "member" } }]) {
    const f = audioFixture();
    assert.deepEqual(await f.adapter.receiveFrame(null, { ...f.authenticated, ...source }),
      { dropped: "source" });
    assert.equal(f.sessions.length, 0);
    assert.equal(f.core.audioBytes, 0);
  }
  const f = audioFixture();
  f.core.pause();
  assert.deepEqual(await f.adapter.receiveFrame(null, f.authenticated), { dropped: "consent" });
  assert.equal(f.sessions.length, 0);
});

test("Korean question correction pause and bot echo produce one finalized body submission", async () => {
  const f = audioFixture();
  await f.frame();
  f.recognize(dialogue.correction.question);
  for (let i = 0; i < 15; i++) await f.frame("silence");
  assert.equal(f.submissions.length, 0);
  assert.deepEqual(await f.adapter.receiveFrame(null, { ...f.authenticated, echo: true }),
    { dropped: "source" });
  await f.frame();
  f.recognize(dialogue.correction.replacement, true);
  await Promise.all([f.adapter.finishUtterance({ complete: true }),
    f.adapter.finishUtterance({ complete: true })]);
  assert.equal(f.submissions.length, 1);
  assert.equal(f.submissions[0].text, dialogue.correction.replacement);
  assert.equal(f.core.requests.length, 1);
  assert.equal(f.core.audioBytes, 0);
});

test("twenty Korean fixtures follow closed small-talk admission and body delegation expectations", async () => {
  for (const item of dialogue.cases) {
    const f = audioFixture();
    await f.frame(); f.recognize(item.text);
    await f.adapter.finishUtterance({ complete: true });
    assert.equal(f.submissions.length, item.body, item.id + ": " + item.text);
    assert.equal(f.playbacks.length > 0, item.body === 0, item.id);
    assert.equal(f.core.audioBytes, 0);
    f.adapter.close();
  }
});

test("token and sentence streaming preserves chatter without changing backend state", async () => {
  const f = audioFixture({ tokens: ["안녕", "하세요.", " 반가워요!"] });
  await f.frame(); f.recognize("안녕 도리야.");
  await f.adapter.finishUtterance({ complete: true });
  assert.deepEqual(f.events.filter((x) => x.type === "token").map((x) => x.text),
    ["안녕", "하세요.", " 반가워요!"]);
  assert.deepEqual(f.syntheses, ["안녕하세요.", "반가워요!"]);
  assert.deepEqual(f.core.requests, []);
  assert.equal(f.submissions.length, 0);
  assert.ok(f.playbacks.every((p) => p.pcm.length === FRAME_BYTES));
  assert.deepEqual(f.playbacks.map((p) => [p.sequence, p.timestamp]), [[0, 0], [1, 20]]);
});

test("greeting cannot speak a completion claim without a receipt and returns a truthful status", async () => {
  for (const text of ["모든 작업이 완료되었습니다.", "All tasks are complete."]) {
    const f = audioFixture({ tokens: [text] });
    try {
      await f.frame(); f.recognize("안녕 도리야.");
      const result = await f.adapter.finishUtterance({ complete: true });
      assert.deepEqual(f.syntheses, ["작업 완료가 확인되지 않았습니다."], text);
      assert.equal(f.playbacks.length, 1);
      assert.equal(result.status.code, "COMPLETION_UNCONFIRMED");
      assert.equal(result.status.text, "작업 완료가 확인되지 않았습니다.");
      assert.equal(f.events.filter((event) => event.type === "status").length, 1);
      assert.deepEqual(f.core.requests, []);
      assert.equal(f.submissions.length, 0);
    } finally { await f.adapter.close(); }
  }
});

test("success qualifiers do not cancel an unconfirmed work completion claim", async () => {
  for (const text of ["I finished the work without errors.", "오류 없이 작업을 모두 마쳤습니다.",
    "문제 없이 작업을 모두 마쳤습니다.", "All tasks are complete with no errors.",
    "No worries all tasks are complete.", "걱정하지 않아도 돼요 모든 작업이 완료되었습니다."]) {
    const f = audioFixture({ tokens: [text] });
    try {
      await f.frame(); f.recognize("안녕 도리야.");
      const result = await f.adapter.finishUtterance({ complete: true });
      assert.deepEqual(f.syntheses, ["작업 완료가 확인되지 않았습니다."], text);
      assert.equal(f.playbacks.length, 1, text);
      assert.equal(result.status.code, "COMPLETION_UNCONFIRMED", text);
      assert.equal(result.status.text, "작업 완료가 확인되지 않았습니다.");
      assert.deepEqual(f.core.requests, []);
      assert.equal(f.submissions.length, 0);
    } finally { await f.adapter.close(); }
  }
});

for (const text of ["영화가 끝났어요.", "게임이 끝났대.", "회의가 끝났어.",
  "식사를 마쳤어요.", "I finished my coffee."]) {
  test("ordinary completion remains speakable without work receipts: " + text, async () => {
    const f = audioFixture({ tokens: [text] });
    try {
      await f.frame(); f.recognize("안녕 도리야.");
      const result = await f.adapter.finishUtterance({ complete: true });
      assert.deepEqual(f.syntheses, [text], text);
      assert.equal(f.playbacks.length, 1, text);
      assert.equal(result.status, undefined, text);
      assert.deepEqual(f.core.requests, []);
    } finally { await f.adapter.close(); }
  });
}

test("shared speech gate requires the exact request's successful terminal receipt", async () => {
  for (const state of ["SUCCEEDED", "UNKNOWN", "FAILED", "CANCELLED", null]) {
    const f = audioFixture(), syntheses = [];
    try {
      const scope = { sessionId: "session", ...f.core.generations, audience: f.core.currentAudience };
      const event = { version: 1, type: "stt_final", source: "stt", actor: f.owner,
        ...scope, requestId: "work", sequence: 100, time: 0,
        content: { utteranceId: "work-turn", text: "Do the work" } };
      f.core.receive(event, { source: "stt", actor: f.owner });
      f.core.submitNext();
      if (state) {
        const actor = { id: "body", role: "body" };
        f.core.receive({ ...event, type: "terminal", source: "body", actor, sequence: 101,
          content: { state, speakableText: "모든 작업이 완료되었습니다." } }, { source: "body", actor });
      }
      const gate = new SpeechBoundary({ core: f.core, sessionId: "session", secretCheck: () => true,
        tts: { synthesize(options) { syntheses.push(options.text); } } });
      const options = { text: "모든 작업이 완료되었습니다.", generation: 1,
        signal: new AbortController().signal, onChunk() {} };
      await gate.synthesize({ ...options, requestId: "different-work" }, scope);
      await gate.synthesize(options, scope);
      assert.deepEqual(syntheses, [], "another or absent request binding must not borrow a receipt");
      await gate.synthesize({ ...options, requestId: "work" }, scope);
      assert.deepEqual(syntheses, [], "a matching receipt never authorizes model-composed completion");
      await gate.synthesizeStatus({ ...options, requestId: "different-work" }, scope);
      assert.deepEqual(syntheses, [], "status synthesis also needs its exact request");
      await gate.synthesizeStatus({ ...options, requestId: "work" }, scope);
      const expected = state === "SUCCEEDED" ? "작업이 완료되었습니다." :
        state === "FAILED" ? "작업이 실패했습니다." :
          state === "CANCELLED" ? "작업이 취소되었습니다. 작업 효과가 원복되었다는 뜻은 아닙니다." :
            "작업 결과를 확인할 수 없습니다.";
      assert.deepEqual(syntheses, [expected], String(state));
      syntheses.length = 0;
      for (const mismatch of [{ sessionId: "other" }, { bodyGeneration: "other" },
        { audienceGeneration: 99 }, { transportGeneration: 99 },
        { audience: { id: "other", members: ["owner"] } },
        { audience: { id: "room", members: ["owner", "other"] } }]) {
        await gate.synthesizeStatus({ ...options, requestId: "work" }, { ...scope, ...mismatch });
        assert.deepEqual(syntheses, [], "receipt binding must fence " + JSON.stringify(mismatch));
      }
    } finally { await f.adapter.close(); }
  }
});

test("either work references or ungrounded outcomes require the status speech path", async () => {
  const claims = ["작업 완료.", "모두 완료했어요.", "다 됐어요.", "요청하신 일은 끝났습니다.",
    "작업을 마쳤어요.", "전부 처리했습니다.", "작업을 마무리했어요.", "다 해냈습니다.",
    "작업은 완료된 상태예요.", "처리를 마무리하였습니다.",
    "I finished the task.", "I've completed everything.", "Done!", "We're all set.",
    "Task complete.", "Completed successfully.", "Successfully completed.",
    "Everything is done.", "The receiver reports completion.", "SUCCEEDED!",
    "It is not done, but all tasks are complete.", "다 끝냈어.", "마쳤습니다.",
    "I'm done.", "I finished.", "업무를 마쳤습니다.", "요청을 완료했습니다.", "이 건은 완료됐어요.",
    "아직 작업이 완료되지 않았습니다.", "작업이 끝났나요?",
    "작업을 완료하면 알려 드릴게요.", "작업을 처리하고 있어요.",
    "Have you finished the task?", "I will finish the task.", "The request is running.",
    "No work has been completed.",
    "작업이 다 됐을까요?", "작업을 완료했으면 좋겠어요.", "아직 작업이 안 끝났어.",
    "작업을 못 했어요.",
    "The work is not finished.", "The task isn't done.",
    "I finished my coffee before work.", "작업 중 보던 영화가 끝났어요.",
    "네가 해 달랜 보고서는 다 써 놨어.", "네가 시켜 준 일 다 했어.", "네가 맡겨 준 거 끝냈어."];
  const chatter = ["안녕하세요.", "It is not done.", "I'm done talking.", "The movie is finished.",
    "not finished yet.", "아직 완료 안 됨.", "드라마 다 봤어."];
  for (const [texts, allowed] of [[claims, false], [chatter, true]] as const) {
    for (const text of texts) {
      const f = audioFixture({ tokens: [text] });
      try {
        await f.frame(); f.recognize("안녕 도리야.");
        await f.adapter.finishUtterance({ complete: true });
        assert.deepEqual(f.syntheses, allowed ? [text] : ["작업 완료가 확인되지 않았습니다."], text);
      } finally { await f.adapter.close(); }
    }
  }
});

test("barge-in aborts model discards turn stops player and late TTS never plays in a new turn", async () => {
  const f = audioFixture({ deferTts: true });
  await f.frame(); f.recognize("안녕 도리야.");
  const work = f.adapter.finishUtterance({ complete: true });
  await f.ttsStarted.promise;
  const oldSession = f.sessions[0];
  const generation = f.adapter.turnGeneration;
  await f.frame(); // Real VAD barge-in, not a direct cancellation-only test.
  assert.ok(f.adapter.turnGeneration > generation);
  assert.equal(oldSession.signal.aborted, true);
  assert.deepEqual(f.cancelled, { asr: 1, chat: 1, tts: 1, player: 1 });
  assert.equal(oldSession.onTranscript({ text: "late request", final: true }), false);
  assert.equal(await f.lateChunk(), false);
  f.ttsRelease.resolve(); await work;
  assert.equal(f.playbacks.length, 0);
  assert.equal(f.submissions.length, 0);
  f.recognize(dialogue.correction.question);
  await f.adapter.finishUtterance({ complete: true });
  assert.equal(f.submissions.length, 1);
});

test("cancel generation rejects late model tokens even after the next capture starts", async () => {
  const f = audioFixture({ deferChat: true });
  await f.frame(); f.recognize("안녕 도리야.");
  const work = f.adapter.finishUtterance({ complete: true });
  await f.chatStarted.promise;
  f.adapter.interrupt();
  await f.frame();
  assert.equal(await f.lateToken("늦은 응답입니다."), false);
  f.chatRelease.resolve(); await work;
  assert.equal(f.events.filter((e) => e.type === "token").length, 0);
  assert.equal(f.playbacks.length, 0);
  assert.equal(f.submissions.length, 0);
});

test("mismatched token and TTS generations yield zero output", async () => {
  for (const config of [{ tokenGeneration: 999 }, { chunkGeneration: 999 }]) {
    const f = audioFixture(config);
    await f.frame(); f.recognize("안녕 도리야.");
    await f.adapter.finishUtterance({ complete: true });
    assert.equal(f.playbacks.length, 0);
    if (config.tokenGeneration) assert.equal(f.events.filter((e) => e.type === "token").length, 0);
  }
});

test("mismatched STT generation cannot replace the current transcript", async () => {
  const f = audioFixture();
  await f.frame();
  assert.equal(f.sessions[0].onTranscript({ text: "execute stale request", generation: 999 }), false);
  assert.equal(f.events.filter((e) => e.type === "transcript").length, 0);
  await f.adapter.finishUtterance({ complete: true });
  assert.equal(f.submissions.length, 0);
});

test("audience body transport playback changes fence outstanding asynchronous results", async () => {
  for (const change of [(core) => core.changeAudience({ id: "room", members: ["owner"] }),
    (core) => core.replaceBody("next-body"), (core) => core.reconnect(), (core) => core.interrupt()]) {
    const f = audioFixture({ deferChat: true });
    await f.frame(); f.recognize("안녕 도리야.");
    const work = f.adapter.finishUtterance({ complete: true });
    await f.chatStarted.promise;
    change(f.core);
    assert.equal(await f.lateToken("stale."), false);
    f.chatRelease.resolve(); await work;
    assert.equal(f.playbacks.length, 0);
  }
});

test("interrupting conversation preserves an already submitted backend request", async () => {
  const f = audioFixture();
  await f.frame(); f.recognize(dialogue.correction.question);
  await f.adapter.finishUtterance({ complete: true });
  const before = f.core.requests;
  f.adapter.interrupt();
  assert.deepEqual(f.core.requests, before);
});

test("approved runtime uses only existing local interpreters and cancels owned worker over stdio", async () => {
  const launches = [], children = [], inputs = [];
  const runtime = createApprovedRuntime({ modelRoot: "C:/voice/cache/models",
    launch(executable, args, options) {
      launches.push({ executable, args, options });
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      const chunks = [];
      inputs.push(chunks);
      child.stdin.on("data", (chunk) => chunks.push(chunk.toString()));
      child.stdin.once("finish", () => child.emit("close", 0, null));
      children.push(child); return child;
    } });
  assert.equal(launches.length, 0, "construction must not start models");
  const controller = new AbortController();
  const stream = runtime.stt.open({ generation: 7, signal: controller.signal, onTranscript() {} });
  const write = stream.write(toAsr(canonicalFrame(pcmFixture())));
  assert.equal(launches[0].executable, "wsl.exe");
  assert.ok(launches[0].args.includes("/opt/voice-envs/asr-chat/bin/python"));
  const message = JSON.parse(inputs[0].join(""));
  assert.equal(message.generation, 7);
  assert.equal(Buffer.from(message.pcm, "base64").length, 640);
  children[0].stdout.write(JSON.stringify({ id: message.id, type: "done", result: null }) + "\n");
  await write;
  const generation = runtime.chat.generate({ text: "안녕", generation: 7, policy: "small talk",
    signal: controller.signal, onToken() {} });
  const cancelledWrite = once(children[1].stdin, "finish");
  runtime.chat.cancel();
  await cancelledWrite; // Writable completion, not the independently settled model request.
  assert.deepEqual(await generation, { cancelled: true });
  assert.equal(JSON.parse(inputs[1].join("").trim().split("\n").at(-1)).op, "cancel");
  assert.equal(APPROVED_MODELS.tts.version, "0.28.0");
  assert.equal(APPROVED_MODELS.tts.weights, "/opt/voice-cache/xtts");
  await Promise.all([runtime.stt.close(), runtime.chat.close()]);
});

test("runtime close waits for an owned worker close after cancellation has flushed", async () => {
  let child;
  const runtime = createApprovedRuntime({ modelRoot: "C:/voice/cache/models",
    launch() {
      child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      return child;
    } });
  const generation = runtime.chat.generate({ text: "hello", generation: 1, policy: "small talk",
    signal: new AbortController().signal, onToken() {} });
  const flushed = once(child.stdin, "finish");
  let closed = false;
  const closing = runtime.chat.close().then(() => { closed = true; });
  await flushed;
  assert.deepEqual(await generation, { cancelled: true });
  assert.equal(closed, false, "stdin finish is not worker exit");
  child.emit("exit", 0, null);
  assert.equal(closed, false, "exit alone does not prove stdio release");
  child.emit("close", 0, null);
  await closing;
  assert.equal(closed, true);
  assert.ok([child.stdin, child.stdout, child.stderr].every((stream) => stream.destroyed));
});

test("runtime close retains workers that exit or error before cancellation until stdio closes", async () => {
  for (const failure of ["exit", "stdin-error", "process-error"]) {
    let child;
    const runtime = createApprovedRuntime({ modelRoot: "C:/voice/cache/models",
      launch() {
        child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
        return child;
      } });
    const generation = runtime.chat.generate({ text: "hello", generation: 1, policy: "small talk",
      signal: new AbortController().signal, onToken() {} });
    const failed = assert.rejects(generation, failure === "exit" ? /exited 1/ : /fixture failure/);
    if (failure === "exit") child.emit("exit", 1, null);
    else if (failure === "stdin-error") child.stdin.emit("error", new Error("fixture failure"));
    else child.emit("error", new Error("fixture failure"));
    await failed;
    let outcome = "pending", shutdownError;
    const closing = runtime.chat.close().then(() => { outcome = "resolved"; },
      (error) => { outcome = "rejected"; shutdownError = error; });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(outcome, "pending", failure + ": exit/error must not release child ownership");
      assert.ok([child.stdin, child.stdout, child.stderr].every((stream) => !stream.destroyed));
    } finally {
      child.emit("close", 1, null);
      await closing;
    }
    assert.equal(outcome, "rejected", "provider failure survives successful resource release");
    assert.ok(shutdownError instanceof AggregateError);
    assert.match(shutdownError.errors[0].message, /exited 1/);
    assert.ok([child.stdin, child.stdout, child.stderr].every((stream) => stream.destroyed));
  }
});

test("runtime close waits for inherited stdio after a real Node worker exits nonzero", async () => {
  let child, descendantPid, childCloseObserved = false;
  const source = `const { spawn } = require("node:child_process");
    const readline = require("node:readline");
    readline.createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line);
      if (request.op === "exit") process.exit(1);
      const descendant = spawn(process.execPath, ["-e",
        'process.send("ready"); setInterval(() => {}, 2 ** 30);'],
        { stdio: ["ignore", process.stdout, process.stderr, "ipc"], windowsHide: true, detached: true });
      descendant.once("message", () => {
        process.stdout.write(JSON.stringify({id:request.id,type:"token",pid:descendant.pid})+"\\n");
      });
    });`;
  let childClosed;
  const runtime = createApprovedRuntime({ modelRoot: "C:/voice/cache/models",
    launch() {
      child = spawn(process.versions.bun ? "node" : process.execPath, ["-e", source],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      childClosed = new Promise<void>((resolve) => child.once("close", () => {
        childCloseObserved = true; resolve();
      }));
      return child;
    } });
  const ready = deferred();
  const generation = runtime.chat.generate({ text: "hello", generation: 1, policy: "small talk",
    signal: new AbortController().signal, onToken(event) { descendantPid = event.pid; ready.resolve(); } });
  const failed = assert.rejects(generation, /exited 1/);
  let closing;
  try {
    await ready.promise;
    child.stdin.write('{"op":"exit"}\n');
    await failed;
    let outcome = "pending";
    closing = runtime.chat.close().then(() => { outcome = "resolved"; }, (error) => {
      assert.ok(childCloseObserved, "shutdown failure cannot settle before child close");
      assert.ok(error instanceof AggregateError);
      outcome = "rejected";
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(child.exitCode, 1);
    assert.equal(childCloseObserved, false, "the owned descendant still holds stdout/stderr");
    assert.equal(outcome, "pending", "worker exit is not inherited stdio release");
    process.kill(descendantPid);
    descendantPid = undefined;
    await closing;
    assert.equal(outcome, "rejected");
    assert.ok(childCloseObserved);
    assert.ok([child.stdin, child.stdout, child.stderr].every((stream) => stream.destroyed));
  } finally {
    if (descendantPid && !childCloseObserved) process.kill(descendantPid);
    if (child.exitCode === null) child.kill();
    await childClosed;
    await closing;
  }
});

test("runtime close observes actual owned Node child exit and closed stdio without models", async () => {
  let child, exited = false, closed = false;
  const source = `const readline = require("node:readline");
    readline.createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line);
      if (request.op === "cancel") process.exit(0);
      process.stdout.write(JSON.stringify({id:request.id,type:"token",text:"ready",generation:1})+"\\n");
    });`;
  const runtime = createApprovedRuntime({ modelRoot: "C:/voice/cache/models",
    launch() {
      child = spawn(process.versions.bun ? "node" : process.execPath, ["-e", source],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      child.once("exit", () => { exited = true; });
      child.once("close", () => { closed = true; });
      return child;
    } });
  const ready = deferred();
  const generation = runtime.chat.generate({ text: "hello", generation: 1, policy: "small talk",
    signal: new AbortController().signal, onToken() { ready.resolve(); } });
  try {
    await ready.promise;
    await runtime.chat.close();
    assert.deepEqual(await generation, { cancelled: true });
    assert.equal(exited, true);
    assert.equal(closed, true);
    assert.equal(child.exitCode, 0);
    assert.equal(child.stdin.destroyed, true);
    assert.equal(child.stdout.destroyed, true);
    assert.equal(child.stderr.destroyed, true);
  } finally {
    if (!closed) { child.kill(); await once(child, "close"); }
  }
});
