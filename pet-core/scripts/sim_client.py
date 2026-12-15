#!/usr/bin/env python3
"""Standalone WebSocket simulator & P0/P1 end-to-end verification client for pet-core.

Usage:
    # Spawn an isolated temporary pet-core uvicorn server and run all P0 checks:
    uv run python scripts/sim_client.py --spawn-server --check-p0

    # Spawn an isolated temporary pet-core uvicorn server and run all P1 checks:
    uv run python scripts/sim_client.py --spawn-server --check-p1

    # Run checks against an already running pet-core server:
    uv run python scripts/sim_client.py --url ws://127.0.0.1:8765/ws/pet --check-p1
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import math
import os
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import websockets

# Ensure pet-core/ is importable when invoked as `python scripts/sim_client.py`.
_PET_CORE_ROOT = Path(__file__).resolve().parent.parent
if str(_PET_CORE_ROOT) not in sys.path:
    sys.path.insert(0, str(_PET_CORE_ROOT))

from app.protocol.schemas import (  # noqa: E402
    AUDIO_CHANNELS,
    AUDIO_SAMPLE_RATE,
    PCM_20MS_BYTES,
    AbortAckFrame,
    AbortFrame,
    Action,
    AudioCodec,
    AudioEndFrame,
    AudioEndReason,
    AudioStartFrame,
    DeviceCapabilities,
    DeviceProfile,
    Emotion,
    ErrorFrame,
    EventFrame,
    EventName,
    EventPayload,
    HelloAckFrame,
    HelloFrame,
    IntentFrame,
    PingFrame,
    PongFrame,
    ServerFrame,
    SourceLayer,
    parse_server_frame,
)

DEFAULT_WS_URL = "ws://127.0.0.1:8765/ws/pet"
DEFAULT_DEVICE_ID = "sim_pc_01"


@dataclass
class CheckResult:
    """Single automated verification step outcome."""

    name: str
    passed: bool
    detail: str


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        return int(sock.getsockname()[1])


def _make_synthetic_speech_pcm(
    duration_ms: int = 240,
    *,
    amplitude: int = 6000,
    freq_hz: float = 440.0,
) -> bytes:
    """Synthesize valid 16kHz s16le Mono PCM sine wave with high RMS for MockASR."""
    num_samples = int(round((duration_ms / 1000.0) * AUDIO_SAMPLE_RATE))
    samples = [
        int(round(amplitude * math.sin(2.0 * math.pi * freq_hz * i / AUDIO_SAMPLE_RATE)))
        for i in range(num_samples)
    ]
    return struct.pack(f"<{num_samples}h", *samples)


def _slice_pcm_frames(pcm_bytes: bytes, frame_bytes: int = PCM_20MS_BYTES) -> list[bytes]:
    return [
        pcm_bytes[offset : offset + frame_bytes]
        for offset in range(0, len(pcm_bytes), frame_bytes)
    ]


class SpawnedPetCoreServer:
    """Context manager launching a temporary uvicorn pet-core instance on an ephemeral port."""

    def __init__(self, *, token_delay_ms: int = 20, tts_chunk_delay_ms: int = 5) -> None:
        self._token_delay_ms = max(0, int(token_delay_ms))
        self._tts_chunk_delay_ms = max(0, int(tts_chunk_delay_ms))
        self._tmpdir: tempfile.TemporaryDirectory[str] | None = None
        self._proc: subprocess.Popen[str] | None = None
        self.port: int = 0
        self.db_path: Path | None = None

    @property
    def http_base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def ws_url(self) -> str:
        return f"ws://127.0.0.1:{self.port}/ws/pet"

    async def start(self, startup_timeout_sec: float = 12.0) -> None:
        self.port = _find_free_port()
        self._tmpdir = tempfile.TemporaryDirectory(prefix="pet_core_sim_")
        self.db_path = Path(self._tmpdir.name) / "sim_pet_core.db"

        env = os.environ.copy()
        env["PET_DB_PATH"] = str(self.db_path)
        env["LLM_PROVIDER"] = "mock"
        env["LLM_API_KEY"] = ""
        env["MOCK_LLM_TOKEN_DELAY_MS"] = str(self._token_delay_ms)
        env["ASR_PROVIDER"] = "mock"
        env["TTS_PROVIDER"] = "mock"
        env["MOCK_TTS_CHUNK_DELAY_MS"] = str(self._tts_chunk_delay_ms)
        env["MEMORY_EXTRACTOR_MODE"] = "auto"

        cmd = [
            sys.executable,
            "-m",
            "uvicorn",
            "app.main:app",
            "--host",
            "127.0.0.1",
            "--port",
            str(self.port),
            "--log-level",
            "warning",
        ]
        self._proc = subprocess.Popen(
            cmd,
            cwd=str(_PET_CORE_ROOT),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )

        deadline = time.monotonic() + startup_timeout_sec
        health_url = f"{self.http_base_url}/health"
        async with httpx.AsyncClient(timeout=1.0) as client:
            while time.monotonic() < deadline:
                if self._proc.poll() is not None:
                    stdout, stderr = self._proc.communicate(timeout=2.0)
                    raise RuntimeError(
                        f"Spawned pet-core exited prematurely (rc={self._proc.returncode}).\n"
                        f"stdout: {stdout}\nstderr: {stderr}"
                    )
                try:
                    resp = await client.get(health_url)
                    if resp.status_code == 200 and resp.json().get("status") == "ok":
                        return
                except Exception:
                    pass
                await asyncio.sleep(0.05)

        await self.stop()
        raise TimeoutError(
            f"Timed out after {startup_timeout_sec:g}s waiting for {health_url}"
        )

    async def stop(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                await asyncio.to_thread(proc.wait, 5.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                await asyncio.to_thread(proc.wait, 2.0)
        if proc is not None:
            if proc.stdout is not None:
                proc.stdout.close()
            if proc.stderr is not None:
                proc.stderr.close()

        tmpdir = self._tmpdir
        self._tmpdir = None
        self.db_path = None
        if tmpdir is not None:
            tmpdir.cleanup()

    async def __aenter__(self) -> SpawnedPetCoreServer:
        await self.start()
        return self

    async def __aexit__(self, exc_type: object, exc: object, tb: object) -> None:
        await self.stop()


async def _recv_any(ws: Any, *, timeout: float = 5.0) -> ServerFrame | bytes:
    """Receive either a parsed JSON ServerFrame or raw Binary PCM audio bytes."""
    raw = await asyncio.wait_for(ws.recv(), timeout=timeout)
    if isinstance(raw, bytes):
        return raw
    if isinstance(raw, str):
        return parse_server_frame(raw)
    raise AssertionError(f"Unexpected WebSocket payload type: {type(raw).__name__}")


async def _recv_server_frame(ws: Any, *, timeout: float = 5.0) -> ServerFrame:
    """Receive the next JSON ServerFrame, transparently skipping P1 binary audio frames."""
    deadline = time.monotonic() + timeout
    while True:
        remaining = max(0.05, deadline - time.monotonic())
        raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
        if isinstance(raw, bytes):
            if len(raw) % 2 != 0:
                raise AssertionError(f"Received unaligned binary PCM frame ({len(raw)} bytes)")
            continue
        if not isinstance(raw, str):
            raise AssertionError(f"Expected JSON text frame, received {type(raw).__name__}")
        return parse_server_frame(raw)


async def _drain_pending(ws: Any, *, quiet_sec: float = 0.05) -> None:
    """Drain any trailing state_sync / audio frames so the next check starts cleanly."""
    while True:
        try:
            await asyncio.wait_for(ws.recv(), timeout=quiet_sec)
        except TimeoutError:
            return


async def run_p0_checks(ws_url: str, *, device_id: str = DEFAULT_DEVICE_ID) -> list[CheckResult]:
    """Execute the 5 automated P0 checks over a live WebSocket connection."""
    results: list[CheckResult] = []

    async with websockets.connect(ws_url) as ws:
        # ------------------------------------------------------------------
        # Check 1: Handshake -> hello_ack with pet_state
        # ------------------------------------------------------------------
        hello = HelloFrame(
            device_id=device_id,
            profile=DeviceProfile.PC_DESKTOP,
            capabilities=DeviceCapabilities(
                audio_in=AudioCodec.PCM_16K,
                audio_out=AudioCodec.PCM_16K,
                screen=True,
                servo_dof=0,
            ),
        )
        await ws.send(hello.model_dump_json())
        ack_frame = await _recv_server_frame(ws, timeout=5.0)
        if not isinstance(ack_frame, HelloAckFrame):
            results.append(
                CheckResult(
                    "1. Handshake (hello -> hello_ack)",
                    False,
                    f"Expected HelloAckFrame, got {type(ack_frame).__name__}",
                )
            )
            return results

        has_state = (
            ack_frame.device_id == device_id
            and ack_frame.state is not None
            and device_id in ack_frame.state.online_devices
        )
        results.append(
            CheckResult(
                "1. Handshake (hello -> hello_ack)",
                has_state,
                (
                    f"session_id={ack_frame.session_id} "
                    f"emotion={ack_frame.state.current_emotion.value} "
                    f"energy={ack_frame.state.energy} affinity={ack_frame.state.affinity}"
                ),
            )
        )

        # ------------------------------------------------------------------
        # Check 2: L1 pet_head (intensity=0.7) < 200ms, L1, happy, is_final
        # ------------------------------------------------------------------
        pet_event = EventFrame(
            name=EventName.PET_HEAD,
            source="debug_panel",
            payload=EventPayload(intensity=0.7),
        )
        t0 = time.perf_counter()
        await ws.send(pet_event.model_dump_json())

        l1_intent: IntentFrame | None = None
        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            frame = await _recv_server_frame(ws, timeout=max(0.1, deadline - time.monotonic()))
            if isinstance(frame, IntentFrame):
                l1_intent = frame
                break
        l1_ms = (time.perf_counter() - t0) * 1000.0

        l1_ok = (
            l1_intent is not None
            and l1_ms < 200.0
            and l1_intent.source_layer == SourceLayer.L1
            and l1_intent.emotion == Emotion.HAPPY
            and l1_intent.is_final is True
        )
        results.append(
            CheckResult(
                "2. L1 pet_head reflex (<200ms)",
                l1_ok,
                (
                    f"rtt={l1_ms:.1f}ms layer={l1_intent.source_layer.value} "
                    f"emotion={l1_intent.emotion.value} action={l1_intent.action.value} "
                    f"is_final={l1_intent.is_final}"
                    if l1_intent is not None
                    else f"No IntentFrame received within 2s (elapsed={l1_ms:.1f}ms)"
                ),
            )
        )
        await _drain_pending(ws)

        # ------------------------------------------------------------------
        # Check 3: L2 text_input -> thinking (seq=0) -> parsed deltas -> is_final
        # ------------------------------------------------------------------
        text_event = EventFrame(
            name=EventName.TEXT_INPUT,
            source="keyboard",
            payload=EventPayload(text="今天好累啊"),
        )
        t0 = time.perf_counter()
        await ws.send(text_event.model_dump_json())

        l2_frames: list[IntentFrame] = []
        thinking_ms: float | None = None
        active_turn_id: str | None = None
        deadline = time.monotonic() + 10.0

        while time.monotonic() < deadline:
            frame = await _recv_server_frame(ws, timeout=max(0.1, deadline - time.monotonic()))
            if isinstance(frame, ErrorFrame):
                raise AssertionError(f"Unexpected ErrorFrame during L2 check: {frame}")
            if isinstance(frame, IntentFrame):
                if active_turn_id is None:
                    active_turn_id = frame.turn_id
                    thinking_ms = (time.perf_counter() - t0) * 1000.0
                if frame.turn_id == active_turn_id:
                    l2_frames.append(frame)
                    if frame.is_final:
                        break

        full_text = "".join(f.speech_text for f in l2_frames)
        seqs = [f.seq for f in l2_frames]
        seq_strict = seqs == list(range(len(l2_frames)))
        first_is_thinking = (
            len(l2_frames) >= 2
            and l2_frames[0].seq == 0
            and l2_frames[0].emotion == Emotion.THINKING
            and l2_frames[0].action == Action.NONE
            and l2_frames[0].speech_text == ""
            and l2_frames[0].is_final is False
        )
        parsed_frame_ok = (
            len(l2_frames) >= 2
            and l2_frames[1].seq == 1
            and l2_frames[1].emotion != Emotion.THINKING
        )
        later_actions_none = all(f.action == Action.NONE for f in l2_frames if f.seq >= 2)
        no_raw_prefix_leak = "[emotion:" not in full_text and "|action:" not in full_text
        ended_cleanly = bool(l2_frames) and l2_frames[-1].is_final and not l2_frames[-1].aborted

        l2_ok = (
            first_is_thinking
            and parsed_frame_ok
            and seq_strict
            and later_actions_none
            and no_raw_prefix_leak
            and bool(full_text.strip())
            and ended_cleanly
        )
        results.append(
            CheckResult(
                "3. L2 text_input streaming & prefix stripping",
                l2_ok,
                (
                    f"turn_id={active_turn_id} thinking={thinking_ms:.1f}ms "
                    f"frames={len(l2_frames)} emotion={l2_frames[1].emotion.value} "
                    f"action={l2_frames[1].action.value} text={full_text!r}"
                    if len(l2_frames) >= 2 and thinking_ms is not None
                    else f"Insufficient L2 frames received: {len(l2_frames)}"
                ),
            )
        )
        await _drain_pending(ws)

        # ------------------------------------------------------------------
        # Check 4: ping -> pong
        # ------------------------------------------------------------------
        ping_ts = int(time.time())
        await ws.send(PingFrame(ts=ping_ts).model_dump_json())
        pong_frame: PongFrame | None = None
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            frame = await _recv_server_frame(ws, timeout=max(0.1, deadline - time.monotonic()))
            if isinstance(frame, PongFrame):
                pong_frame = frame
                break

        pong_ok = pong_frame is not None and pong_frame.ts == ping_ts
        results.append(
            CheckResult(
                "4. Heartbeat (ping -> pong)",
                pong_ok,
                f"ts={pong_frame.ts}" if pong_frame is not None else "No PongFrame received",
            )
        )

        # ------------------------------------------------------------------
        # Check 5: abort mid-stream -> aborted terminal intent + abort_ack
        # ------------------------------------------------------------------
        abort_prompt = EventFrame(
            name=EventName.TEXT_INPUT,
            source="keyboard",
            payload=EventPayload(text="今天特别开心，陪我聊一会吧"),
        )
        await ws.send(abort_prompt.model_dump_json())

        abort_turn_id: str | None = None
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            frame = await _recv_server_frame(ws, timeout=max(0.1, deadline - time.monotonic()))
            if isinstance(frame, IntentFrame) and frame.seq == 0:
                abort_turn_id = frame.turn_id
                break

        if abort_turn_id is None:
            results.append(
                CheckResult(
                    "5. Mid-stream abort (abort -> abort_ack)",
                    False,
                    "Did not receive seq=0 thinking IntentFrame to abort",
                )
            )
            return results

        abort_req = AbortFrame(turn_id=abort_turn_id, reason="user_barge_in")
        await ws.send(abort_req.model_dump_json())

        saw_aborted_final = False
        abort_ack: AbortAckFrame | None = None
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            frame = await _recv_server_frame(ws, timeout=max(0.1, deadline - time.monotonic()))
            if (
                isinstance(frame, IntentFrame)
                and frame.turn_id == abort_turn_id
                and frame.is_final
                and frame.aborted
            ):
                saw_aborted_final = True
            elif isinstance(frame, AbortAckFrame):
                abort_ack = frame
                break

        abort_ok = (
            abort_ack is not None
            and abort_ack.turn_id == abort_turn_id
            and abort_ack.cancelled is True
            and abort_ack.reason == "user_barge_in"
            and saw_aborted_final
        )
        results.append(
            CheckResult(
                "5. Mid-stream abort (abort -> abort_ack)",
                abort_ok,
                (
                    f"turn_id={abort_ack.turn_id} cancelled={abort_ack.cancelled} "
                    f"saw_aborted_final={saw_aborted_final} reason={abort_ack.reason}"
                    if abort_ack is not None
                    else "No AbortAckFrame received"
                ),
            )
        )

    return results


def _query_preference_memories(db_path: Path) -> list[tuple[str, str, int]]:
    """Read preference rows from the spawned server's SQLite DB for Check 4 verification."""
    conn = sqlite3.connect(str(db_path))
    try:
        cur = conn.execute(
            "SELECT category, content, importance FROM memories "
            "WHERE category = 'preference' ORDER BY id DESC"
        )
        return [(str(r[0]), str(r[1]), int(r[2])) for r in cur.fetchall()]
    finally:
        conn.close()


