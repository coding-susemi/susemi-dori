// Contract tests for the aiortc WebRTC sidecar (plan Todo 3). Two local aiortc peers negotiate
// ICE-gathered SDP over loopback: the real sidecar (rtc-peer.py) and a scripted "model" peer.
// No network, no OpenAI call, no Discord token: the sidecar is spawned with poisoned secret env
// values and must report them absent. Every child is closed or killed and its pid checked dead.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { FRAME_BYTES } from "../src/core/pcm.mjs";
import {
  DEFAULT_OPEN_TIMEOUT_MS,
  DEFAULT_TURN_SILENCE_MS,
  RTC_STAGES,
  RtcError,
  spawnRtcPeer,
} from "../src/adapters/codex-live/rtc-client.mjs";

const VOICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PEER_SCRIPT = join(VOICE_ROOT, "src", "adapters", "codex-live", "rtc-peer.py");
const PYTHON = process.env.TALK_WEBRTC_PYTHON ?? (process.platform === "win32"
  ? join(VOICE_ROOT, ".venv-webrtc", "Scripts", "python.exe")
  : join(VOICE_ROOT, ".venv-webrtc", "bin", "python"));
const SAMPLE_RATE = 48_000;
const SAMPLES = 960;
// Control acks take longer than the client's 5 s default when four aiortc suites share the box.
// The tests pass this explicit bound per call: no retries, no sleeps, and the event waits below
// stay event-driven.
// Wall-clock bound only: the ack assertion is "the ack arrives". Under the canonical
// `node --test voice/test/codex-live*.test.mjs` the codex-live suites run in parallel
// (eight files, 29 suites) and each spawns python aiortc sidecars, so control acks that
// take milliseconds alone can be starved past 15 s during the startup storm (observed:
// 5000 ms bound -> flake, 15000 ms -> still timed out in two full-suite runs while passing
// in isolation). 60 s keeps the wait bounded without encoding machine load into the pass
// criterion.
const CONTROL_ACK_TIMEOUT_MS = 60_000;
const spawnedPids = new Set();

const REMOTE_PEER_SOURCE = String.raw`
import asyncio, fractions, json, math, os, sys, threading
import av, numpy as np
from aiortc import RTCPeerConnection, RTCConfiguration, RTCSessionDescription, MediaStreamTrack
from aiortc.mediastreams import MediaStreamError

SAMPLE_RATE = 48000
SAMPLES = 960
FRAME_BYTES = 3840

def emit(message):
    print(json.dumps(message), flush=True)

class ToneTrack(MediaStreamTrack):
    kind = "audio"
    def __init__(self):
        super().__init__()
        self._deadline = None
        self._timestamp = 0
        self._tone_until = None
        self._freq = 880.0
        self._amp = 0.0
    def play(self, ms, freq, amp):
        self._tone_until = asyncio.get_running_loop().time() + ms / 1000.0
        self._freq = float(freq)
        self._amp = float(amp)
    def silence(self):
        self._tone_until = None
    async def recv(self):
        loop = asyncio.get_running_loop()
        now = loop.time()
        if self._deadline is None:
            self._deadline = now
        if now - self._deadline > 0.1:
            self._deadline = now  # never burst-catch-up after a stall; the stream is live
        wait = self._deadline - now
        if wait > 0:
            await asyncio.sleep(wait)
        self._deadline += 0.020
        if self._tone_until is not None and now < self._tone_until:
            x = (np.sin(2 * math.pi * self._freq * np.arange(SAMPLES) / SAMPLE_RATE) * self._amp * 32767).astype("<i2")
            pcm = np.repeat(x, 2).tobytes()
        else:
            pcm = bytes(FRAME_BYTES)
        frame = av.AudioFrame(format="s16", layout="stereo", samples=SAMPLES)
        frame.planes[0].update(pcm)
        frame.sample_rate = SAMPLE_RATE
        frame.pts = self._timestamp
        frame.time_base = fractions.Fraction(1, SAMPLE_RATE)
        self._timestamp += SAMPLES
        return frame

async def main():
    loop = asyncio.get_running_loop()
    t0 = loop.time()
    pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    track = ToneTrack()
    pc.addTrack(track)
    frames = []
    messages = []
    state = {"channel": None}

    def on_message(message):
        text = message if isinstance(message, str) else message.decode("utf-8", "replace")
        messages.append(text)
        emit({"type": "dc_message", "data": text})

    @pc.on("datachannel")
    def on_datachannel(channel):
        state["channel"] = channel
        channel.on("message", on_message)
        channel.on("close", lambda: emit({"type": "channel", "state": "closed"}))
        if channel.readyState == "open":
            emit({"type": "channel", "state": "open"})
        else:
            channel.on("open", lambda: emit({"type": "channel", "state": "open"}))

    @pc.on("track")
    def on_track(remote):
        async def consume():
            try:
                while True:
                    frame = await remote.recv()
                    array = frame.to_ndarray()
                    if array.ndim == 2 and array.shape[0] == 2 and frame.format.is_planar:
                        array = array.T
                    samples = array.astype(np.float64) / 32768.0
                    rms = float(np.sqrt((samples ** 2).mean()))
                    frames.append({"i": len(frames), "rms": round(rms, 4), "bytes": int(array.size * array.itemsize),
                                   "samples": int(frame.samples), "rate": int(frame.sample_rate),
                                   "layout": frame.layout.name, "t": round(loop.time() - t0, 3)})
                    emit({"type": "frame", **frames[-1]})
            except MediaStreamError:
                return
            except Exception as error:
                emit({"type": "log", "message": "media consumer stopped: " + type(error).__name__ + ": " + str(error)})
                return
        asyncio.create_task(consume())

    pc.on("connectionstatechange", lambda: emit({"type": "state", "state": pc.connectionState}))

    commands = asyncio.Queue()
    def read_commands():
        buffer = b""
        while True:
            chunk = os.read(sys.stdin.fileno(), 65536)
            if not chunk:
                break
            buffer += chunk
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                line = line.strip()
                if line:
                    loop.call_soon_threadsafe(commands.put_nowait, json.loads(line.decode("utf-8")))
        loop.call_soon_threadsafe(commands.put_nowait, None)

    threading.Thread(target=read_commands, daemon=True).start()
    emit({"type": "ready"})
    while True:
        command = await commands.get()
        if command is None:
            break
        rid = command.get("rid")
        try:
            name = command.get("cmd")
            if name == "offer":
                await pc.setRemoteDescription(RTCSessionDescription(sdp=command["sdp"], type="offer"))
                answer = await pc.createAnswer()
                await pc.setLocalDescription(answer)
                deadline = loop.time() + 10
                while pc.iceGatheringState != "complete":
                    if loop.time() > deadline:
                        raise RuntimeError("ICE gathering timed out")
                    await asyncio.sleep(0.02)
                emit({"type": "answer", "rid": rid, "sdp": pc.localDescription.sdp})
            elif name == "tone":
                track.play(command.get("ms", 1000), command.get("freq", 880.0), command.get("amp", 0.6))
                emit({"type": "ack", "rid": rid})
            elif name == "silence":
                track.silence()
                emit({"type": "ack", "rid": rid})
            elif name == "event":
                channel = state["channel"]
                if channel is None or channel.readyState != "open":
                    raise RuntimeError("oai-events is not open")
                channel.send(json.dumps(command["event"]))
                emit({"type": "ack", "rid": rid})
            elif name == "stats":
                emit({"type": "stats", "rid": rid, "frames": frames, "messages": messages})
            elif name == "close":
                emit({"type": "ack", "rid": rid})
                break
            else:
                raise RuntimeError("unknown command " + str(name))
        except Exception as error:
            emit({"type": "error", "rid": rid, "message": type(error).__name__ + ": " + str(error)})
    await pc.close()

if __name__ == "__main__":
    asyncio.run(main())
`;

