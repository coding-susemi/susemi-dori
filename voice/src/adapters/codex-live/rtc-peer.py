#!/usr/bin/env python3
# noqa: SIZE_OK - one sidecar process: the frame codec, paced track, bounded jitter buffer, and
# command dispatch all share the single peer connection state that the venv launches by path.
"""aiortc WebRTC sidecar for the Codex Realtime V3 lane (plan Todo 3).

Owns one RTCPeerConnection, a monotonic 48 kHz outbound audio track, a stateful
resampler for inbound model audio, and the "oai-events" DataChannel. Transport
only: it never reads a Discord token, auth.json, or the PiOMO socket. Node drives
it with length-framed messages on stdin/stdout (see rtc-client.mjs). All logs go
to stderr so stdout stays a pure binary protocol channel.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import os
import platform
import queue
import struct
import sys
import threading
from collections import deque
from fractions import Fraction

import aiortc
import av
from aiortc import MediaStreamTrack, RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from aiortc.exceptions import InvalidStateError
from aiortc.mediastreams import MediaStreamError

PCM_RATE = 48_000
PCM_CHANNELS = 2
FRAME_SAMPLES = 960
FRAME_MS = 20
FRAME_BYTES = FRAME_SAMPLES * PCM_CHANNELS * 2
KIND_CONTROL = 1
KIND_AUDIO_IN = 2
KIND_AUDIO_OUT = 3
MAX_FRAME_BYTES = 1 << 20
JITTER_TARGET_QUANTA = 2  # 40 ms of lead before the first modeled frame
JITTER_CAP_QUANTA = 6  # 120 ms; beyond this the oldest quanta are dropped
PACING_REANCHOR_S = 0.1
TEARDOWN_TIMEOUT_S = 3.0
FORBIDDEN_EVENTS = frozenset({"output_audio.truncate", "response.cancel"})


class OperationError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class FramedWriter:
    """Serializes frames from the event loop onto stdout without blocking it."""

    def __init__(self, fd: int) -> None:
        self._fd = fd
        self._queue: queue.Queue[bytes | None] = queue.Queue()
        self._thread = threading.Thread(target=self._drain, daemon=True)
        self._thread.start()

    def send(self, kind: int, body: bytes) -> None:
        self._queue.put(struct.pack(">IB", len(body) + 1, kind) + body)

    def send_json(self, message: dict) -> None:
        self.send(KIND_CONTROL, json.dumps(message, separators=(",", ":")).encode("utf-8"))

    def close(self) -> None:
        self._queue.put(None)
        self._thread.join(timeout=2.0)

    def _drain(self) -> None:
        while True:
            chunk = self._queue.get()
            if chunk is None:
                return
            try:
                view = memoryview(chunk)
                while view:
                    view = view[os.write(self._fd, view):]
            except OSError:
                os._exit(1)  # the Node parent is gone; never linger as an orphan


def _read_exact(fd: int, count: int) -> bytes | None:
    data = bytearray()
    while len(data) < count:
        chunk = os.read(fd, count - len(data))
        if not chunk:
            return None
        data.extend(chunk)
    return bytes(data)


def read_frames(fd: int, loop, inbox: asyncio.Queue) -> None:
    try:
        while True:
            header = _read_exact(fd, 4)
            if header is None:
                break
            length = struct.unpack(">I", header)[0]
            if length < 2 or length > MAX_FRAME_BYTES:
                break
            body = _read_exact(fd, length)
            if body is None:
                break
            loop.call_soon_threadsafe(inbox.put_nowait, (body[0], body[1:]))
    finally:
        loop.call_soon_threadsafe(inbox.put_nowait, None)


def pcm_bytes(frame: av.AudioFrame) -> bytes:
    array = frame.to_ndarray()
    if array.ndim == 2 and array.shape[0] == PCM_CHANNELS and frame.format.is_planar:
        array = array.T
    return array.astype("<i2", copy=False).tobytes()


def pcm_frame(pcm: bytes, layout: str, timestamp: int) -> av.AudioFrame:
    channels = 1 if layout == "mono" else PCM_CHANNELS
    frame = av.AudioFrame(format="s16", layout=layout, samples=len(pcm) // (2 * channels))
    frame.planes[0].update(pcm)
    frame.sample_rate = PCM_RATE
    frame.pts = timestamp
    frame.time_base = Fraction(1, PCM_RATE)
    return frame


def clamp16(value: int) -> int:
    return max(-32768, min(32767, value))


def downmix_mono(pcm: bytes) -> bytes:
    """48 kHz stereo s16le -> mono s16le with trunc((L+R)/2), clamped to int16."""
    out = bytearray(len(pcm) // 2)
    for offset in range(0, len(pcm) - 3, 4):
        left, right = struct.unpack_from("<hh", pcm, offset)
        value = clamp16(math.trunc((left + right) / 2))
        struct.pack_into("<h", out, offset // 2, value)
    return bytes(out)


class AudioOutTrack(MediaStreamTrack):
    """Model-bound audio: 48 kHz 20 ms quanta on a monotonic clock, silence padded."""

    kind = "audio"

    def __init__(self, layout: str = "stereo") -> None:
        super().__init__()
        self._layout = layout
        self._generation = 1
        self._pending = bytearray()
        self._timestamp = 0
        self._deadline: float | None = None
        self.accepted_bytes = 0
        self.dropped_bytes = 0
        self.frames_sent = 0

    @property
    def generation(self) -> int:
        return self._generation

    @property
    def pending_bytes(self) -> int:
        return len(self._pending)

    def push(self, generation: int, pcm: bytes) -> None:
        if generation < self._generation:
            self.dropped_bytes += len(pcm)  # stale barge-in audio never reaches the model
            return
        if generation > self._generation:
            self.flush(generation)
        self._pending.extend(pcm)
        self.accepted_bytes += len(pcm)

    def flush(self, generation: int) -> None:
        self._generation = max(self._generation, generation)
        self._pending.clear()

    async def recv(self) -> av.AudioFrame:
        if self.readyState != "live":
            raise MediaStreamError
        loop = asyncio.get_running_loop()
        now = loop.time()
        if self._deadline is None:
            self._deadline = now
        wait = self._deadline - now
        if wait > 0:
            await asyncio.sleep(wait)
            now = loop.time()
        if now - self._deadline > PACING_REANCHOR_S:
            self._deadline = now
        self._deadline += FRAME_MS / 1000
        pcm = self._quantum()
        frame = pcm_frame(pcm, self._layout, self._timestamp)
        self._timestamp += FRAME_SAMPLES
        self.frames_sent += 1
        return frame

    def _quantum(self) -> bytes:
        if self._layout == "mono":
            raw = bytes(self._pending[:FRAME_BYTES])
            del self._pending[: len(raw)]
            return downmix_mono(raw + bytes(FRAME_BYTES - len(raw)))
        raw = bytes(self._pending[:FRAME_BYTES])
        del self._pending[: len(raw)]
        return raw + bytes(FRAME_BYTES - len(raw))


class JitterBuffer:
    """Bounded inbound quanta: 40 ms target, 120 ms cap, oldest dropped first."""

    def __init__(self) -> None:
        self._quanta: deque[bytes] = deque()
        self.primed = False
        self.dropped = 0

    def push(self, quantum: bytes) -> None:
        self._quanta.append(quantum)
        while len(self._quanta) > JITTER_CAP_QUANTA:
            self._quanta.popleft()
            self.dropped += 1

    def ready(self) -> bool:
        if not self.primed and len(self._quanta) >= JITTER_TARGET_QUANTA:
            self.primed = True
        return self.primed

    def pop(self) -> bytes | None:
        return self._quanta.popleft() if self._quanta else None

    def __len__(self) -> int:
        return len(self._quanta)


class InboundAudio:
    """Model audio -> canonical 48 kHz stereo 20 ms frames for Node."""

    def __init__(self, writer: FramedWriter) -> None:
        self._writer = writer
        self._resampler = av.AudioResampler(format="s16", layout="stereo", rate=PCM_RATE)
        self._buffer = bytearray()
        self.jitter = JitterBuffer()
        self.sequence = 0
        self.timestamp = 0

    def feed(self, frame: av.AudioFrame) -> None:
        for resampled in self._resampler.resample(frame):
            self._buffer.extend(pcm_bytes(resampled))
            while len(self._buffer) >= FRAME_BYTES:
                self.jitter.push(bytes(self._buffer[:FRAME_BYTES]))
                del self._buffer[:FRAME_BYTES]

    async def consume(self, track: MediaStreamTrack) -> None:
        try:
            while True:
                self.feed(await track.recv())
        except MediaStreamError:
            return
        except Exception:  # media boundary: surface the failure instead of dying silently
            logging.getLogger("rtc-peer").exception("inbound audio consumer stopped")
            return

    async def pump(self) -> None:
        loop = asyncio.get_running_loop()
        deadline = loop.time()
        while True:
            deadline += FRAME_MS / 1000
            await asyncio.sleep(max(0.0, deadline - loop.time()))
            if not self.jitter.ready():
                continue
            quantum = self.jitter.pop() or bytes(FRAME_BYTES)
            self._writer.send(KIND_AUDIO_OUT, struct.pack(">II", self.sequence, self.timestamp) + quantum)
            self.sequence += 1
            self.timestamp += FRAME_MS


class RtcSession:
    def __init__(self, writer: FramedWriter) -> None:
        self._writer = writer
        # Host candidates only: aiortc otherwise defaults to a public Google STUN server, which
        # would add a 5 s gather timeout and leak a network query from a loopback sidecar.
        self._pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.track = AudioOutTrack()
        self._inbound = InboundAudio(writer)
        self._tasks: list[asyncio.Task] = []
        self._offer = None
        self._pc.addTrack(self.track)
        self._channel = self._pc.createDataChannel("oai-events")
        self._pc.on("connectionstatechange", self._on_state)
        self._pc.on("track", self._on_track)
        self._channel.on("open", lambda: self._send({"type": "channel", "state": "open"}))
        self._channel.on("close", lambda: self._send({"type": "channel", "state": "closed"}))
        self._channel.on("message", self._on_message)

    def _send(self, message: dict) -> None:
        self._writer.send_json(message)

    def _on_state(self) -> None:
        self._send({"type": "state", "state": self._pc.connectionState})

    def _on_track(self, track: MediaStreamTrack) -> None:
        if track.kind != "audio":
            return
        self._tasks.append(asyncio.create_task(self._inbound.consume(track)))
        self._tasks.append(asyncio.create_task(self._inbound.pump()))

    def _on_message(self, data) -> None:
        text = data.decode("utf-8", "replace") if isinstance(data, bytes) else data
        try:
            parsed = json.loads(text)
        except ValueError:
            self._send({"type": "oai_event_raw", "data": text})
            return
        if isinstance(parsed, dict):
            self._send({"type": "oai_event", "event": parsed})
        else:
            self._send({"type": "oai_event_raw", "data": text})

    def push_audio(self, body: bytes) -> None:
        if len(body) <= 4 or (len(body) - 4) % 4:
            self.track.dropped_bytes += len(body)
            return
        generation = struct.unpack(">I", body[:4])[0]
        self.track.push(generation, body[4:])

    async def handle(self, message: dict) -> dict:
        command = message.get("command")
        params = message.get("params") or {}
        if command == "create_offer":
            return await self.create_offer()
        if command == "set_answer":
            return await self.set_answer(params)
        if command == "send_event":
            return self.send_event(params)
        if command == "flush_outbound":
            return self.flush_outbound(params)
        if command == "stats":
            return self.stats()
        if command == "close":
            return {"closing": True}
        raise OperationError("RTC_BAD_COMMAND", f"unknown command {command!r}")

    async def create_offer(self) -> dict:
        if self._offer is not None:
            raise OperationError("RTC_BAD_STATE", "offer already created")
        offer = await self._pc.createOffer()
        await self._pc.setLocalDescription(offer)
        deadline = asyncio.get_running_loop().time() + 10
        while self._pc.iceGatheringState != "complete":
            if asyncio.get_running_loop().time() > deadline:
                raise OperationError("RTC_OFFER_FAILED", "ICE gathering did not complete")
            await asyncio.sleep(0.02)
        self._offer = self._pc.localDescription
        return {"type": self._offer.type, "sdp": self._offer.sdp}

    async def set_answer(self, params: dict) -> dict:
        if self._offer is None:
            raise OperationError("RTC_BAD_STATE", "set_answer before create_offer")
        if self._pc.remoteDescription is not None:
            raise OperationError("RTC_BAD_STATE", "remote description already set")
        sdp = params.get("sdp")
        if not isinstance(sdp, str) or not sdp.startswith("v=0"):
            raise OperationError("RTC_BAD_ARGUMENT", "answer sdp is missing")
        if params.get("type", "answer") != "answer":
            raise OperationError("RTC_BAD_ARGUMENT", "expected an answer description")
        await self._pc.setRemoteDescription(RTCSessionDescription(sdp=sdp, type="answer"))
        return {"applied": True}

    def send_event(self, params: dict) -> dict:
        event = params.get("event")
        if not isinstance(event, dict) or not isinstance(event.get("type"), str):
            raise OperationError("RTC_BAD_ARGUMENT", "event must be an object with a string type")
        if event["type"] in FORBIDDEN_EVENTS:
            raise OperationError("RTC_UNSUPPORTED_EVENT", f"{event['type']} is not part of Realtime V3")
        if self._channel.readyState != "open":
            raise OperationError("RTC_BAD_STATE", f"oai-events is {self._channel.readyState}")
        self._channel.send(json.dumps(event, separators=(",", ":"), ensure_ascii=False))
        return {"sent": event["type"]}

    def flush_outbound(self, params: dict) -> dict:
        generation = params.get("gen")
        if not isinstance(generation, int) or generation < 1:
            raise OperationError("RTC_BAD_ARGUMENT", "flush_outbound needs an integer gen >= 1")
        self.track.flush(generation)
        return {"gen": self.track.generation}

    def stats(self) -> dict:
        return {
            "outbound": {
                "generation": self.track.generation,
                "pendingBytes": self.track.pending_bytes,
                "acceptedBytes": self.track.accepted_bytes,
                "droppedBytes": self.track.dropped_bytes,
                "framesSent": self.track.frames_sent,
            },
            "inbound": {
                "primed": self._inbound.jitter.primed,
                "queuedQuanta": len(self._inbound.jitter),
                "droppedQuanta": self._inbound.jitter.dropped,
                "sequence": self._inbound.sequence,
                "timestamp": self._inbound.timestamp,
            },
            "connection": self._pc.connectionState,
            "channel": self._channel.readyState,
        }

    async def close(self) -> None:
        for task in self._tasks:
            task.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        try:
            self._channel.close()
        except InvalidStateError:  # the channel never opened
            pass
        await self._pc.close()


def env_receipt() -> dict:
    return {
        "discordToken": bool(os.environ.get("SUSEMI_VOICE_DISCORD_TOKEN") or os.environ.get("DISCORD_TOKEN")),
        "openaiKey": bool(os.environ.get("OPENAI_API_KEY")),
        "codexApiKey": bool(os.environ.get("CODEX_API_KEY")),
    }


async def run() -> int:
    level = os.environ.get("RTC_LOG_LEVEL", "WARNING").upper()
    logging.basicConfig(level=level, stream=sys.stderr)
    logging.getLogger("aiortc").setLevel(level)
    if os.environ.get("RTC_FAULTHANDLER"):
        import faulthandler
        faulthandler.dump_traceback_later(4, repeat=True)
    loop = asyncio.get_running_loop()
    writer = FramedWriter(sys.stdout.fileno())
    inbox: asyncio.Queue = asyncio.Queue()
    threading.Thread(target=read_frames, args=(sys.stdin.fileno(), loop, inbox), daemon=True).start()
    session = RtcSession(writer)
    writer.send_json({
        "type": "ready",
        "pid": os.getpid(),
        "python": platform.python_version(),
        "aiortc": aiortc.__version__,
        "av": av.__version__,
        "layout": {"sampleRate": PCM_RATE, "channels": PCM_CHANNELS, "frameMs": FRAME_MS, "frameBytes": FRAME_BYTES},
        "env": env_receipt(),
    })
    try:
        while True:
            item = await inbox.get()
            if item is None:
                break
            kind, body = item
            if kind == KIND_AUDIO_IN:
                session.push_audio(body)
                continue
            if kind != KIND_CONTROL:
                continue
            request_id = None
            try:
                message = json.loads(body.decode("utf-8"))
                request_id = message.get("id")
                result = await session.handle(message)
                writer.send_json({"type": "result", "id": request_id, "ok": True, "result": result})
                if message.get("command") == "close":
                    break
            except OperationError as error:
                writer.send_json({"type": "result", "id": request_id, "ok": False,
                                  "error": {"code": error.code, "message": str(error)}})
            except Exception as error:  # command boundary: one bad command must not kill the call
                writer.send_json({"type": "result", "id": request_id, "ok": False,
                                  "error": {"code": "RTC_INTERNAL", "message": f"{type(error).__name__}: {error}"}})
    finally:
        try:
            await asyncio.wait_for(session.close(), TEARDOWN_TIMEOUT_S)
        except asyncio.TimeoutError:
            logging.getLogger("rtc-peer").warning("peer teardown exceeded %.0f s; exiting anyway", TEARDOWN_TIMEOUT_S)
        except Exception:  # boundary: teardown must not keep the sidecar alive
            logging.getLogger("rtc-peer").exception("peer teardown failed")
        writer.close()
    return 0


def main() -> int:
    try:
        return asyncio.run(run())
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