async def _wait_for_l2_turn_completion(
    ws: Any,
    *,
    timeout: float = 10.0,
) -> tuple[
    str | None,
    list[IntentFrame],
    AudioStartFrame | None,
    list[bytes],
    AudioEndFrame | None,
]:
    """Read an entire L2 turn (intents + audio frames) until terminal IntentFrame(is_final=True)."""
    active_turn_id: str | None = None
    l2_intents: list[IntentFrame] = []
    audio_start: AudioStartFrame | None = None
    binary_chunks: list[bytes] = []
    audio_end: AudioEndFrame | None = None
    deadline = time.monotonic() + timeout

    while time.monotonic() < deadline:
        item = await _recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
        if isinstance(item, bytes):
            binary_chunks.append(item)
            continue
        if isinstance(item, ErrorFrame):
            raise AssertionError(f"Unexpected ErrorFrame during L2 turn: {item}")
        if isinstance(item, AudioStartFrame):
            audio_start = item
        elif isinstance(item, AudioEndFrame):
            audio_end = item
        elif isinstance(item, IntentFrame) and item.source_layer == SourceLayer.L2:
            if active_turn_id is None:
                active_turn_id = item.turn_id
            if item.turn_id == active_turn_id:
                l2_intents.append(item)
                if item.is_final:
                    break

    return active_turn_id, l2_intents, audio_start, binary_chunks, audio_end