const PY_UNIT_SOURCE = String.raw`
import asyncio, importlib.util, struct, sys
from fractions import Fraction

import av

sys.dont_write_bytecode = True

spec = importlib.util.spec_from_file_location("rtc_peer", sys.argv[1])
peer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(peer)

def check(name, condition):
    if not condition:
        raise AssertionError(name)
    print("ok", name)

check("frame bytes", peer.FRAME_BYTES == 3840)
check("frame ms", peer.FRAME_MS == 20)
check("rate", peer.PCM_RATE == 48000)
check("jitter cap is 120 ms", peer.JITTER_CAP_QUANTA * peer.FRAME_MS == 120)
check("jitter target is 40 ms", peer.JITTER_TARGET_QUANTA * peer.FRAME_MS == 40)

stereo = struct.pack("<hhhhhhhh", 32767, 32767, -32768, -32768, -32767, 0, 32767, -32768)
values = struct.unpack("<hhhh", peer.downmix_mono(stereo))
check("downmix clamps max", values[0] == 32767)
check("downmix clamps min", values[1] == -32768)
check("downmix truncates toward zero", values[2] == -16383)
check("downmix of opposite poles is zero", values[3] == 0)

jitter = peer.JitterBuffer()
for index in range(10):
    jitter.push(bytes([index]) * peer.FRAME_BYTES)
check("jitter drops oldest", jitter.dropped == 4)
check("jitter keeps the cap", len(jitter) == peer.JITTER_CAP_QUANTA)
check("jitter keeps newest quanta", jitter.pop()[0] == 4)

primed = peer.JitterBuffer()
primed.push(b"\x00" * peer.FRAME_BYTES)
check("not primed at 20 ms", not primed.ready())
primed.push(b"\x00" * peer.FRAME_BYTES)
check("primed at 40 ms", primed.ready())

async def track_checks():
    track = peer.AudioOutTrack()
    half = b"\x01\x02" * (peer.FRAME_BYTES // 4)
    track.push(1, half)
    frame = await track.recv()
    pcm = frame.to_ndarray().tobytes()
    check("survives a short quantum", len(pcm) == peer.FRAME_BYTES and frame.samples == peer.FRAME_SAMPLES)
    check("pads with exact silence", pcm[: len(half)] == half and pcm[len(half):] == bytes(peer.FRAME_BYTES - len(half)))
    track.push(0, half)
    check("drops a stale generation", track.pending_bytes == 0)
    track.flush(2)
    track.push(4, half)
    check("accepts a newer generation", track.generation == 4 and track.pending_bytes == len(half))
    mono = peer.AudioOutTrack(layout="mono")
    mono.push(1, struct.pack("<hh", 0x1000, 0x2000) * peer.FRAME_SAMPLES)
    mono_frame = await mono.recv()
    mono_pcm = mono_frame.to_ndarray().tobytes()
    check("downmixes on the wire", mono_frame.samples == peer.FRAME_SAMPLES
          and struct.unpack("<h", mono_pcm[:2])[0] == 0x1800)

asyncio.run(track_checks())

resampler = peer.InboundAudio(None)
mono = av.AudioFrame(format="s16", layout="mono", samples=peer.FRAME_SAMPLES)
mono.sample_rate = 24_000
mono.time_base = Fraction(1, 24_000)
for index in range(6):
    mono.pts = index * peer.FRAME_SAMPLES
    mono.planes[0].update(bytes(peer.FRAME_SAMPLES * 2))
    resampler.feed(mono)
check("resampler keeps state across frames", len(resampler.jitter) >= 2)
quantum = resampler.jitter.pop()
check("resampler emits 48k stereo quanta", quantum is not None and len(quantum) == peer.FRAME_BYTES)
print("PY_UNIT_OK")
`;

