"""Comprehensive P1 E2E tests for streaming voice loop, concurrent TTS, barge-in,
latency telemetry, DND/system_idle perception, and 2-turn long-term memory recall.

Covers all Phase P1 DoD #1-#4 criteria from docs/design/roadmap.md §3.3.
"""

from __future__ import annotations

import asyncio
import logging
import math
import re
import socket
import struct
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
import uvicorn
import websockets

from app.config import Settings
from app.engine.orchestrator import Orchestrator
from app.engine.state_machine import StateMachine
from app.main import create_app
from app.memory.db import Database
from app.pipeline.asr_adapter import ASRAdapter, MockASRAdapter
from app.pipeline.audio_codec import compute_pcm16k_stats
from app.pipeline.llm_adapter import LLMAdapter, MockLLMAdapter
from app.pipeline.tts_adapter import MockSynthTTSAdapter, TTSAdapter, TTSError
from app.protocol.schemas import (
    AUDIO_CHANNELS,
    AUDIO_SAMPLE_RATE,
    MAX_BINARY_FRAME_BYTES,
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
    ErrorCode,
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

# ---------------------------------------------------------------------------
# Helpers & Test Doubles
# ---------------------------------------------------------------------------

_TURN_METRICS_RE = re.compile(
    r"\[turn_metrics\] "
    r"turn_id=(?P<turn_id>\S+) "
    r"asr_ms=(?P<asr_ms>-?\d+\.\d+) "
    r"llm_first_token_ms=(?P<llm_first_token_ms>-?\d+\.\d+) "
    r"tts_first_chunk_ms=(?P<tts_first_chunk_ms>-?\d+\.\d+) "
    r"e2e_first_audio_ms=(?P<e2e_first_audio_ms>-?\d+\.\d+) "
    r"e2e_total_ms=(?P<e2e_total_ms>-?\d+\.\d+) "
    r"aborted=(?P<aborted>true|false)"
)


def _make_sine_pcm(
    duration_ms: int,
    *,
    amplitude: int = 6000,
    freq_hz: float = 440.0,
) -> bytes:
    """Synthesize valid 16kHz / 16-bit s16le / Mono PCM sine audio."""
    num_samples = int(round((duration_ms / 1000.0) * AUDIO_SAMPLE_RATE))
    samples = [
        int(round(amplitude * math.sin(2.0 * math.pi * freq_hz * i / AUDIO_SAMPLE_RATE)))
        for i in range(num_samples)
    ]
    return struct.pack(f"<{num_samples}h", *samples)


def _make_constant_pcm(duration_ms: int, value: int) -> bytes:
    num_samples = int(round((duration_ms / 1000.0) * AUDIO_SAMPLE_RATE))
    return struct.pack(f"<{num_samples}h", *([value] * num_samples))


def _slice_20ms(pcm_bytes: bytes) -> list[bytes]:
    return [
        pcm_bytes[i : i + PCM_20MS_BYTES]
        for i in range(0, len(pcm_bytes), PCM_20MS_BYTES)
    ]


class _RecordingMockLLMAdapter(MockLLMAdapter):
    """MockLLMAdapter recording every LLM messages payload and finish timestamps."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.recorded_messages: list[list[dict[str, str]]] = []
        self.stream_finished_at: list[float] = []

    async def stream_chat(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> AsyncIterator[str]:
        self.recorded_messages.append([dict(m) for m in messages])
        try:
            async for chunk in super().stream_chat(messages, **kwargs):
                yield chunk
        finally:
            self.stream_finished_at.append(time.monotonic())


class _FailingTTSAdapter(TTSAdapter):
    """TTSAdapter that always raises TTSError to verify graceful text-stream isolation."""

    async def synthesize_stream(
        self,
        text: str,
        frame_ms: int = 20,
    ) -> AsyncIterator[bytes]:
        _ = (text, frame_ms)
        self.call_count += 1
        await asyncio.sleep(0)
        raise TTSError("Simulated upstream TTS failure")
        yield b""  # pragma: no cover


class _ClosableMockASR(MockASRAdapter):
    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.closed = False

    async def aclose(self) -> None:
        self.closed = True


class _ClosableMockTTS(MockSynthTTSAdapter):
    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.closed = False

    async def aclose(self) -> None:
        self.closed = True


@dataclass
class LiveP1Server:
    """In-process live FastAPI+uvicorn server exposing state for P1 E2E assertions."""

    app: Any
    host: str
    port: int

    @property
    def ws_url(self) -> str:
        return f"ws://{self.host}:{self.port}/ws/pet"

    @property
    def db(self) -> Database:
        return self.app.state.db

    @property
    def state_machine(self) -> StateMachine:
        return self.app.state.state_machine

    @property
    def orchestrator(self) -> Orchestrator:
        return self.app.state.orchestrator

    @property
    def llm_adapter(self) -> LLMAdapter:
        return self.app.state.llm_adapter

    @property
    def asr_adapter(self) -> ASRAdapter:
        return self.app.state.asr_adapter

    @property
    def tts_adapter(self) -> TTSAdapter:
        return self.app.state.tts_adapter


@asynccontextmanager
async def run_live_p1_server(
    tmp_path: Path,
    *,
    llm_adapter: LLMAdapter | None = None,
    asr_adapter: ASRAdapter | None = None,
    tts_adapter: TTSAdapter | None = None,
    token_delay_ms: int = 5,
    tts_chunk_delay_ms: int = 5,
    max_uplink_audio_bytes: int = 1_920_000,
    reflex_clock: Callable[[], float] | None = None,
    db_name: str = "p1_e2e.db",
) -> AsyncIterator[LiveP1Server]:
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        pet_db_path=str(tmp_path / db_name),
        llm_provider="mock",
        llm_api_key="",
        mock_llm_token_delay_ms=token_delay_ms,
        asr_provider="mock",
        tts_provider="mock",
        mock_tts_chunk_delay_ms=tts_chunk_delay_ms,
        max_uplink_audio_bytes=max_uplink_audio_bytes,
        memory_extractor_mode="auto",
        memory_top_k=5,
        ws_handshake_timeout_sec=3.0,
    )
    app = create_app(
        settings=settings,
        llm_adapter=llm_adapter,
        asr_adapter=asr_adapter,
        tts_adapter=tts_adapter,
        reflex_clock=reflex_clock,
    )

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    sock.listen(32)
    sock.setblocking(False)
    port = int(sock.getsockname()[1])

    config = uvicorn.Config(
        app,
        host="127.0.0.1",
        port=port,
        log_level="error",
        lifespan="on",
    )
    server = uvicorn.Server(config)
    server.install_signal_handlers = lambda: None  # type: ignore[method-assign]
    serve_task = asyncio.create_task(server.serve(sockets=[sock]), name="test-p1-uvicorn")

    deadline = time.monotonic() + 5.0
    while not server.started:
        if serve_task.done():
            sock.close()
            raise RuntimeError(f"Uvicorn server failed to start: {serve_task.exception()}")
        if time.monotonic() > deadline:
            server.should_exit = True
            await serve_task
            sock.close()
            raise TimeoutError("Timed out waiting for in-process uvicorn server")
        await asyncio.sleep(0.01)

    try:
        yield LiveP1Server(app=app, host="127.0.0.1", port=port)
    finally:
        server.should_exit = True
        await serve_task
        sock.close()


async def recv_any(ws: Any, *, timeout: float = 4.0) -> ServerFrame | bytes:
    raw = await asyncio.wait_for(ws.recv(), timeout=timeout)
    if isinstance(raw, bytes):
        return raw
    assert isinstance(raw, str), f"Unexpected payload type: {type(raw).__name__}"
    return parse_server_frame(raw)


async def handshake(
    ws: Any,
    *,
    device_id: str = "pc_voice_01",
    audio_in: AudioCodec = AudioCodec.PCM_16K,
    audio_out: AudioCodec = AudioCodec.PCM_16K,
) -> HelloAckFrame:
    hello = HelloFrame(
        device_id=device_id,
        profile=DeviceProfile.PC_DESKTOP,
        capabilities=DeviceCapabilities(
            audio_in=audio_in,
            audio_out=audio_out,
            screen=True,
            servo_dof=0,
        ),
    )
    await ws.send(hello.model_dump_json())
    ack = await recv_any(ws)
    assert isinstance(ack, HelloAckFrame)
    return ack


async def send_voice_utterance(ws: Any, pcm_bytes: bytes) -> None:
    await ws.send(
        AudioStartFrame(
            codec=AudioCodec.PCM_16K,
            sample_rate=AUDIO_SAMPLE_RATE,
            channels=AUDIO_CHANNELS,
            frame_ms=20,
        ).model_dump_json()
    )
    for chunk in _slice_20ms(pcm_bytes):
        await ws.send(chunk)
    await ws.send(AudioEndFrame(reason=AudioEndReason.SPEECH_END).model_dump_json())


# ---------------------------------------------------------------------------
# 1. P1 DoD #1: Streaming Voice Loop + 640B PCM Frames + [turn_metrics] Log
# ---------------------------------------------------------------------------


async def test_voice_streaming_loop_640b_pcm_and_turn_metrics_log(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    asr = MockASRAdapter(fixed_text="今天好累啊")
    tts = MockSynthTTSAdapter(chunk_delay_ms=5)

    with caplog.at_level(logging.INFO, logger="app.engine.orchestrator"):
        async with run_live_p1_server(
            tmp_path,
            asr_adapter=asr,
            tts_adapter=tts,
            token_delay_ms=5,
        ) as srv:
            async with websockets.connect(srv.ws_url) as ws:
                await handshake(ws, device_id="pc_voice_loop")

                # Start recording and verify transition to LISTENING
                await ws.send(
                    AudioStartFrame(
                        codec=AudioCodec.PCM_16K,
                        sample_rate=AUDIO_SAMPLE_RATE,
                        channels=AUDIO_CHANNELS,
                        frame_ms=20,
                    ).model_dump_json()
                )
                saw_listening = False
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline:
                    item = await recv_any(ws)
                    if (
                        isinstance(item, IntentFrame)
                        and item.source_layer == SourceLayer.SYSTEM
                        and item.emotion == Emotion.LISTENING
                    ):
                        saw_listening = True
                        break
                assert saw_listening is True
                assert srv.state_machine.current_emotion == Emotion.LISTENING
                assert srv.orchestrator.is_recording_audio("pc_voice_loop") is True

                # Stream 240ms of synthetic speech PCM (12 x 640B frames) and finalize
                for chunk in _slice_20ms(_make_sine_pcm(240)):
                    await ws.send(chunk)

                t_end = time.perf_counter()
                await ws.send(AudioEndFrame(reason=AudioEndReason.SPEECH_END).model_dump_json())

                turn_id: str | None = None
                l2_intents: list[IntentFrame] = []
                audio_start: AudioStartFrame | None = None
                audio_end: AudioEndFrame | None = None
                pcm_chunks: list[bytes] = []
                first_audio_ms: float | None = None
                wire_order: list[str] = []

                deadline = time.monotonic() + 8.0
                while time.monotonic() < deadline:
                    item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                    if isinstance(item, bytes):
                        if first_audio_ms is None:
                            first_audio_ms = (time.perf_counter() - t_end) * 1000.0
                            wire_order.append("first_binary")
                        pcm_chunks.append(item)
                        continue
                    assert not isinstance(item, ErrorFrame), f"Unexpected error: {item}"
                    if isinstance(item, AudioStartFrame):
                        audio_start = item
                        wire_order.append("audio_start")
                    elif isinstance(item, AudioEndFrame):
                        audio_end = item
                        wire_order.append("audio_end")
                    elif isinstance(item, IntentFrame) and item.source_layer == SourceLayer.L2:
                        if turn_id is None:
                            turn_id = item.turn_id
                        if item.turn_id == turn_id:
                            l2_intents.append(item)
                            if item.is_final:
                                wire_order.append("intent_final")
                                break

                assert turn_id is not None
                assert asr.call_count == 1
                assert srv.llm_adapter.call_count == 1
                assert tts.call_count >= 1
                assert srv.orchestrator.is_recording_audio("pc_voice_loop") is False

                # Strict wire ordering: audio_start -> Binary* -> audio_end(completed) -> is_final
                assert wire_order == ["audio_start", "first_binary", "audio_end", "intent_final"]
                assert audio_start is not None
                assert audio_start.turn_id == turn_id
                assert audio_start.codec == AudioCodec.PCM_16K
                assert audio_start.sample_rate == 16000
                assert audio_start.channels == 1
                assert audio_start.frame_ms == 20

                assert len(pcm_chunks) >= 5
                assert all(len(c) == PCM_20MS_BYTES for c in pcm_chunks)
                dur_ms, rms = compute_pcm16k_stats(b"".join(pcm_chunks))
                assert dur_ms >= 200.0
                assert rms > 100.0

                assert audio_end is not None
                assert audio_end.turn_id == turn_id
                assert audio_end.reason == AudioEndReason.COMPLETED

                assert l2_intents[0].seq == 0 and l2_intents[0].emotion == Emotion.THINKING
                assert l2_intents[-1].is_final is True
                assert l2_intents[-1].aborted is False
                assert l2_intents[-1].speech_text == ""
                assert l2_intents[-1].action == Action.NONE
                full_speech = "".join(f.speech_text for f in l2_intents)
                assert full_speech == "辛苦啦，先伸个懒腰喝口温水吧！"

                assert first_audio_ms is not None
                assert first_audio_ms < 500.0, f"e2e_first_audio_ms={first_audio_ms:.1f}ms >= 500ms"

                # Verify structured [turn_metrics] telemetry log line
                await srv.orchestrator.drain_background_tasks()
                metrics_matches = [
                    m
                    for rec in caplog.records
                    if (m := _TURN_METRICS_RE.search(rec.getMessage())) is not None
                    and m.group("turn_id") == turn_id
                ]
                assert len(metrics_matches) == 1, (
                    f"Expected 1 [turn_metrics] log for {turn_id}, "
                    f"got {[r.getMessage() for r in caplog.records]}"
                )
                match = metrics_matches[0]
                assert float(match.group("asr_ms")) >= 0.0
                assert float(match.group("llm_first_token_ms")) >= 0.0
                assert float(match.group("tts_first_chunk_ms")) >= 0.0
                e2e_first = float(match.group("e2e_first_audio_ms"))
                assert 0.0 <= e2e_first < 500.0
                assert float(match.group("e2e_total_ms")) >= e2e_first
                assert match.group("aborted") == "false"


# ---------------------------------------------------------------------------
# 2. True Concurrent (par) LLM Token Streaming + Punctuation-Chunked TTS
# ---------------------------------------------------------------------------


async def test_concurrent_llm_and_tts_par_pipeline(tmp_path: Path) -> None:
    """Verify TTS begins streaming Binary PCM BEFORE slow multi-sentence LLM finishes."""
    long_reply = (
        "[emotion:happy|action:bounce]"
        "第一句话已经超过了八个字，第二句话现在马上也要来啦！第三句话还在后面慢慢生成呢。"
    )
    slow_llm = _RecordingMockLLMAdapter(
        token_delay_ms=25,
        chunk_size=6,
        fixed_response=long_reply,
    )
    fast_tts = MockSynthTTSAdapter(chunk_delay_ms=2)

    async with run_live_p1_server(
        tmp_path,
        llm_adapter=slow_llm,
        tts_adapter=fast_tts,
    ) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_par_tts")

            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="给我讲三句话"),
                ).model_dump_json()
            )

            first_binary_at: float | None = None
            pcm_chunks: list[bytes] = []
            l2_intents: list[IntentFrame] = []
            wire_order: list[str] = []

            deadline = time.monotonic() + 8.0
            while time.monotonic() < deadline:
                item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                if isinstance(item, bytes):
                    if first_binary_at is None:
                        first_binary_at = time.monotonic()
                        wire_order.append("first_binary")
                    pcm_chunks.append(item)
                elif isinstance(item, AudioStartFrame):
                    wire_order.append("audio_start")
                elif isinstance(item, AudioEndFrame):
                    wire_order.append("audio_end")
                elif isinstance(item, IntentFrame) and item.source_layer == SourceLayer.L2:
                    l2_intents.append(item)
                    if item.is_final:
                        wire_order.append("intent_final")
                        break

            assert first_binary_at is not None
            assert len(slow_llm.stream_finished_at) == 1
            # First TTS PCM chunk MUST arrive strictly before LLM stream finishes!
            assert first_binary_at < slow_llm.stream_finished_at[0], (
                "TTS did not stream concurrently with LLM (first PCM arrived after LLM ended)"
            )
            assert fast_tts.call_count >= 2  # Multiple punctuation-sliced sentences synthesized
            assert len(pcm_chunks) >= 10
            assert all(len(c) == PCM_20MS_BYTES for c in pcm_chunks)
            assert wire_order == ["audio_start", "first_binary", "audio_end", "intent_final"]
            assert "".join(f.speech_text for f in l2_intents) == (
                "第一句话已经超过了八个字，第二句话现在马上也要来啦！第三句话还在后面慢慢生成呢。"
            )
            assert srv.orchestrator.active_turn_ids == {}


# ---------------------------------------------------------------------------
# 3. Silence / Short / Low-RMS Uplink -> Zero LLM Calls & Clean Reset to Idle
# ---------------------------------------------------------------------------


async def test_silence_and_short_uplink_skip_llm_and_reset_idle(tmp_path: Path) -> None:
    asr = MockASRAdapter(default_text="不应该被触发")
    tts = MockSynthTTSAdapter(chunk_delay_ms=2)

    async with run_live_p1_server(
        tmp_path,
        asr_adapter=asr,
        tts_adapter=tts,
    ) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_silence")

            cases = [
                ("all_zero_100ms", b"\x00" * (PCM_20MS_BYTES * 5), 1101),
                ("loud_short_20ms", _make_sine_pcm(20, amplitude=9000), 1102),
                ("low_rms_100ms", _make_constant_pcm(100, 20), 1103),
            ]

            for label, pcm_data, ping_ts in cases:
                await send_voice_utterance(ws, pcm_data)
                await ws.send(PingFrame(ts=ping_ts).model_dump_json())

                l2_frames: list[IntentFrame] = []
                system_emotions: list[Emotion] = []
                audio_starts = 0
                binary_frames = 0

                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                    if isinstance(item, bytes):
                        binary_frames += 1
                    elif isinstance(item, AudioStartFrame):
                        audio_starts += 1
                    elif isinstance(item, ErrorFrame):
                        pytest.fail(f"Unexpected ErrorFrame for {label}: {item}")
                    elif isinstance(item, IntentFrame):
                        if item.source_layer == SourceLayer.L2:
                            l2_frames.append(item)
                        elif item.source_layer == SourceLayer.SYSTEM:
                            system_emotions.append(item.emotion)
                    elif isinstance(item, PongFrame) and item.ts == ping_ts:
                        break

                assert l2_frames == [], f"{label} unexpectedly triggered L2: {l2_frames}"
                assert audio_starts == 0, f"{label} unexpectedly emitted audio_start"
                assert binary_frames == 0, f"{label} unexpectedly emitted binary PCM"
                assert Emotion.LISTENING in system_emotions
                assert system_emotions[-1] == Emotion.IDLE
                assert srv.state_machine.current_emotion == Emotion.IDLE

            assert asr.call_count == 3
            assert srv.llm_adapter.call_count == 0
            assert tts.call_count == 0


# ---------------------------------------------------------------------------
# 4. Unsupported Codec ("opus") & Unaligned / Oversized / Overflowed PCM Guard
# ---------------------------------------------------------------------------


async def test_unsupported_opus_codec_and_malformed_uplink_chunks(tmp_path: Path) -> None:
    asr = MockASRAdapter(fixed_text="测试恢复")
    tts = MockSynthTTSAdapter(chunk_delay_ms=2)

    async with run_live_p1_server(
        tmp_path,
        asr_adapter=asr,
        tts_adapter=tts,
        max_uplink_audio_bytes=16384,
    ) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_codec_guard")

            # A. Unsupported opus audio_start -> UNSUPPORTED_CODEC, recording NOT started
            await ws.send(AudioStartFrame(codec=AudioCodec.OPUS).model_dump_json())
            err = await recv_any(ws)
            assert isinstance(err, ErrorFrame)
            assert err.code == ErrorCode.UNSUPPORTED_CODEC
            assert err.recoverable is True
            assert srv.orchestrator.is_recording_audio("pc_codec_guard") is False
            assert srv.llm_adapter.call_count == 0

            # B. Valid pcm_16k recording + odd-byte chunk + oversized chunk + buffer cap overflow
            await ws.send(AudioStartFrame(codec=AudioCodec.PCM_16K).model_dump_json())
            # Drain listening intent/state_sync
            await ws.send(PingFrame(ts=1201).model_dump_json())
            while True:
                item = await recv_any(ws)
                if isinstance(item, PongFrame) and item.ts == 1201:
                    break
            assert srv.orchestrator.is_recording_audio("pc_codec_guard") is True

            # Unaligned odd-length binary chunk -> recoverable INVALID_FRAME
            await ws.send(b"\x01\x02\x03")
            err_odd = await recv_any(ws)
            assert isinstance(err_odd, ErrorFrame)
            assert err_odd.code == ErrorCode.INVALID_FRAME
            assert err_odd.recoverable is True

            # Oversized binary frame (> 16384B) -> recoverable INVALID_FRAME
            await ws.send(b"\x00" * (MAX_BINARY_FRAME_BYTES + 2))
            err_big = await recv_any(ws)
            assert isinstance(err_big, ErrorFrame)
            assert err_big.code == ErrorCode.INVALID_FRAME
            assert err_big.recoverable is True

            # Exceed max_uplink_audio_bytes (16384B) across multiple valid chunks
            valid_10k = _make_sine_pcm(320)  # 10240 bytes
            await ws.send(valid_10k)
            await ws.send(valid_10k)  # 20480 > 16384 -> triggers cap error
            err_cap = await recv_any(ws)
            assert isinstance(err_cap, ErrorFrame)
            assert err_cap.code == ErrorCode.INVALID_FRAME
            assert err_cap.recoverable is True

            # End recording -> buffered 10240B still transcribes and completes cleanly!
            await ws.send(AudioEndFrame(reason=AudioEndReason.SPEECH_END).model_dump_json())
            saw_final = False
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                if (
                    isinstance(item, IntentFrame)
                    and item.source_layer == SourceLayer.L2
                    and item.is_final
                ):
                    saw_final = True
                    break
            assert saw_final is True
            assert asr.call_count == 1
            assert srv.llm_adapter.call_count == 1


# ---------------------------------------------------------------------------
# 5. P1 DoD #2: Mid-TTS Explicit Abort (<100ms, Exact Order, Zero Leaked Tasks)
# ---------------------------------------------------------------------------


async def test_mid_tts_explicit_abort_under_100ms_exact_order_and_zero_leaked_tasks(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    # User text contains a preference so we can also prove aborted turns skip LTM extraction!
    asr = MockASRAdapter(fixed_text="我最喜欢喝燕麦拿铁")
    tts = MockSynthTTSAdapter(chunk_delay_ms=12)

    with caplog.at_level(logging.INFO, logger="app.engine.orchestrator"):
        async with run_live_p1_server(
            tmp_path,
            asr_adapter=asr,
            tts_adapter=tts,
            token_delay_ms=10,
        ) as srv:
            async with websockets.connect(srv.ws_url) as ws:
                await handshake(ws, device_id="pc_barge_in")
                await send_voice_utterance(ws, _make_sine_pcm(240))

                # Wait for audio_start AND the very first 640B Binary PCM frame
                turn_id: str | None = None
                first_pcm: bytes | None = None
                deadline = time.monotonic() + 5.0
                while time.monotonic() < deadline:
                    item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                    if isinstance(item, AudioStartFrame):
                        turn_id = item.turn_id
                    elif isinstance(item, bytes) and turn_id is not None:
                        first_pcm = item
                        break

                assert turn_id is not None
                assert first_pcm is not None and len(first_pcm) == PCM_20MS_BYTES

                # Send explicit abort right after first Binary PCM frame
                t_abort = time.perf_counter()
                await ws.send(
                    AbortFrame(turn_id=turn_id, reason="user_barge_in").model_dump_json()
                )

                terminal_order: list[str] = []
                aborted_intent: IntentFrame | None = None
                abort_ack: AbortAckFrame | None = None
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                    if isinstance(item, bytes):
                        continue
                    if (
                        isinstance(item, AudioEndFrame)
                        and item.turn_id == turn_id
                        and item.reason == AudioEndReason.ABORTED
                    ):
                        terminal_order.append("audio_end_aborted")
                    elif (
                        isinstance(item, IntentFrame)
                        and item.turn_id == turn_id
                        and item.is_final
                        and item.aborted
                    ):
                        aborted_intent = item
                        terminal_order.append("intent_aborted")
                    elif isinstance(item, AbortAckFrame):
                        abort_ack = item
                        terminal_order.append("abort_ack")
                        break
                abort_elapsed_ms = (time.perf_counter() - t_abort) * 1000.0

                assert abort_elapsed_ms < 100.0, (
                    f"Mid-TTS abort took {abort_elapsed_ms:.1f}ms (>=100ms)"
                )
                assert terminal_order == ["audio_end_aborted", "intent_aborted", "abort_ack"]
                assert aborted_intent is not None
                assert aborted_intent.emotion == Emotion.LISTENING
                assert aborted_intent.action == Action.NONE
                assert aborted_intent.speech_text == ""
                assert abort_ack is not None
                assert abort_ack.turn_id == turn_id
                assert abort_ack.cancelled is True
                assert abort_ack.reason == "user_barge_in"

                # Barrier ping: verify zero trailing PCM or Intent frames leak after abort_ack
                await ws.send(PingFrame(ts=1301).model_dump_json())
                leaked_pcm = 0
                leaked_intents = 0
                deadline = time.monotonic() + 3.0
                while time.monotonic() < deadline:
                    item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                    if isinstance(item, bytes):
                        leaked_pcm += 1
                    elif isinstance(item, IntentFrame) and item.turn_id == turn_id:
                        leaked_intents += 1
                    elif isinstance(item, PongFrame) and item.ts == 1301:
                        break
                assert leaked_pcm == 0
                assert leaked_intents == 0

                # Zero leaked L2/TTS asyncio tasks
                assert srv.orchestrator.active_turn_ids == {}
                leaked_tasks = [
                    t
                    for t in asyncio.all_tasks()
                    if not t.done() and t.get_name().startswith("pet-l2-")
                ]
                assert leaked_tasks == []

                # Aborted turns MUST NOT schedule long-term memory extraction
                await srv.orchestrator.drain_background_tasks()
                mem_rows = await srv.db.fetchall("SELECT id, category, content FROM memories")
                assert mem_rows == []

                # Verify [turn_metrics] log emitted with aborted=true
                metrics_matches = [
                    m
                    for rec in caplog.records
                    if (m := _TURN_METRICS_RE.search(rec.getMessage())) is not None
                    and m.group("turn_id") == turn_id
                ]
                assert len(metrics_matches) == 1
                assert metrics_matches[0].group("aborted") == "true"


# ---------------------------------------------------------------------------
# 6. Implicit Barge-in on New Uplink audio_start
# ---------------------------------------------------------------------------


async def test_implicit_barge_in_on_new_uplink_audio_start(tmp_path: Path) -> None:
    asr = MockASRAdapter(fixed_text="今天好累啊")
    tts = MockSynthTTSAdapter(chunk_delay_ms=12)

    async with run_live_p1_server(
        tmp_path,
        asr_adapter=asr,
        tts_adapter=tts,
        token_delay_ms=10,
    ) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_implicit_barge")

            # Turn 1 via text_input so TTS starts streaming PCM
            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="今天特别开心"),
                ).model_dump_json()
            )

            t1_id: str | None = None
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                if isinstance(item, AudioStartFrame):
                    t1_id = item.turn_id
                elif isinstance(item, bytes) and t1_id is not None:
                    break
            assert t1_id is not None

            # Interrupt Turn 1 implicitly by sending a brand-new uplink audio_start
            t_barge = time.perf_counter()
            await ws.send(
                AudioStartFrame(
                    codec=AudioCodec.PCM_16K,
                    sample_rate=AUDIO_SAMPLE_RATE,
                    channels=AUDIO_CHANNELS,
                    frame_ms=20,
                ).model_dump_json()
            )

            implicit_events: list[str] = []
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                if isinstance(item, bytes):
                    continue
                if (
                    isinstance(item, AudioEndFrame)
                    and item.turn_id == t1_id
                    and item.reason == AudioEndReason.ABORTED
                ):
                    implicit_events.append("t1_audio_end_aborted")
                elif (
                    isinstance(item, IntentFrame)
                    and item.turn_id == t1_id
                    and item.is_final
                    and item.aborted
                ):
                    implicit_events.append("t1_intent_aborted")
                elif (
                    isinstance(item, IntentFrame)
                    and item.source_layer == SourceLayer.SYSTEM
                    and item.emotion == Emotion.LISTENING
                ):
                    implicit_events.append("system_listening")
                    break
            barge_ms = (time.perf_counter() - t_barge) * 1000.0

            assert barge_ms < 100.0, f"Implicit audio_start barge-in took {barge_ms:.1f}ms"
            assert implicit_events == [
                "t1_audio_end_aborted",
                "t1_intent_aborted",
                "system_listening",
            ]
            assert srv.orchestrator.is_recording_audio("pc_implicit_barge") is True

            # Complete Turn 2 voice utterance cleanly
            for chunk in _slice_20ms(_make_sine_pcm(240)):
                await ws.send(chunk)
            await ws.send(AudioEndFrame(reason=AudioEndReason.SPEECH_END).model_dump_json())

            t2_id: str | None = None
            t2_pcm_count = 0
            t2_audio_end: AudioEndFrame | None = None
            t2_final: IntentFrame | None = None
            deadline = time.monotonic() + 8.0
            while time.monotonic() < deadline:
                item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                if isinstance(item, bytes):
                    t2_pcm_count += 1
                elif isinstance(item, AudioStartFrame):
                    t2_id = item.turn_id
                elif isinstance(item, AudioEndFrame) and item.turn_id == t2_id:
                    t2_audio_end = item
                elif (
                    isinstance(item, IntentFrame)
                    and item.source_layer == SourceLayer.L2
                    and item.turn_id == t2_id
                    and item.is_final
                ):
                    t2_final = item
                    break

            assert t2_id is not None and t2_id != t1_id
            assert t2_pcm_count >= 5
            assert t2_audio_end is not None and t2_audio_end.reason == AudioEndReason.COMPLETED
            assert t2_final is not None and t2_final.aborted is False
            await srv.orchestrator.drain_background_tasks()
            leaked_tasks = [
                t
                for t in asyncio.all_tasks()
                if not t.done() and t.get_name().startswith("pet-l2-")
            ]
            assert leaked_tasks == []


# ---------------------------------------------------------------------------
# 7. P1 DoD #4: DND & audio_out="none" Suppress TTS + system_idle(900) -> sleepy
# ---------------------------------------------------------------------------


async def test_dnd_and_audio_out_none_suppress_tts_and_system_idle_sleepy(
    tmp_path: Path,
) -> None:
    tts = MockSynthTTSAdapter(chunk_delay_ms=2)

    async with run_live_p1_server(
        tmp_path,
        tts_adapter=tts,
        token_delay_ms=2,
    ) as srv:
        async with websockets.connect(srv.ws_url) as ws_dnd:
            await handshake(ws_dnd, device_id="pc_dnd")

            # A. Enable DND mode (fullscreen_app)
            await ws_dnd.send(
                EventFrame(
                    name=EventName.DND_CHANGED,
                    source="os_monitor",
                    payload=EventPayload(enabled=True, reason="fullscreen_app"),
                ).model_dump_json()
            )
            while True:
                item = await recv_any(ws_dnd)
                if isinstance(item, IntentFrame) and item.source_layer == SourceLayer.L1:
                    break
            assert srv.state_machine.dnd_mode is True

            # Send text_input while in DND -> text IntentFrames stream, ZERO TTS audio emitted!
            await ws_dnd.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="今天好累啊"),
                ).model_dump_json()
            )
            dnd_intents: list[IntentFrame] = []
            dnd_audio_events = 0
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                item = await recv_any(ws_dnd, timeout=max(0.1, deadline - time.monotonic()))
                if isinstance(item, (bytes, AudioStartFrame, AudioEndFrame)):
                    dnd_audio_events += 1
                elif isinstance(item, IntentFrame) and item.source_layer == SourceLayer.L2:
                    dnd_intents.append(item)
                    if item.is_final:
                        break

            assert dnd_audio_events == 0
            assert tts.call_count == 0
            assert dnd_intents[-1].is_final is True
            assert dnd_intents[-1].aborted is False
            assert "".join(f.speech_text for f in dnd_intents) == "辛苦啦，先伸个懒腰喝口温水吧！"

            # Disable DND for next check
            await ws_dnd.send(
                EventFrame(
                    name=EventName.DND_CHANGED,
                    source="os_monitor",
                    payload=EventPayload(enabled=False, reason="fullscreen_exit"),
                ).model_dump_json()
            )
            while True:
                item = await recv_any(ws_dnd)
                if isinstance(item, IntentFrame) and item.source_layer == SourceLayer.L1:
                    break
            assert srv.state_machine.dnd_mode is False

            # B. system_idle(idle_seconds=900) -> L1 sleepy + sleep_curl (0 additional LLM calls)
            llm_calls_before_idle = srv.llm_adapter.call_count
            await ws_dnd.send(
                EventFrame(
                    name=EventName.SYSTEM_IDLE,
                    source="os_monitor",
                    payload=EventPayload(enabled=True, idle_seconds=900),
                ).model_dump_json()
            )
            idle_intent: IntentFrame | None = None
            deadline = time.monotonic() + 3.0
            while time.monotonic() < deadline:
                item = await recv_any(ws_dnd)
                if isinstance(item, IntentFrame) and item.source_layer == SourceLayer.L1:
                    idle_intent = item
                    break
            assert idle_intent is not None
            assert idle_intent.emotion == Emotion.SLEEPY
            assert idle_intent.action == Action.SLEEP_CURL
            assert idle_intent.is_final is True
            assert srv.state_machine.current_emotion == Emotion.SLEEPY
            assert srv.llm_adapter.call_count == llm_calls_before_idle

        # C. Device negotiating audio_out="none" -> text streams cleanly, ZERO TTS audio emitted!
        async with websockets.connect(srv.ws_url) as ws_silent_dev:
            ack = await handshake(
                ws_silent_dev,
                device_id="pc_no_speaker",
                audio_in=AudioCodec.PCM_16K,
                audio_out=AudioCodec.NONE,
            )
            assert ack.negotiated_audio.audio_out == AudioCodec.NONE

            await ws_silent_dev.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="今天特别开心"),
                ).model_dump_json()
            )
            silent_intents: list[IntentFrame] = []
            silent_audio_events = 0
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                item = await recv_any(ws_silent_dev, timeout=max(0.1, deadline - time.monotonic()))
                if isinstance(item, (bytes, AudioStartFrame, AudioEndFrame)):
                    silent_audio_events += 1
                elif isinstance(item, IntentFrame) and item.source_layer == SourceLayer.L2:
                    silent_intents.append(item)
                    if item.is_final:
                        break

            assert silent_audio_events == 0
            assert tts.call_count == 0
            silent_text = "".join(f.speech_text for f in silent_intents)
            assert silent_text == "太好啦，听你这么说我也超开心！"


# ---------------------------------------------------------------------------
# 8. P1 DoD #3: 2-Turn Long-Term Memory Extract -> SQLite -> Top-5 Prompt Inject
# ---------------------------------------------------------------------------


async def test_two_turn_long_term_memory_extraction_top5_injection_and_last_accessed_refresh(
    tmp_path: Path,
) -> None:
    recording_llm = _RecordingMockLLMAdapter(token_delay_ms=2)
    tts = MockSynthTTSAdapter(chunk_delay_ms=1)

    async with run_live_p1_server(
        tmp_path,
        llm_adapter=recording_llm,
        tts_adapter=tts,
    ) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_ltm")

            # Turn 1: User mentions preference ("我最喜欢喝燕麦拿铁")
            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="我最喜欢喝燕麦拿铁"),
                ).model_dump_json()
            )
            while True:
                item = await recv_any(ws)
                if (
                    isinstance(item, IntentFrame)
                    and item.source_layer == SourceLayer.L2
                    and item.is_final
                ):
                    break

            # Deterministically await async background long-term memory extraction
            await srv.orchestrator.drain_background_tasks()

            rows = await srv.db.fetchall(
                "SELECT id, category, content, importance, last_accessed_at FROM memories"
            )
            assert len(rows) == 1
            mem_row = rows[0]
            assert mem_row["category"] == "preference"
            assert "燕麦拿铁" in str(mem_row["content"])
            assert int(mem_row["importance"]) >= 4
            mem_id = int(mem_row["id"])

            # Backdate last_accessed_at deterministically so Turn 2 refresh is strictly verifiable
            old_ts = "2026-01-01 00:00:00"
            await srv.db.execute(
                "UPDATE memories SET last_accessed_at = ? WHERE id = ?",
                (old_ts, mem_id),
            )

            # Turn 2: Ask for drink recommendation ("推荐我喝点什么")
            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="推荐我喝点什么"),
                ).model_dump_json()
            )
            while True:
                item = await recv_any(ws)
                if (
                    isinstance(item, IntentFrame)
                    and item.source_layer == SourceLayer.L2
                    and item.is_final
                ):
                    break

            await srv.orchestrator.drain_background_tasks()

            # Verify Top-5 recalled memory was injected into Turn 2's System Prompt
            assert len(recording_llm.recorded_messages) == 2
            turn2_system_prompt = recording_llm.recorded_messages[1][0]["content"]
            assert "[长期记忆（仅在自然相关时参考，不要生硬复述）]" in turn2_system_prompt
            assert "- [preference]" in turn2_system_prompt
            assert "燕麦拿铁" in turn2_system_prompt

            # Verify last_accessed_at was refreshed by Top-5 recall
            refreshed = await srv.db.fetchone(
                "SELECT last_accessed_at FROM memories WHERE id = ?",
                (mem_id,),
            )
            assert refreshed is not None
            assert str(refreshed["last_accessed_at"]) > old_ts


# ---------------------------------------------------------------------------
# 9. TTS Error Isolation (protocol.md §3.9) & Adapter Shutdown Lifecycle
# ---------------------------------------------------------------------------


async def test_tts_error_does_not_break_text_intent_stream(tmp_path: Path) -> None:
    failing_tts = _FailingTTSAdapter()

    async with run_live_p1_server(
        tmp_path,
        tts_adapter=failing_tts,
        token_delay_ms=2,
    ) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_tts_err")

            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="今天好累啊"),
                ).model_dump_json()
            )

            saw_tts_error = False
            intents: list[IntentFrame] = []
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                if isinstance(item, ErrorFrame) and item.code == ErrorCode.TTS_ERROR:
                    assert item.recoverable is True
                    saw_tts_error = True
                elif isinstance(item, IntentFrame) and item.source_layer == SourceLayer.L2:
                    intents.append(item)
                    if item.is_final:
                        break

            assert saw_tts_error is True
            assert failing_tts.call_count >= 1
            assert intents[-1].is_final is True
            assert intents[-1].aborted is False
            assert "".join(f.speech_text for f in intents) == "辛苦啦，先伸个懒腰喝口温水吧！"
            assert srv.orchestrator.active_turn_ids == {}


async def test_lifespan_closes_injected_asr_and_tts_adapters(tmp_path: Path) -> None:
    asr = _ClosableMockASR()
    tts = _ClosableMockTTS()

    async with run_live_p1_server(tmp_path, asr_adapter=asr, tts_adapter=tts) as srv:
        assert srv.asr_adapter is asr
        assert srv.tts_adapter is tts
        assert asr.closed is False
        assert tts.closed is False

    assert asr.closed is True
    assert tts.closed is True