async def run_p1_checks(
    ws_url: str,
    *,
    device_id: str = DEFAULT_DEVICE_ID,
    db_path: Path | None = None,
) -> list[CheckResult]:
    """Execute the 4 automated P1 voice, barge-in, and long-term memory checks."""
    results: list[CheckResult] = []
    speech_frames = _slice_pcm_frames(_make_synthetic_speech_pcm(240), PCM_20MS_BYTES)

    async with websockets.connect(ws_url) as ws:
        hello = HelloFrame(
            device_id=device_id,
            profile=DeviceProfile.PC_DESKTOP,
            capabilities=DeviceCapabilities(
                audio_in=AudioCodec.PCM_16K,
                audio_out=AudioCodec.PCM_16K,
                screen=True,
                servo_dof=0,
            ),
        )
        await ws.send(hello.model_dump_json())
        ack_frame = await _recv_server_frame(ws, timeout=5.0)
        if not isinstance(ack_frame, HelloAckFrame):
            results.append(
                CheckResult(
                    "0. Handshake",
                    False,
                    f"Expected HelloAckFrame, got {type(ack_frame).__name__}",
                )
            )
            return results

        # ------------------------------------------------------------------
        # Check 1: All-zero silence PCM uplink -> no LLM intent emitted
        # ------------------------------------------------------------------
        await ws.send(
            AudioStartFrame(
                codec=AudioCodec.PCM_16K,
                sample_rate=AUDIO_SAMPLE_RATE,
                channels=AUDIO_CHANNELS,
                frame_ms=20,
            ).model_dump_json()
        )
        for _ in range(5):
            await ws.send(b"\x00" * PCM_20MS_BYTES)
        await ws.send(AudioEndFrame(reason=AudioEndReason.SPEECH_END).model_dump_json())
        await ws.send(PingFrame(ts=1001).model_dump_json())

        silence_l2_intents: list[IntentFrame] = []
        silence_system_intents: list[IntentFrame] = []
        silence_binary_count = 0
        silence_audio_starts = 0
        silence_errors: list[ErrorFrame] = []
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            item = await _recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
            if isinstance(item, bytes):
                silence_binary_count += 1
            elif isinstance(item, ErrorFrame):
                silence_errors.append(item)
            elif isinstance(item, AudioStartFrame):
                silence_audio_starts += 1
            elif isinstance(item, IntentFrame):
                if item.source_layer == SourceLayer.L2:
                    silence_l2_intents.append(item)
                elif item.source_layer == SourceLayer.SYSTEM:
                    silence_system_intents.append(item)
            elif isinstance(item, PongFrame) and item.ts == 1001:
                break

        saw_reset_idle = any(
            f.emotion in (Emotion.IDLE, Emotion.SLEEPY) and f.is_final
            for f in silence_system_intents
        )
        silence_ok = (
            len(silence_l2_intents) == 0
            and silence_binary_count == 0
            and silence_audio_starts == 0
            and len(silence_errors) == 0
            and saw_reset_idle
        )
        results.append(
            CheckResult(
                "1. Silence PCM uplink -> no LLM intent emitted",
                silence_ok,
                (
                    f"l2_intents={len(silence_l2_intents)} binary={silence_binary_count} "
                    f"reset_idle={saw_reset_idle} errors={len(silence_errors)}"
                ),
            )
        )
        await _drain_pending(ws)

        # ------------------------------------------------------------------
        # Check 2: Synthetic speech PCM -> ASR -> L2 -> streaming 640B PCM (<500ms)
        # ------------------------------------------------------------------
        await ws.send(
            AudioStartFrame(
                codec=AudioCodec.PCM_16K,
                sample_rate=AUDIO_SAMPLE_RATE,
                channels=AUDIO_CHANNELS,
                frame_ms=20,
            ).model_dump_json()
        )
        for chunk in speech_frames:
            await ws.send(chunk)

        t_speech_end = time.perf_counter()
        await ws.send(AudioEndFrame(reason=AudioEndReason.SPEECH_END).model_dump_json())

        active_turn_id: str | None = None
        l2_intents: list[IntentFrame] = []
        audio_start_frame: AudioStartFrame | None = None
        audio_end_frame: AudioEndFrame | None = None
        binary_chunks: list[bytes] = []
        first_audio_ms: float | None = None
        event_order: list[str] = []
        deadline = time.monotonic() + 10.0

        while time.monotonic() < deadline:
            item = await _recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
            if isinstance(item, bytes):
                if first_audio_ms is None:
                    first_audio_ms = (time.perf_counter() - t_speech_end) * 1000.0
                    event_order.append("first_binary")
                binary_chunks.append(item)
                continue
            if isinstance(item, ErrorFrame):
                raise AssertionError(f"Unexpected ErrorFrame during P1 voice loop: {item}")
            if isinstance(item, AudioStartFrame):
                audio_start_frame = item
                event_order.append("audio_start")
            elif isinstance(item, AudioEndFrame):
                audio_end_frame = item
                event_order.append("audio_end")
            elif isinstance(item, IntentFrame) and item.source_layer == SourceLayer.L2:
                if active_turn_id is None:
                    active_turn_id = item.turn_id
                if item.turn_id == active_turn_id:
                    l2_intents.append(item)
                    if item.is_final:
                        event_order.append("intent_final")
                        break

        full_voice_text = "".join(f.speech_text for f in l2_intents)
        order_ok = event_order == ["audio_start", "first_binary", "audio_end", "intent_final"]
        voice_ok = (
            active_turn_id is not None
            and audio_start_frame is not None
            and audio_start_frame.turn_id == active_turn_id
            and audio_start_frame.codec == AudioCodec.PCM_16K
            and audio_start_frame.sample_rate == AUDIO_SAMPLE_RATE
            and audio_start_frame.channels == AUDIO_CHANNELS
            and audio_start_frame.frame_ms == 20
            and len(binary_chunks) >= 2
            and all(len(c) == PCM_20MS_BYTES for c in binary_chunks)
            and audio_end_frame is not None
            and audio_end_frame.turn_id == active_turn_id
            and audio_end_frame.reason == AudioEndReason.COMPLETED
            and bool(l2_intents)
            and l2_intents[-1].is_final is True
            and l2_intents[-1].aborted is False
            and bool(full_voice_text.strip())
            and "[emotion:" not in full_voice_text
            and order_ok
            and first_audio_ms is not None
            and first_audio_ms < 500.0
        )
        results.append(
            CheckResult(
                "2. Synthetic PCM speech -> ASR -> L2 -> 640B PCM (<500ms)",
                voice_ok,
                (
                    f"turn_id={active_turn_id} e2e_first_audio_ms={first_audio_ms:.1f}ms "
                    f"pcm_frames={len(binary_chunks)}x640B order={event_order} "
                    f"text={full_voice_text!r}"
                    if first_audio_ms is not None
                    else f"Missing audio frames (order={event_order})"
                ),
            )
        )
        await _drain_pending(ws)

        # ------------------------------------------------------------------
        # Check 3: Mid-TTS barge-in right after first Binary PCM frame (<200ms)
        # ------------------------------------------------------------------
        await ws.send(
            AudioStartFrame(
                codec=AudioCodec.PCM_16K,
                sample_rate=AUDIO_SAMPLE_RATE,
                channels=AUDIO_CHANNELS,
                frame_ms=20,
            ).model_dump_json()
        )
        for chunk in speech_frames:
            await ws.send(chunk)
        await ws.send(AudioEndFrame(reason=AudioEndReason.SPEECH_END).model_dump_json())

        barge_turn_id: str | None = None
        saw_first_pcm = False
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            item = await _recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
            if isinstance(item, AudioStartFrame):
                barge_turn_id = item.turn_id
            elif isinstance(item, bytes) and barge_turn_id is not None:
                saw_first_pcm = True
                break

        if not saw_first_pcm or barge_turn_id is None:
            results.append(
                CheckResult(
                    "3. Mid-TTS barge-in (<200ms)",
                    False,
                    "Did not receive first Binary PCM frame to barge-in",
                )
            )
            return results

        t_abort = time.perf_counter()
        await ws.send(
            AbortFrame(turn_id=barge_turn_id, reason="user_barge_in").model_dump_json()
        )

        abort_order: list[str] = []
        abort_ack: AbortAckFrame | None = None
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            item = await _recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
            if isinstance(item, bytes):
                continue
            if isinstance(item, AudioEndFrame) and item.turn_id == barge_turn_id:
                if item.reason == AudioEndReason.ABORTED:
                    abort_order.append("audio_end_aborted")
            elif (
                isinstance(item, IntentFrame)
                and item.turn_id == barge_turn_id
                and item.is_final
                and item.aborted
            ):
                abort_order.append("intent_aborted")
            elif isinstance(item, AbortAckFrame):
                abort_ack = item
                abort_order.append("abort_ack")
                break
        abort_ms = (time.perf_counter() - t_abort) * 1000.0

        # Barrier ping to verify zero trailing PCM/Intent frames leak after abort_ack.
        await ws.send(PingFrame(ts=1003).model_dump_json())
        leaked_binary = 0
        leaked_intent = 0
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            item = await _recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
            if isinstance(item, bytes):
                leaked_binary += 1
            elif isinstance(item, IntentFrame) and item.turn_id == barge_turn_id:
                leaked_intent += 1
            elif isinstance(item, PongFrame) and item.ts == 1003:
                break

        barge_ok = (
            abort_ack is not None
            and abort_ack.turn_id == barge_turn_id
            and abort_ack.cancelled is True
            and abort_order == ["audio_end_aborted", "intent_aborted", "abort_ack"]
            and abort_ms < 200.0
            and leaked_binary == 0
            and leaked_intent == 0
        )
        results.append(
            CheckResult(
                "3. Mid-TTS barge-in (<200ms)",
                barge_ok,
                (
                    f"turn_id={barge_turn_id} elapsed={abort_ms:.1f}ms "
                    f"order={abort_order} leaked_binary={leaked_binary} "
                    f"leaked_intent={leaked_intent}"
                ),
            )
        )
        await _drain_pending(ws)

        # ------------------------------------------------------------------
        # Check 4: 2-turn long-term memory ("我最喜欢喝燕麦拿铁" -> "推荐我喝点什么")
        # ------------------------------------------------------------------
        await ws.send(
            EventFrame(
                name=EventName.TEXT_INPUT,
                source="keyboard",
                payload=EventPayload(text="我最喜欢喝燕麦拿铁"),
            ).model_dump_json()
        )
        t1_id, t1_intents, _, _, _ = await _wait_for_l2_turn_completion(ws, timeout=10.0)
        await _drain_pending(ws)

        # Give background extraction task a short moment to commit to SQLite WAL.
        await asyncio.sleep(0.15)
        extracted_rows: list[tuple[str, str, int]] = []
        if db_path is not None and db_path.exists():
            extracted_rows = _query_preference_memories(db_path)

        await ws.send(
            EventFrame(
                name=EventName.TEXT_INPUT,
                source="keyboard",
                payload=EventPayload(text="推荐我喝点什么"),
            ).model_dump_json()
        )
        t2_id, t2_intents, _, _, _ = await _wait_for_l2_turn_completion(ws, timeout=10.0)
        await _drain_pending(ws)

        t1_ok = (
            t1_id is not None
            and bool(t1_intents)
            and t1_intents[-1].is_final is True
            and not t1_intents[-1].aborted
        )
        t2_ok = (
            t2_id is not None
            and bool(t2_intents)
            and t2_intents[-1].is_final is True
            and not t2_intents[-1].aborted
        )
        db_mem_ok = True
        db_detail = "external_server"
        if db_path is not None:
            matched = [row for row in extracted_rows if "燕麦拿铁" in row[1]]
            db_mem_ok = len(matched) >= 1
            db_detail = (
                f"sqlite_pref_matches={len(matched)} ({matched[0][1]!r})"
                if matched
                else "sqlite_pref_matches=0"
            )

        mem_ok = t1_ok and t2_ok and db_mem_ok
        results.append(
            CheckResult(
                "4. 2-turn long-term memory (extract + recall)",
                mem_ok,
                f"turn1={t1_id} turn2={t2_id} {db_detail}",
            )
        )

    return results