const cleanups = [];
after(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const tempRoot = mkdtempSync(join(tmpdir(), "codex-rtc-test-"));
cleanups.push(() => rmSync(tempRoot, { recursive: true, force: true }));
const remoteScript = join(tempRoot, "remote-model-peer.py");
writeFileSync(remoteScript, REMOTE_PEER_SOURCE);
const unitScript = join(tempRoot, "rtc-peer-unit.py");
writeFileSync(unitScript, PY_UNIT_SOURCE);

class Collector {
  items = [];
  #waiters = new Set();
  push(item) {
    this.items.push(item);
    for (const waiter of [...this.#waiters]) {
      const value = waiter.predicate(this.items);
      if (!value) continue;
      this.#waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(value);
    }
  }
  find(predicate, timeoutMs, label) {
    const found = predicate(this.items);
    if (found) return Promise.resolve(found);
    return new Promise((resolveFound, rejectFound) => {
      const waiter = { predicate, resolve: resolveFound };
      waiter.timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        rejectFound(new Error(`timed out waiting for ${label}`));
      }, timeoutMs);
      this.#waiters.add(waiter);
    });
  }
}

function runPython(args, timeoutMs = 60_000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(PYTHON, ["-u", ...args], { shell: false, windowsHide: true });
    spawnedPids.add(child.pid);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("error", rejectRun);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
}

class RemotePeer {
  #child;
  #pending = new Map();
  #waiters = new Set();
  #nextId = 0;
  #frames = [];
  #messages = [];
  #closed = false;
  #channelOpen = false;
  #stderr = "";
  #logs = [];
  #resolveReady;
  #rejectReady;
  #resolveExited;
  ready;
  exited;

