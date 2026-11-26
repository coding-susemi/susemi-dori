#!/usr/bin/env node
// Owner listening playback for one ko-compare artifact (Todo 6).
//
// One openVoiceSendSession: a single Discord login/join, sequential session.play() calls
// with clip-scaled timeouts, and exactly one close in finally. Korean spoken labels are
// synthesized through voice/tts/index.mjs (supertonic3 F1) before the connection opens.
// The receipt is printed as JSON on stdout and written back into the artifact.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openVoiceSendSession, resolveBotToken, resolveClipTimeoutMs, verifyFfmpegBinary } from "../discord/send.mjs";
import { wavDurationMs } from "../e2e/input-wav.mjs";
import { buildPlaybackPlan, COMPARE_CHANNEL_ID, COMPARE_GUILD_ID } from "./compare-ko.mjs";

const VOICE_DIR = fileURLToPath(new URL("../", import.meta.url));
const INDEX_CLI = fileURLToPath(new URL("./index.mjs", import.meta.url));

function progress(message) {
  process.stderr.write(`${new Date().toISOString()} playback: ${message}\n`);
}

function parseArgs(argv) {
  const options = { artifact: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--artifact") {
      const value = argv[++index];
      if (!value) throw new Error("--artifact requires a value");
      options.artifact = value;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

function synthesizeLabels(plan, runDir) {
  const labels = plan.filter((item) => item.kind === "label");
  if (labels.length === 0) return;
  const labelDir = join(runDir, "labels");
  const args = [];
  for (const item of labels) args.push("--text", item.text);
  args.push("--engine", "supertonic3", "--voice-style", "F1", "--out-dir", labelDir);
  progress(`labels: synthesizing ${labels.length} clips`);
  const result = spawnSync(process.execPath, [INDEX_CLI, ...args], {
    cwd: VOICE_DIR,
    encoding: "utf8",
    timeout: 600_000,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`LABEL_SYNTH_FAILED: exit ${result.status}: ${(result.stderr ?? "").slice(-800)}`);
  }
  const doc = JSON.parse(result.stdout);
  if (!Array.isArray(doc.results) || doc.results.length !== labels.length) {
    throw new Error(`LABEL_SYNTH_FAILED: ${doc.results?.length ?? 0} results for ${labels.length} labels`);
  }
  for (const [index, item] of labels.entries()) {
    item.wavPath = resolve(doc.results[index].wavPath);
    item.durationMs = doc.results[index].durationMs;
  }
  progress(`labels: ready ${labels.length}`);
}

function createSessionLog(path) {
  const lines = [];
  const append = (message) => {
    const line = `${new Date().toISOString()} ${message}`;
    lines.push(line);
    try {
      appendFileSync(path, `${line}\n`, "utf8");
    } catch { // no-excuse-ok: catch - the in-memory receipt still records the line.
      // The log file is evidence, not the contract.
    }
  };
  return {
    line(message) {
      append(message);
      progress(message);
    },
    fail(message) {
      append(`FAIL ${message}`);
      progress(`FAIL ${message}`);
    },
    lines() {
      return lines.slice();
    },
  };
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help || !options.artifact) {
    process.stderr.write("usage: node voice/tts/compare-ko-playback.mjs --artifact <ko-compare.json>\n");
    return options.help ? 0 : 2;
  }
  const artifactPath = resolve(options.artifact);
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8"));
  const outDir = resolve(artifact.outDir ?? dirname(artifactPath));
  const runDir = resolve(artifact.runDir ?? dirname(artifactPath));
  const plan = buildPlaybackPlan(artifact);

  const ffmpeg = verifyFfmpegBinary(null);
  if (!ffmpeg.ok) {
    const receipt = {
      status: "SKIPPED_MISSING_PRECONDITION",
      usedLiveGateway: false,
      missingPrecondition: { code: ffmpeg.code, reason: ffmpeg.reason, path: ffmpeg.path },
      clips: [],
    };
    artifact.playback = receipt;
    await writeJsonAtomic(artifactPath, artifact);
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    return 0;
  }
  const token = resolveBotToken();
  if (!token.ok) {
    const receipt = {
      status: "SKIPPED_MISSING_PRECONDITION",
      usedLiveGateway: false,
      missingPrecondition: {
        code: token.code,
        reason: token.reason,
        credentialsPath: token.credentialsPath,
        env: "SUSEMI_VOICE_DISCORD_TOKEN",
      },
      clips: [],
    };
    artifact.playback = receipt;
    await writeJsonAtomic(artifactPath, artifact);
    process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
    return 0;
  }

  synthesizeLabels(plan, runDir);
  const logPath = join(outDir, `${artifact.runId ?? "ko-compare"}-send.log`);
  const log = createSessionLog(logPath);
  const clips = [];
  const startedAt = Date.now();
  let session = null;
  let sessionOpened = false;
  const onSignal = (code) => {
    void (async () => {
      try {
        await session?.close();
      } finally {
        process.exit(code);
      }
    })();
  };
  const onSigint = () => onSignal(130);
  const onSigterm = () => onSignal(143);
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  let receipt;
  const persist = async (value) => {
    artifact.playback = value;
    await writeJsonAtomic(artifactPath, artifact);
  };
  try {
    progress("session opening");
    session = await openVoiceSendSession({ token: token.token, log });
    sessionOpened = true;
    for (const [index, item] of plan.entries()) {
      const audio = await readFile(item.wavPath);
      const durationMs = wavDurationMs(audio);
      const timeoutMs = resolveClipTimeoutMs(audio);
      const playStarted = Date.now();
      const played = await session.play(audio, { timeoutMs });
      clips.push({
        order: index + 1,
        kind: item.kind,
        engine: item.kind === "sample" ? item.engine : "supertonic3",
        voiceStyle: item.kind === "sample" ? item.voiceStyle : "F1",
        sentenceId: item.kind === "sample" ? item.sentenceId : null,
        labelText: item.kind === "label" ? item.text : item.labelText,
        wavPath: item.wavPath,
        durationMs: durationMs || item.durationMs,
        timeoutMs,
        timeoutScalesWithDuration: timeoutMs >= durationMs + 30_000,
        playbackDurationMs: played?.playbackDurationMs ?? null,
        playElapsedMs: Date.now() - playStarted,
      });
      await persist({
        status: "IN_PROGRESS",
        usedLiveGateway: true,
        guildId: COMPARE_GUILD_ID,
        channelId: COMPARE_CHANNEL_ID,
        tokenSource: token.source,
        progress: { played: clips.length, total: plan.length },
        clips: clips.slice(),
        sessionLogPath: logPath,
      });
    }
    receipt = {
      status: "PASS",
      usedLiveGateway: true,
      gateway: "discord.js Client + @discordjs/voice (one login and one voice join)",
      guildId: COMPARE_GUILD_ID,
      channelId: COMPARE_CHANNEL_ID,
      tokenSource: token.source,
      singleSession: {
        loginCount: 1,
        joinCount: 1,
        closeCount: 1,
        reuse: "sequential session.play on one connection; one close in finally",
      },
      clipCount: clips.length,
      sampleClipCount: clips.filter((clip) => clip.kind === "sample").length,
      labelClipCount: clips.filter((clip) => clip.kind === "label").length,
      totalElapsedMs: Date.now() - startedAt,
      clips,
      sessionLogPath: logPath,
      sessionLogLines: log.lines().slice(-200),
    };
  } catch (error) { // no-excuse-ok: catch - the receipt records the exact failure; finally disconnects.
    receipt = {
      status: "FAILED",
      usedLiveGateway: sessionOpened,
      guildId: COMPARE_GUILD_ID,
      channelId: COMPARE_CHANNEL_ID,
      tokenSource: token.source,
      error: { code: error?.code ?? "PLAYBACK_FAILED", message: error?.message ?? String(error) },
      clipCount: clips.length,
      clips,
      sessionLogPath: logPath,
      sessionLogLines: log.lines().slice(-200),
    };
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    if (session) {
      try {
        await session.close();
      } catch (error) { // no-excuse-ok: catch - the receipt keeps the primary failure; cleanup is logged.
        log.fail(`cleanup: ${error?.code ?? "CLOSE_FAILED"}: ${error?.message ?? error}`);
        receipt.closeError = { code: error?.code ?? "CLOSE_FAILED", message: error?.message ?? String(error) };
      }
    }
  }
  artifact.playback = receipt;
  await writeJsonAtomic(artifactPath, artifact);
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
  return receipt.status === "PASS" || receipt.status === "SKIPPED_MISSING_PRECONDITION" ? 0 : 1;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}, (error) => {
  process.stderr.write(`PLAYBACK_CHILD_FAILED: ${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