async def run_interactive(ws_url: str, *, device_id: str = DEFAULT_DEVICE_ID) -> int:
    """Simple interactive CLI loop to send pet_head / shake / text / abort / ping manually."""
    async with websockets.connect(ws_url) as ws:
        hello = HelloFrame(
            device_id=device_id,
            profile=DeviceProfile.PC_DESKTOP,
            capabilities=DeviceCapabilities(screen=True, servo_dof=0),
        )
        await ws.send(hello.model_dump_json())
        print(f"Connected to {ws_url} as {device_id}")
        print("Commands: pet | shake | brake | off | ping | abort | <text> | quit")

        async def _reader() -> None:
            try:
                async for raw in ws:
                    if isinstance(raw, str):
                        print(f"<< {raw}")
                    else:
                        print(f"<< <binary {len(raw)} bytes>")
            except websockets.ConnectionClosed:
                return

        reader_task = asyncio.create_task(_reader())
        try:
            while True:
                line = await asyncio.to_thread(input, "pet> ")
                cmd = line.strip()
                if not cmd:
                    continue
                if cmd in {"quit", "exit", "q"}:
                    break
                if cmd == "pet":
                    payload: dict[str, Any] = EventFrame(
                        name=EventName.PET_HEAD,
                        source="debug_panel",
                        payload=EventPayload(intensity=0.7),
                    ).model_dump()
                elif cmd == "shake":
                    payload = EventFrame(
                        name=EventName.SHAKE,
                        source="debug_panel",
                        payload=EventPayload(intensity=0.8),
                    ).model_dump()
                elif cmd == "brake":
                    payload = EventFrame(
                        name=EventName.SHAKE,
                        source="imu_6axis",
                        payload=EventPayload(intensity=0.9, reason="hard_brake"),
                    ).model_dump()
                elif cmd == "off":
                    payload = EventFrame(
                        name=EventName.VEHICLE_IGNITION_OFF,
                        source="can_bus",
                        payload=EventPayload(reason="engine_stop"),
                    ).model_dump()
                elif cmd == "ping":
                    payload = PingFrame(ts=int(time.time())).model_dump()
                elif cmd == "abort":
                    payload = AbortFrame(turn_id=None, reason="user_barge_in").model_dump()
                else:
                    payload = EventFrame(
                        name=EventName.TEXT_INPUT,
                        source="keyboard",
                        payload=EventPayload(text=cmd),
                    ).model_dump()
                await ws.send(json.dumps(payload, ensure_ascii=False))
        finally:
            reader_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await reader_task
    return 0


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Standalone WebSocket simulator & P0/P1 verification client for pet-core."
    )
    parser.add_argument(
        "--url",
        default=DEFAULT_WS_URL,
        help=f"Target WebSocket URL (default: {DEFAULT_WS_URL})",
    )
    parser.add_argument(
        "--device-id",
        default=DEFAULT_DEVICE_ID,
        help=f"Device ID for hello handshake (default: {DEFAULT_DEVICE_ID})",
    )
    parser.add_argument(
        "--spawn-server",
        action="store_true",
        help="Start an ephemeral local uvicorn pet-core server and shut it down cleanly on exit.",
    )
    parser.add_argument(
        "--check-p0",
        action="store_true",
        help="Run automated P0 end-to-end checks and exit 0 only if all checks pass.",
    )
    parser.add_argument(
        "--check-p1",
        action="store_true",
        help="Run automated P1 voice/barge-in/memory checks and exit 0 only if all checks pass.",
    )
    parser.add_argument(
        "--token-delay-ms",
        type=int,
        default=20,
        help="MockLLM per-chunk delay (ms) when --spawn-server is active (default: 20).",
    )
    return parser