  static async spawn() {
    const child = spawn(PYTHON, ["-u", remoteScript], { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    spawnedPids.add(child.pid);
    const remote = new RemotePeer(child);
    await remote.ready;
    return remote;
  }

  constructor(child) {
    this.#child = child;
    this.ready = new Promise((resolveReady, rejectReady) => {
      this.#resolveReady = resolveReady;
      this.#rejectReady = rejectReady;
    });
    this.ready.catch(() => {});
    this.exited = new Promise((resolveExited) => { this.#resolveExited = resolveExited; });
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => this.#onLine(line));
    child.stderr.on("data", (chunk) => { this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-8_192); });
    child.stdin.on("error", () => {});
    child.on("error", (error) => { this.#rejectReady(error); this.#finish(); });
    child.on("exit", (code, signal) => { this.#rejectReady(new Error(`remote peer exited ${code}/${signal}`)); this.#finish(); });
  }

  get pid() { return this.#child.pid; }
  get frames() { return this.#frames; }
  get messages() { return this.#messages; }
  get channelOpen() { return this.#channelOpen; }
  get stderr() { return this.#stderr; }
  get logs() { return this.#logs; }

  #finish() {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of this.#waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("remote peer closed"));
    }
    this.#waiters.clear();
    this.#resolveExited();
  }

  #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === "ready") {
      this.#resolveReady();
    } else if (message.type === "frame") {
      this.#frames.push(message);
    } else if (message.type === "dc_message") {
      let parsed = message.data;
      try { parsed = JSON.parse(message.data); } catch { /* keep raw text */ }
      this.#messages.push(parsed);
    } else if (message.type === "heartbeat" || message.type === "log") {
      this.#logs.push(message.message ?? JSON.stringify(message));
    } else if (message.type === "channel") {
      this.#channelOpen = message.state === "open";
    } else if (message.type === "error") {
      const entry = this.#pending.get(message.rid);
      if (entry) {
        this.#pending.delete(message.rid);
        clearTimeout(entry.timer);
        entry.reject(new Error(message.message));
      }
    } else if (message.rid && this.#pending.has(message.rid)) {
      const entry = this.#pending.get(message.rid);
      this.#pending.delete(message.rid);
      clearTimeout(entry.timer);
      entry.resolve(message);
    }
    this.#notify();
  }

  #notify() {
    for (const waiter of [...this.#waiters]) {
      if (!waiter.predicate()) continue;
      this.#waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve();
    }
  }

  waitFor(predicate, timeoutMs, label = "remote condition") {
    if (predicate()) return Promise.resolve();
    return new Promise((resolveWait, rejectWait) => {
      const waiter = { predicate, resolve: resolveWait };
      waiter.timer = setTimeout(() => {
        this.#waiters.delete(waiter);
        rejectWait(new Error(`timed out waiting for ${label}`));
      }, timeoutMs);
      this.#waiters.add(waiter);
    });
  }

  #request(command, timeoutMs = 15_000) {
    const rid = ++this.#nextId;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.#pending.delete(rid);
        rejectRequest(new Error(`remote ${command.cmd} timed out`));
      }, timeoutMs);
      this.#pending.set(rid, { resolve: resolveRequest, reject: rejectRequest, timer });
      this.#child.stdin.write(`${JSON.stringify({ ...command, rid })}\n`);
    });
  }

  async offer(sdp) {
    const answer = await this.#request({ cmd: "offer", sdp }, 20_000);
    return answer.sdp;
  }

  async tone({ ms = 1000, freq = 880, amp = 0.6 } = {}) {
    await this.#request({ cmd: "tone", ms, freq, amp });
  }

  async silence() {
    await this.#request({ cmd: "silence" });
  }

  async sendEvent(event) {
    await this.#request({ cmd: "event", event });
  }

  async close({ timeoutMs = 5_000 } = {}) {
    if (this.#closed) return this.#child.exitCode;
    try { await this.#request({ cmd: "close" }, 2_000); } catch { /* kill below */ }
    const timeout = new Promise((resolveTimeout) => {
      const timer = setTimeout(() => resolveTimeout(null), timeoutMs);
      timer.unref?.();
    });
    if (await Promise.race([this.exited, timeout])) return this.#child.exitCode;
    this.#child.kill("SIGKILL");
    await this.exited;
    return this.#child.exitCode;
  }
}

async function startPair({ turnSilenceMs, env } = {}) {
  const remote = await RemotePeer.spawn();
  const client = spawnRtcPeer({ python: PYTHON, script: PEER_SCRIPT, turnSilenceMs, env });
  spawnedPids.add(client.pid);
  try {
    const info = await client.ready;
    const frames = new Collector();
    client.on("frame", (frame) => frames.push(frame));
    const offer = await client.createOffer();
    const answer = await remote.offer(offer.sdp);
    await client.setAnswer({ type: "answer", sdp: answer });
    await client.waitForConnected({ timeoutMs: 60_000 });
    await remote.waitFor(() => remote.channelOpen, 60_000, "oai-events open");
    // On Windows loopback, aiortc's media senders stay parked until a DataChannel write lands
    // after the association settles, and they ignore one sent at t=0. Prime until audio flows.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await client.sendEvent({ type: "session.context.append", content: [] }, { timeoutMs: CONTROL_ACK_TIMEOUT_MS });
      try {
        await Promise.all([
          remote.waitFor(() => remote.frames.length >= 2, 500, "model-side media"),
          frames.find((items) => items.length >= 2, 500, "sidecar-side media"),
        ]);
        return { client, remote, info, offer, frames };
      } catch {
        // Retry: the next write is another chance to unstick the media senders.
      }
    }
    throw new Error("WebRTC media did not start after 8 DataChannel priming attempts");
  } catch (error) {
    await client.close().catch(() => {});
    await remote.close().catch(() => {});
    throw error;
  }
}

async function stopPair(pair) {
  if (!pair) return;
  await pair.client.close().catch(() => {});
  await pair.remote.close().catch(() => {});
}

function toneFrames(count, { freq = 440, amp = 0.4, startSample = 0 } = {}) {
  const frames = [];
  for (let index = 0; index < count; index += 1) {
    const pcm = Buffer.alloc(FRAME_BYTES);
    for (let sample = 0; sample < SAMPLES; sample += 1) {
      const position = startSample + index * SAMPLES + sample;
      const value = Math.round(Math.sin((2 * Math.PI * freq * position) / SAMPLE_RATE) * amp * 32767);
      pcm.writeInt16LE(value, sample * 4);
      pcm.writeInt16LE(value, sample * 4 + 2);
    }
    frames.push(pcm);
  }
  return frames;
}

function rmsOf(pcm) {
  let sum = 0;
  for (let offset = 0; offset < pcm.length; offset += 2) sum += (pcm.readInt16LE(offset) / 32768) ** 2;
  return Math.sqrt(sum / (pcm.length / 2));
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Process-table probe: proves no python interpreter still runs the given script. */
async function pythonCommandLines() {
  const [command, args] = process.platform === "win32"
    ? ["powershell", ["-NoProfile", "-NonInteractive", "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Select-Object -ExpandProperty CommandLine"]]
    : ["ps", ["-eo", "pid=,args="]];
  return new Promise((resolveLines, rejectLines) => {
    const child = spawn(command, args, { shell: false, windowsHide: true });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.on("error", rejectLines);
    child.on("close", () => resolveLines(stdout.split(/\r?\n/)));
  });
}

describe("codex live aiortc rtc sidecar", () => {
  it("negotiates loopback, relays oai-events, and carries 48k PCM both ways", { timeout: 90_000 }, async () => {
    const pair = await startPair({
      env: {
        SUSEMI_VOICE_DISCORD_TOKEN: "SENTINEL-DISCORD-TOKEN-7d3a1c",
        OPENAI_API_KEY: "SENTINEL-OPENAI-KEY-9c1f2b",
        CODEX_API_KEY: "SENTINEL-CODEX-KEY-4a8e0d",
      },
    });
    try {
      const { client, remote, info, offer } = pair;
      assert.equal(info.layout.sampleRate, 48_000);
      assert.equal(info.layout.channels, 2);
      assert.equal(info.layout.frameMs, 20);
      assert.equal(info.layout.frameBytes, 3_840);
      assert.equal(info.env.discordToken, false);
      assert.equal(info.env.openaiKey, false);
      assert.equal(info.env.codexApiKey, false);
      assert.match(offer.sdp, /^v=0/);
      assert.ok(offer.sdp.includes(" typ host"), "host candidates are gathered");
      assert.ok(!offer.sdp.includes(" typ srflx"), "no STUN server-reflexive candidates (loopback only)");
      assert.ok(!client.stderr.includes("SENTINEL"));

      const events = new Collector();
      client.on("event", (event) => events.push(event));
      await remote.sendEvent({
        type: "delegation.created",
        item: {
          type: "delegation",
          id: "dlg_1",
          target: "client",
          content: [
            { type: "input_text", text: "배포 " },
            { type: "output_text", text: "IGNORED" },
            { type: "input_text", text: "상태 " },
            { type: "input_text", text: "알려줘" },
          ],
        },
      });
      await remote.sendEvent({
        type: "delegation.created",
        item: { type: "delegation", id: "dlg_server", target: "server", content: [{ type: "input_text", text: "무시" }] },
      });
      await remote.sendEvent({ type: "input_transcript.added", item: { text: "네" } });
      await remote.sendEvent({ type: "output_transcript.added", item: { text: "안녕히 계세요" } });
      await events.find((items) => items.some((event) => event.kind === "input_transcript.added"), 10_000, "input transcript");
      const delegation = await events.find((items) => items.find((event) => event.kind === "delegation.created"), 10_000, "delegation.created");
      assert.equal(delegation.text, "배포 상태 알려줘");
      assert.equal(delegation.delegationItemId, "dlg_1");
      assert.equal(events.items.filter((event) => event.kind === "delegation.created").length, 1);
      assert.equal(events.items.find((event) => event.kind === "input_transcript.added").text, "네");
      const output = await events.find((items) => items.find((event) => event.kind === "output_transcript.added"), 10_000, "output transcript");
      assert.equal(output.text, "안녕히 계세요");

      await client.sendEvent({
        type: "delegation.context.append",
        delegation_item_id: "dlg_1",
        channel: "speakable",
        content: [{ type: "input_text", text: "완료" }],
      }, { timeoutMs: CONTROL_ACK_TIMEOUT_MS });
      await remote.waitFor(
        () => remote.messages.some((message) => message.type === "delegation.context.append"),
        10_000,
        "delegation.context.append",
      );
      const appended = remote.messages.find((message) => message.type === "delegation.context.append");
      assert.deepEqual(appended.content, [{ type: "input_text", text: "완료" }]);
      assert.equal(appended.channel, "speakable");

      for (const forbidden of [{ type: "response.cancel" }, { type: "output_audio.truncate", item_id: "x" }]) {
        await assert.rejects(client.sendEvent(forbidden), (error) => error instanceof RtcError && error.code === "RTC_UNSUPPORTED_EVENT");
      }
      assert.equal(remote.messages.some((message) => message.type === "response.cancel"), false);

      await client.sendEvent({ type: "input_audio.pause" }, { timeoutMs: CONTROL_ACK_TIMEOUT_MS });
      await client.sendEvent({ type: "session.close" }, { timeoutMs: CONTROL_ACK_TIMEOUT_MS });
      await remote.waitFor(
        () => remote.messages.some((message) => message.type === "input_audio.pause")
          && remote.messages.some((message) => message.type === "session.close"),
        10_000,
        "realtime control events",
      );

      const inbound = new Collector();
      client.on("frame", (frame) => inbound.push(frame));
      await remote.tone({ ms: 1400, freq: 880, amp: 0.6 });
      await inbound.find((frames) => frames.filter((frame) => rmsOf(frame.pcm) > 0.2).length >= 6, 10_000, "inbound tone");
      for (const frame of inbound.items) {
        assert.equal(frame.pcm.length, FRAME_BYTES);
        assert.equal(frame.sampleRate, 48_000);
        assert.equal(frame.channels, 2);
        assert.equal(frame.encoding, "s16le");
      }
      for (let index = 1; index < inbound.items.length; index += 1) {
        const previous = inbound.items[index - 1];
        const current = inbound.items[index];
        assert.ok(current.sequence > previous.sequence, "sequence must be monotonic");
        assert.equal((current.timestamp - previous.timestamp) % 20, 0, "timestamps advance in 20 ms steps");
      }
      const audible = inbound.items.filter((frame) => rmsOf(frame.pcm) > 0.2);
      assert.ok(Math.abs(rmsOf(audible[Math.min(4, audible.length - 1)].pcm) - 0.424) < 0.12);

      const marker = remote.frames.length;
      for (const pcm of toneFrames(20, { freq: 440, amp: 0.4 })) client.sendAudio(pcm);
      await remote.waitFor(() => remote.frames.slice(marker).filter((frame) => frame.rms > 0.15).length >= 10, 10_000, "outbound paced audio");
      const paced = remote.frames.slice(marker).filter((frame) => frame.rms > 0.15);
      assert.ok(paced.every((frame) => frame.bytes === FRAME_BYTES && frame.rate === 48_000 && frame.layout === "stereo"));
      const span = paced[9].t - paced[0].t;
      assert.ok(span >= 0.12, `20 ms pacing expected, observed ${span}s for 10 frames`);

      const stats = await client.stats({ timeoutMs: CONTROL_ACK_TIMEOUT_MS });
      assert.equal(stats.connection, "connected");
      assert.equal(stats.channel, "open");
      assert.equal(stats.outbound.generation, 1);
      assert.ok(stats.inbound.queuedQuanta <= 6, "inbound jitter queue must stay within 120 ms");
      assert.ok(Number.isInteger(stats.inbound.droppedQuanta));
    } finally {
      await stopPair(pair);
    }
  });

  it("reports open-stage timings in causal order on a loopback negotiation", { timeout: 90_000 }, async () => {
    assert.equal(DEFAULT_OPEN_TIMEOUT_MS, 45_000);
    const pair = await startPair();
    try {
      const snapshot = pair.client.stageTimings();
      assert.equal(snapshot.clock, "monotonic");
      assert.equal(snapshot.lastStage, "first_inbound_frame");
      assert.deepEqual(
        snapshot.stages.map((entry) => entry.stage),
        [...RTC_STAGES],
        `observed stage order: ${JSON.stringify(snapshot.stages)}`,
      );
      for (let index = 0; index < snapshot.stages.length; index += 1) {
        const entry = snapshot.stages[index];
        assert.ok(entry.atMs >= 0, `${entry.stage} has a negative offset`);
        if (index === 0) continue;
        const previous = snapshot.stages[index - 1];
        assert.ok(entry.atMs >= previous.atMs, `${entry.stage} recorded before ${previous.stage}`);
        assert.equal(entry.sincePreviousMs, Math.round((entry.atMs - previous.atMs) * 10) / 10);
      }
      assert.ok(snapshot.elapsedMs >= snapshot.stages.at(-1).atMs);
      assert.equal(Object.isFrozen(snapshot), true);
      assert.equal(Object.isFrozen(snapshot.stages), true);
      assert.equal(pair.client.lastStage, "first_inbound_frame");
    } finally {
      await stopPair(pair);
    }
  });

  it("times out with a typed error naming the last stage and tears the sidecar down", { timeout: 60_000 }, async () => {
    const client = spawnRtcPeer({ python: PYTHON, script: PEER_SCRIPT });
    spawnedPids.add(client.pid);
    const pid = client.pid;
    await client.waitForReady({ timeoutMs: 20_000 });
    await client.createOffer();
    const logged = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = function captureWrite(chunk, ...rest) {
      logged.push(String(chunk));
      return originalWrite.call(process.stderr, chunk, ...rest);
    };
    let error;
    try {
      await client.waitForConnected({ timeoutMs: 400 });
    } catch (caught) {
      error = caught;
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.ok(error instanceof RtcError, "waitForConnected must reject with RtcError");
    assert.equal(error.code, "RTC_TIMEOUT");
    assert.equal(error.detail.lastStage, "offer_sdp");
    assert.match(error.message, /last completed stage: offer_sdp/);
    assert.ok(error.detail.stages.stages.some((entry) => entry.stage === "offer_sdp"));
    const teardown = error.detail.teardown;
    assert.equal(teardown.observedExit, true, "teardown must prove the observed sidecar exit");
    assert.equal(teardown.exitCode, 0);
    assert.equal(teardown.signal, null);
    assert.equal(teardown.spawnFailure, null);
    assert.equal(teardown.closeAck, true);
    assert.equal(teardown.acknowledged, true);
    assert.equal(teardown.pid, pid);
    assert.equal(teardown.reason, "wait_for_connected_timeout");
    assert.equal(isAlive(pid), false, `sidecar pid ${pid} survived the timeout`);
    assert.equal(client.closed, true);
    assert.ok(
      logged.some((line) => line.startsWith("[rtc-client] teardown ")
        && line.includes('"observedExit":true') && line.includes('"closeAck":true')),
      `missing teardown log: ${JSON.stringify(logged.filter((line) => line.includes("teardown")))}`,
    );
  });

  it("kills an unresponsive sidecar and leaves no python process behind", { timeout: 60_000 }, async () => {
    const stuckScript = join(tempRoot, "stuck-sidecar.py");
    writeFileSync(stuckScript, "import sys, time\nsys.stdin.buffer.read(1)\ntime.sleep(120)\n");
    const client = spawnRtcPeer({ python: PYTHON, script: stuckScript });
    spawnedPids.add(client.pid);
    const pid = client.pid;
    const startedAt = Date.now();
    let error;
    try {
      await client.waitForReady({ timeoutMs: 300 });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof RtcError);
    assert.equal(error.code, "RTC_TIMEOUT");
    assert.match(error.message, /sidecar ready handshake/);
    assert.equal(error.detail.teardown.observedExit, true);
    assert.equal(error.detail.teardown.closeAck, false, "a stuck sidecar never acknowledges the close RPC");
    assert.equal(error.detail.teardown.acknowledged, false);
    assert.equal(error.detail.teardown.spawnFailure, null);
    assert.equal(error.detail.teardown.pid, pid);
    assert.equal(error.detail.lastStage, null);
    assert.ok(Date.now() - startedAt < 20_000, "teardown of a stuck sidecar must stay bounded");
    assert.equal(isAlive(pid), false, `python sidecar ${pid} survived teardown`);
    const leftovers = (await pythonCommandLines()).filter((line) => line.includes(stuckScript));
    assert.deepEqual(leftovers, [], `orphaned python processes: ${JSON.stringify(leftovers)}`);
    assert.equal(client.closed, true);
  });

  it("drops flushed and stale-generation audio but keeps the new generation", { timeout: 90_000 }, async () => {
    const pair = await startPair();
    try {
      const { client, remote } = pair;
      await remote.waitFor(() => remote.frames.length >= 2, 10_000, "media settle");
      const tone = toneFrames(12, { freq: 440, amp: 0.4 });
      for (const pcm of tone) client.sendAudio(pcm);
      await remote.waitFor(() => remote.frames.filter((frame) => frame.rms > 0.2).length >= 3, 10_000, "pre-flush tone");

      assert.equal(client.generation, 1);
      assert.deepEqual(await client.flushOutbound({ timeoutMs: CONTROL_ACK_TIMEOUT_MS }), { gen: 2 });
      assert.equal(client.generation, 2);

      for (const pcm of tone.slice(0, 3)) client.sendAudio(pcm, { gen: 1 });
      const emptied = await client.stats({ timeoutMs: CONTROL_ACK_TIMEOUT_MS });
      assert.equal(emptied.outbound.generation, 2);
      assert.equal(emptied.outbound.pendingBytes, 0);
      assert.ok(emptied.outbound.droppedBytes >= FRAME_BYTES * 3);

      const marker = toneFrames(6, { freq: 660, amp: 0.95 });
      for (const pcm of marker) client.sendAudio(pcm, { gen: 2 });
      await remote.waitFor(() => remote.frames.filter((frame) => frame.rms > 0.55).length >= 2, 10_000, "gen-2 marker");

      const timeline = remote.frames.filter((frame) => frame.rms > 0.15);
      const firstMarker = timeline.findIndex((frame) => frame.rms > 0.55);
      assert.ok(firstMarker >= 0);
      const staleAfterMarker = timeline.slice(firstMarker).filter((frame) => frame.rms > 0.15 && frame.rms < 0.5);
      assert.equal(staleAfterMarker.length, 0, `stale generation audio after flush: ${JSON.stringify(staleAfterMarker)}`);
      assert.ok(timeline.filter((frame) => frame.rms > 0.55).length >= 2);
    } finally {
      await stopPair(pair);
    }
  });

  it("synthesizes turn.done after bounded silence and resets it on audible audio", { timeout: 90_000 }, async () => {
    assert.equal(DEFAULT_TURN_SILENCE_MS, 3_000);
    const pair = await startPair({ turnSilenceMs: 400 });
    try {
      const { client, remote } = pair;
      const events = new Collector();
      client.on("event", (event) => events.push({ ...event, at: Date.now() }));

      const armedAt = Date.now();
      await remote.sendEvent({ type: "turn.created", turn: { id: "turn_1" } });
      const synthetic = await events.find(
        (items) => items.find((event) => event.kind === "turn.done" && event.synthetic),
        8_000,
        "synthetic turn.done",
      );
      assert.equal(synthetic.reason, "silence_timeout");
      assert.equal(synthetic.turnId, "turn_1");
      assert.ok(synthetic.at - armedAt >= 250, "fired before the silence budget elapsed");
      assert.ok(synthetic.at - armedAt <= 5_000, "silence fallback was not bounded");

      await remote.sendEvent({ type: "turn.done", turn: { role: "assistant", transcript: "안녕하세요" } });
      const real = await events.find(
        (items) => items.find((event) => event.kind === "turn.done" && event.synthetic === false),
        8_000,
        "real turn.done",
      );
      assert.equal(real.text, "안녕하세요");
      assert.equal(real.role, "assistant");

      const toneStartedAt = Date.now();
      await remote.tone({ ms: 1500, freq: 440, amp: 0.5 });
      await remote.sendEvent({ type: "turn.created", turn: { id: "turn_2" } });
      const second = await events.find(
        (items) => items.find((event) => event.kind === "turn.done" && event.synthetic && event.turnId === "turn_2"),
        10_000,
        "second synthetic turn.done",
      );
      assert.ok(second.at - toneStartedAt >= 1_500 + 250, "audible audio did not reset the silence timer");
    } finally {
      await stopPair(pair);
    }
  });

  it("rejects pending work with RTC_PEER_CLOSED when the sidecar is killed", { timeout: 60_000 }, async () => {
    const client = spawnRtcPeer({ python: PYTHON, script: PEER_SCRIPT });
    spawnedPids.add(client.pid);
    await client.ready;
    await client.createOffer();
    const pending = client.waitForConnected({ timeoutMs: 60_000 });
    const startedAt = Date.now();
    const exited = await client.forceKill();
    assert.equal(exited.code, "RTC_PEER_CLOSED");
    assert.equal(exited.observedExit, true);
    assert.equal(exited.spawnFailure, null);
    assert.equal(exited.closeAck, false);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 3_000, `rejection took ${elapsed} ms`);
    await assert.rejects(pending, (error) => error instanceof RtcError && error.code === "RTC_PEER_CLOSED");
    await assert.rejects(client.sendEvent({ type: "session.close" }), (error) => error.code === "RTC_PEER_CLOSED");
    assert.equal(client.state, "new");
    assert.equal(isAlive(client.pid), false, `sidecar pid ${client.pid} survived SIGKILL`);
    const closed = await client.close();
    assert.equal(closed.observedExit, true);
    assert.equal(closed.closeAck, false, "SIGKILL leaves no close RPC ack");
    assert.equal(closed.acknowledged, false, "acknowledged must mean the close RPC, not merely closed");
    assert.equal(closed.alreadyClosed, true);
    assert.equal(closed.closed, true);
  });

  it("keeps downmix, jitter cap, and silence padding exact in the sidecar module", { timeout: 60_000 }, async () => {
    const run = await runPython([unitScript, PEER_SCRIPT], 60_000);
    assert.equal(run.code, 0, `sidecar unit script failed\nstdout: ${run.stdout}\nstderr: ${run.stderr}`);
    assert.match(run.stdout, /PY_UNIT_OK/);
  });

  it("fails loudly when the isolated venv python is missing", () => {
    assert.throws(
      () => spawnRtcPeer({ python: join(tempRoot, "no-such-python.exe"), script: PEER_SCRIPT }),
      (error) => error instanceof RtcError && error.code === "RTC_PEER_SPAWN_FAILED",
    );
  });

  it("reports a failed spawn without inventing a process exit", { timeout: 30_000 }, async () => {
    const client = spawnRtcPeer({ python: tempRoot, script: PEER_SCRIPT }); // a directory that cannot exec
    let error;
    try {
      await client.ready;
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof RtcError);
    assert.equal(error.code, "RTC_PEER_SPAWN_FAILED");
    assert.equal(client.pid, undefined, "a failed spawn has no pid");
    assert.equal(client.closed, true);
    await assert.rejects(
      client.waitForReady({ timeoutMs: 100 }),
      (rejection) => rejection instanceof RtcError && rejection.code === "RTC_PEER_SPAWN_FAILED",
    );
    const info = await client.close();
    assert.ok(info.spawnFailure !== null && info.spawnFailure.message.length > 0, "the spawn failure is recorded");
    assert.equal(info.observedExit, false, "a child error is not a process exit");
    assert.equal(info.exitCode, null);
    assert.equal(info.signal, null);
    assert.equal(info.closeAck, false);
    assert.equal(info.acknowledged, false);
    assert.equal(info.alreadyClosed, true);
    assert.equal(info.closed, true);
    assert.equal(info.code, "RTC_PEER_SPAWN_FAILED");
  });

  it("keeps the sidecar free of Discord, auth-file, and PiOMO coupling", () => {
    const source = readFileSync(PEER_SCRIPT, "utf8");
    assert.doesNotMatch(source, /^\s*(?:import|from)\s+(?:discord|requests|httpx|websockets|socket)\b/m);
    assert.doesNotMatch(source, /open\([^)]*auth\.json/);
  });

  it("tears both peer processes down with exit code 0", { timeout: 60_000 }, async () => {
    const pair = await startPair();
    const clientExit = await pair.client.close();
    const remoteExit = await pair.remote.close();
    assert.equal(clientExit.closeAck, true, "the close RPC was acknowledged");
    assert.equal(clientExit.acknowledged, true);
    assert.equal(clientExit.observedExit, true, "the exit is a real process event");
    assert.equal(clientExit.exitCode, 0, `sidecar exit ${JSON.stringify(clientExit)} stderr=${pair.client.stderr.slice(-1_500)}`);
    assert.equal(clientExit.signal, null);
    assert.equal(clientExit.spawnFailure, null);
    assert.equal(clientExit.alreadyClosed, false);
    assert.equal(clientExit.closed, true);
    assert.equal(remoteExit, 0, `remote peer exit ${remoteExit}`);
  });
});

after(() => {
  for (const pid of spawnedPids) {
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
  }
});