def _print_summary(label: str, results: list[CheckResult], expected_count: int) -> bool:
    all_passed = all(r.passed for r in results) and len(results) == expected_count
    for item in results:
        status = "PASS" if item.passed else "FAIL"
        print(f"[{status}] {item.name}: {item.detail}")
    passed_count = sum(1 for r in results if r.passed)
    print(f"\n{label} Check Summary: {passed_count}/{len(results)} passed")
    return all_passed


async def _async_main(args: argparse.Namespace) -> int:
    run_p0 = bool(args.check_p0) or (bool(args.spawn_server) and not bool(args.check_p1))
    run_p1 = bool(args.check_p1)

    async def _execute(target_url: str, db_path: Path | None) -> int:
        if run_p0 or run_p1:
            overall_ok = True
            if run_p0:
                p0_results = await run_p0_checks(target_url, device_id=args.device_id)
                if not _print_summary("P0", p0_results, expected_count=5):
                    overall_ok = False
            if run_p1:
                p1_dev = f"{args.device_id}_p1" if run_p0 else args.device_id
                p1_results = await run_p1_checks(
                    target_url,
                    device_id=p1_dev,
                    db_path=db_path,
                )
                if not _print_summary("P1", p1_results, expected_count=4):
                    overall_ok = False
            return 0 if overall_ok else 1
        return await run_interactive(target_url, device_id=args.device_id)

    if args.spawn_server:
        async with SpawnedPetCoreServer(token_delay_ms=args.token_delay_ms) as server:
            print(f"Spawned temporary pet-core server at {server.ws_url}")
            return await _execute(server.ws_url, server.db_path)

    return await _execute(args.url, None)


def main() -> int:
    parser = _build_arg_parser()
    args = parser.parse_args()
    try:
        return asyncio.run(_async_main(args))
    except KeyboardInterrupt:
        return 130
    except Exception as exc:
        print(f"[ERROR] sim_client failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
