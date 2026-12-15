"""Comprehensive end-to-end WebSocket & HTTP integration tests for pet-core (P0 Wave 3)."""

from __future__ import annotations

import asyncio
import json
import socket
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
import pytest
import uvicorn
import websockets
from websockets.exceptions import ConnectionClosed

from app.config import Settings
from app.engine.orchestrator import LLM_PRE_BODY_FALLBACK_TEXT, Orchestrator
from app.engine.reflex import ReflexEngine
from app.engine.state_machine import StateMachine
from app.gateway.ws_manager import ConnectionManager
from app.main import create_app
from app.memory.db import Database
from app.pipeline.llm_adapter import LLMAdapter, LLMError, MockLLMAdapter
from app.protocol.schemas import (
    MAX_BINARY_FRAME_BYTES,
    AbortAckFrame,
    AbortFrame,
    Action,
    AudioCodec,
    AudioStartFrame,
    DeviceCapabilities,
    DeviceProfile,
    Emotion,
    ErrorCode,
    ErrorFrame,
    EventFrame,
    EventName,
    EventPayload,
    HealthResponse,
    HelloAckFrame,
    HelloFrame,
    IntentFrame,
    PingFrame,
    PongFrame,
    ServerFrame,
    SourceLayer,
    StateSyncFrame,
    WSCloseCode,
    parse_server_frame,
)

# ---------------------------------------------------------------------------
# Test Helpers & Live In-Process Uvicorn Fixture
# ---------------------------------------------------------------------------


class _FailingLLMAdapter(LLMAdapter):
    """Configurable LLM adapter that fails either before any body text or mid-stream."""

    def __init__(self, *, mode: str = "pre_body", token_delay_ms: int = 5) -> None:
        super().__init__()
        self.mode = mode
        self.token_delay_ms = token_delay_ms

    async def stream_chat(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> AsyncIterator[str]:
        _ = (messages, kwargs)
        self.call_count += 1
        delay = self.token_delay_ms / 1000.0
        if self.mode == "pre_body":
            await asyncio.sleep(delay)
            raise LLMError("Upstream LLM timeout before first token")
        if self.mode == "mid_stream":
            await asyncio.sleep(delay)
            yield "[emotion:happy|action:nod]先说前半句，"
            await asyncio.sleep(delay)
            raise LLMError("Upstream SSE connection dropped mid-stream")
        yield "[emotion:idle|action:none]ok"

    async def complete_json(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> str:
        _ = (messages, kwargs)
        return '{"memories": []}'


class _RecordingMockLLMAdapter(MockLLMAdapter):
    """MockLLMAdapter recording every messages payload received for prompt assertions."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.recorded_messages: list[list[dict[str, str]]] = []

    async def stream_chat(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> AsyncIterator[str]:
        self.recorded_messages.append([dict(m) for m in messages])
        async for chunk in super().stream_chat(messages, **kwargs):
            yield chunk


@dataclass
class LiveServer:
    """Handle to an in-process uvicorn server running on the test's own event loop."""

    app: Any
    host: str
    port: int

    @property
    def http_url(self) -> str:
        return f"http://{self.host}:{self.port}"

    @property
    def ws_url(self) -> str:
        return f"ws://{self.host}:{self.port}/ws/pet"

    @property
    def db(self) -> Database:
        return self.app.state.db

    @property
    def ws_manager(self) -> ConnectionManager:
        return self.app.state.ws_manager

    @property
    def state_machine(self) -> StateMachine:
        return self.app.state.state_machine

    @property
    def reflex_engine(self) -> ReflexEngine:
        return self.app.state.reflex_engine

    @property
    def orchestrator(self) -> Orchestrator:
        return self.app.state.orchestrator

    @property
    def llm_adapter(self) -> LLMAdapter:
        return self.app.state.llm_adapter


@asynccontextmanager
async def run_live_server(
    tmp_path: Path,
    *,
    llm_adapter: LLMAdapter | None = None,
    token_delay_ms: int = 0,
    reflex_clock: Callable[[], float] | None = None,
    db_name: str = "e2e_pet_core.db",
) -> AsyncIterator[LiveServer]:
    """Launch a real FastAPI+uvicorn server on an ephemeral loopback port for E2E tests."""
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        pet_db_path=str(tmp_path / db_name),
        llm_provider="mock",
        llm_api_key="",
        mock_llm_token_delay_ms=token_delay_ms,
        ws_handshake_timeout_sec=3.0,
        ws_heartbeat_interval_sec=15,
        ws_heartbeat_timeout_sec=45.0,
        ws_heartbeat_check_interval_sec=5.0,
    )
    app = create_app(
        settings=settings,
        llm_adapter=llm_adapter,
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
    serve_task = asyncio.create_task(server.serve(sockets=[sock]), name="test-uvicorn-server")

    deadline = time.monotonic() + 5.0
    while not server.started:
        if serve_task.done():
            sock.close()
            raise RuntimeError(f"Uvicorn server failed to start: {serve_task.exception()}")
        if time.monotonic() > deadline:
            server.should_exit = True
            await serve_task
            sock.close()
            raise TimeoutError("Timed out waiting for in-process uvicorn server startup")
        await asyncio.sleep(0.01)

    try:
        yield LiveServer(app=app, host="127.0.0.1", port=port)
    finally:
        server.should_exit = True
        await serve_task
        sock.close()


async def recv_frame(ws: Any, *, timeout: float = 3.0) -> ServerFrame:
    deadline = time.monotonic() + timeout
    while True:
        remaining = max(0.05, deadline - time.monotonic())
        raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
        if isinstance(raw, bytes):
            assert len(raw) % 2 == 0, f"Unaligned binary PCM frame: {len(raw)} bytes"
            continue
        assert isinstance(raw, str), f"Expected JSON text frame, got {type(raw).__name__}"
        return parse_server_frame(raw)


async def recv_until(
    ws: Any,
    predicate: Callable[[ServerFrame], bool],
    *,
    timeout: float = 4.0,
) -> tuple[ServerFrame, list[ServerFrame]]:
    """Receive frames until `predicate(frame)` is True, returning `(matched, prior_frames)`."""
    seen: list[ServerFrame] = []
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        remaining = max(0.05, deadline - time.monotonic())
        frame = await recv_frame(ws, timeout=remaining)
        if predicate(frame):
            return frame, seen
        seen.append(frame)
    raise TimeoutError(f"Timed out waiting for matching frame; received so far: {seen!r}")


async def handshake(
    ws: Any,
    *,
    device_id: str = "pc_main_01",
    profile: DeviceProfile = DeviceProfile.PC_DESKTOP,
    capabilities: DeviceCapabilities | None = None,
) -> HelloAckFrame:
    caps = capabilities or DeviceCapabilities(
        audio_in=AudioCodec.PCM_16K,
        audio_out=AudioCodec.PCM_16K,
        screen=True,
        servo_dof=0,
    )
    frame = HelloFrame(device_id=device_id, profile=profile, capabilities=caps)
    await ws.send(frame.model_dump_json())
    ack = await recv_frame(ws)
    assert isinstance(ack, HelloAckFrame)
    return ack


# ---------------------------------------------------------------------------
# 1. Handshake, GET /health, CORS, Error Frames & P0 Binary Hook
# ---------------------------------------------------------------------------


async def test_handshake_health_cors_and_protocol_guards(tmp_path: Path) -> None:
    async with run_live_server(tmp_path) as srv:
        # GET /health before any client connects + CORS preflight/origin verification
        async with httpx.AsyncClient(base_url=srv.http_url) as client:
            resp = await client.get(
                "/health",
                headers={"Origin": "http://localhost:5173"},
            )
            assert resp.status_code == 200
            assert resp.headers.get("access-control-allow-origin") == "http://localhost:5173"
            body = resp.json()
            health_model = HealthResponse.model_validate(body)
            assert health_model.status == "ok"
            assert health_model.protocol_version == "1.0"
            assert health_model.active_device_id is None
            assert health_model.online_devices == []
            assert body["pet_state"]["current_emotion"] == "idle"
            assert body["pet_state"]["energy"] == 100.0
            assert body["pet_state"]["affinity"] == 50.0

        # Non-hello first frame must be rejected with HANDSHAKE_REQUIRED + 4001
        async with websockets.connect(srv.ws_url) as bad_ws:
            await bad_ws.send(json.dumps({"type": "ping"}))
            err = await recv_frame(bad_ws)
            assert isinstance(err, ErrorFrame)
            assert err.code == ErrorCode.HANDSHAKE_REQUIRED
            assert err.recoverable is False
            with pytest.raises(ConnectionClosed) as exc_info:
                await asyncio.wait_for(bad_ws.recv(), timeout=2.0)
            assert exc_info.value.rcvd is not None
            assert exc_info.value.rcvd.code == WSCloseCode.HANDSHAKE_FAILED

        # Valid handshake + /health reflects online device + invalid frames stay recoverable
        async with websockets.connect(srv.ws_url) as ws:
            ack = await handshake(ws, device_id="pc_main_01")
            assert ack.device_id == "pc_main_01"
            assert ack.heartbeat_interval_sec == 15
            assert ack.state.active_device_id == "pc_main_01"
            assert ack.state.online_devices == ["pc_main_01"]

            async with httpx.AsyncClient(base_url=srv.http_url) as client:
                body = (await client.get("/health")).json()
                assert body["active_device_id"] == "pc_main_01"
                assert body["online_devices"] == ["pc_main_01"]

            # Invalid JSON -> recoverable INVALID_JSON
            await ws.send("{not valid json")
            err_json = await recv_frame(ws)
            assert isinstance(err_json, ErrorFrame)
            assert err_json.code == ErrorCode.INVALID_JSON
            assert err_json.recoverable is True

            # Invalid event schema -> recoverable INVALID_FRAME
            await ws.send(
                json.dumps(
                    {
                        "type": "event",
                        "name": "text_input",
                        "source": "keyboard",
                        "payload": {"text": "   "},
                    }
                )
            )
            err_schema = await recv_frame(ws)
            assert isinstance(err_schema, ErrorFrame)
            assert err_schema.code == ErrorCode.INVALID_FRAME
            assert err_schema.recoverable is True

            # Unsupported opus audio_start -> recoverable UNSUPPORTED_CODEC
            await ws.send(AudioStartFrame(codec=AudioCodec.OPUS).model_dump_json())
            err_codec = await recv_frame(ws)
            assert isinstance(err_codec, ErrorFrame)
            assert err_codec.code == ErrorCode.UNSUPPORTED_CODEC
            assert err_codec.recoverable is True

            # Valid P0 binary PCM frame safely ignored; oversized binary returns INVALID_FRAME
            await ws.send(b"\x00" * 640)
            await ws.send(b"\x00" * (MAX_BINARY_FRAME_BYTES + 2))
            err_bin = await recv_frame(ws)
            assert isinstance(err_bin, ErrorFrame)
            assert err_bin.code == ErrorCode.INVALID_FRAME

            # Connection remains healthy after recoverable errors
            await ws.send(PingFrame(ts=42).model_dump_json())
            pong = await recv_frame(ws)
            assert isinstance(pong, PongFrame)
            assert pong.ts == 42


# ---------------------------------------------------------------------------
# 2. Raw req/doc/req.md JSON Frames Verbatim End-to-End
# ---------------------------------------------------------------------------


async def test_raw_req_md_frames_e2e(tmp_path: Path) -> None:
    raw_hello = {
        "type": "hello",
        "device_id": "pc_main_01",
        "profile": "pc_desktop",
        "capabilities": {
            "audio_in": "pcm_16k",
            "audio_out": "pcm_16k",
            "screen": True,
            "servo_dof": 0,
        },
    }
    raw_pet_head = {
        "type": "event",
        "name": "pet_head",
        "source": "mouse_click",
        "payload": {"intensity": 0.7, "text": None},
        "timestamp": 1765768800,
    }
    raw_abort = {
        "type": "abort",
        "turn_id": "t_20261215_001",
        "reason": "user_barge_in",
    }
    raw_ping = {"type": "ping"}

    async with run_live_server(tmp_path) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await ws.send(json.dumps(raw_hello))
            ack = await recv_frame(ws)
            assert isinstance(ack, HelloAckFrame)
            assert ack.device_id == "pc_main_01"

            await ws.send(json.dumps(raw_pet_head))
            intent, _ = await recv_until(ws, lambda f: isinstance(f, IntentFrame))
            assert isinstance(intent, IntentFrame)
            assert intent.source_layer == SourceLayer.L1
            assert intent.emotion == Emotion.HAPPY
            assert intent.action == Action.WIGGLE
            assert intent.is_final is True

            await ws.send(json.dumps(raw_abort))
            abort_ack, _ = await recv_until(ws, lambda f: isinstance(f, AbortAckFrame))
            assert isinstance(abort_ack, AbortAckFrame)
            assert abort_ack.turn_id == "t_20261215_001"
            assert abort_ack.cancelled is False

            await ws.send(json.dumps(raw_ping))
            pong, _ = await recv_until(ws, lambda f: isinstance(f, PongFrame))
            assert isinstance(pong, PongFrame)
            assert srv.llm_adapter.call_count == 0


# ---------------------------------------------------------------------------
# 3. L1 pet_head (<100ms, 0 LLM calls) & Cooldown Suppression
# ---------------------------------------------------------------------------


async def test_l1_pet_head_latency_zero_llm_and_cooldown(tmp_path: Path) -> None:
    clock_now = [100.0]

    async with run_live_server(tmp_path, reflex_clock=lambda: clock_now[0]) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_l1")

            pet_event = EventFrame(
                name=EventName.PET_HEAD,
                source="mouse_click",
                payload=EventPayload(intensity=0.7),
            )
            t0 = time.perf_counter()
            await ws.send(pet_event.model_dump_json())
            intent, _ = await recv_until(ws, lambda f: isinstance(f, IntentFrame))
            elapsed_ms = (time.perf_counter() - t0) * 1000.0

            assert isinstance(intent, IntentFrame)
            assert elapsed_ms < 100.0, f"L1 pet_head took {elapsed_ms:.1f}ms (>=100ms)"
            assert intent.source_layer == SourceLayer.L1
            assert intent.emotion == Emotion.HAPPY
            assert intent.action == Action.WIGGLE
            assert intent.speech_text == "呼噜噜~"
            assert intent.is_final is True
            assert srv.llm_adapter.call_count == 0
            assert srv.state_machine.affinity == pytest.approx(51.5)

            # Second pet_head inside 1.0s cooldown must be silently suppressed.
            clock_now[0] += 0.3
            await ws.send(pet_event.model_dump_json())
            await ws.send(PingFrame(ts=99).model_dump_json())
            pong, prior = await recv_until(ws, lambda f: isinstance(f, PongFrame))
            assert isinstance(pong, PongFrame) and pong.ts == 99
            assert not any(isinstance(f, IntentFrame) for f in prior)
            assert srv.state_machine.affinity == pytest.approx(51.5)
            assert srv.llm_adapter.call_count == 0

            # Advancing past 1.0s cooldown allows firing again.
            clock_now[0] += 1.0
            await ws.send(pet_event.model_dump_json())
            second_intent, _ = await recv_until(ws, lambda f: isinstance(f, IntentFrame))
            assert isinstance(second_intent, IntentFrame)
            assert second_intent.source_layer == SourceLayer.L1
            assert srv.state_machine.affinity == pytest.approx(53.0)
            assert srv.llm_adapter.call_count == 0


# ---------------------------------------------------------------------------
# 4. L1 shake: Normal Desktop vs. Vehicle hard_brake (including DND bypass)
# ---------------------------------------------------------------------------


async def test_l1_shake_normal_vs_vehicle_hard_brake(tmp_path: Path) -> None:
    clock_now = [200.0]

    async with run_live_server(tmp_path, reflex_clock=lambda: clock_now[0]) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_shake")

            # Normal desktop shake: energy -3.0, affinity -0.5, dizzy/shake_head
            normal_shake = EventFrame(
                name=EventName.SHAKE,
                source="debug_panel",
                payload=EventPayload(intensity=0.8),
            )
            await ws.send(normal_shake.model_dump_json())
            intent1, _ = await recv_until(ws, lambda f: isinstance(f, IntentFrame))
            assert isinstance(intent1, IntentFrame)
            assert intent1.source_layer == SourceLayer.L1
            assert intent1.emotion == Emotion.DIZZY
            assert intent1.action == Action.SHAKE_HEAD
            assert intent1.speech_text == "呜哇，晃得有点晕！"
            assert srv.state_machine.energy == pytest.approx(97.0)
            assert srv.state_machine.affinity == pytest.approx(49.5)

            # Enable DND mode
            dnd_on = EventFrame(
                name=EventName.DND_CHANGED,
                source="os_monitor",
                payload=EventPayload(enabled=True, reason="fullscreen_app"),
            )
            await ws.send(dnd_on.model_dump_json())
            await recv_until(ws, lambda f: isinstance(f, IntentFrame))
            assert srv.state_machine.dnd_mode is True

            # Advance past 2.0s shake cooldown and send vehicle hard_brake:
            # bypasses DND silence, energy -2.0, affinity unchanged!
            clock_now[0] += 3.0
            vehicle_shake = EventFrame(
                name=EventName.SHAKE,
                source="debug_panel",
                payload=EventPayload(intensity=0.9, reason="hard_brake"),
            )
            await ws.send(vehicle_shake.model_dump_json())
            intent2, _ = await recv_until(ws, lambda f: isinstance(f, IntentFrame))
            assert isinstance(intent2, IntentFrame)
            assert intent2.source_layer == SourceLayer.L1
            assert intent2.emotion == Emotion.DIZZY
            assert intent2.action == Action.SHAKE_HEAD
            assert intent2.speech_text == "急刹啦，注意安全！"
            assert srv.state_machine.energy == pytest.approx(95.0)
            assert srv.state_machine.affinity == pytest.approx(49.5)
            assert srv.llm_adapter.call_count == 0


# ---------------------------------------------------------------------------
# 5. L1 vehicle_ignition_off Cancelling Active L2 Turn
# ---------------------------------------------------------------------------


async def test_l1_vehicle_ignition_off_cancels_active_l2(tmp_path: Path) -> None:
    slow_llm = MockLLMAdapter(token_delay_ms=40)

    async with run_live_server(tmp_path, llm_adapter=slow_llm) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            ack = await handshake(
                ws,
                device_id="car_esp32_01",
                profile=DeviceProfile.VEHICLE_ESP32,
                capabilities=DeviceCapabilities(
                    audio_in=AudioCodec.PCM_16K,
                    audio_out=AudioCodec.PCM_16K,
                    screen=False,
                    servo_dof=0,
                ),
            )
            assert ack.state.driving_mode is True
            assert srv.state_machine.driving_mode is True

            # Start slow L2 turn
            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="前面有点堵车，聊会儿天吧"),
                ).model_dump_json()
            )
            thinking, _ = await recv_until(
                ws,
                lambda f: isinstance(f, IntentFrame) and f.seq == 0,
            )
            assert isinstance(thinking, IntentFrame)
            l2_turn_id = thinking.turn_id

            # Trigger vehicle_ignition_off while L2 is still streaming
            await ws.send(
                EventFrame(
                    name=EventName.VEHICLE_IGNITION_OFF,
                    source="can_bus",
                    payload=EventPayload(reason="engine_stop"),
                ).model_dump_json()
            )

            l1_sleep_intent, prior = await recv_until(
                ws,
                lambda f: isinstance(f, IntentFrame) and f.source_layer == SourceLayer.L1,
                timeout=4.0,
            )
            assert isinstance(l1_sleep_intent, IntentFrame)
            assert l1_sleep_intent.emotion == Emotion.SLEEPY
            assert l1_sleep_intent.action == Action.SLEEP_CURL
            assert l1_sleep_intent.is_final is True

            # Active L2 turn must have been aborted BEFORE L1 sleepy intent arrived.
            aborted_l2_frames = [
                f
                for f in prior
                if isinstance(f, IntentFrame)
                and f.turn_id == l2_turn_id
                and f.is_final
                and f.aborted
            ]
            assert len(aborted_l2_frames) == 1
            assert srv.state_machine.driving_mode is False
            assert srv.state_machine.current_emotion == Emotion.SLEEPY
            assert srv.orchestrator.active_turn_ids == {}


# ---------------------------------------------------------------------------
# 6. L2 Latency Masking (<50ms), Streaming Prefix Stripping, Errors & SQLite Persistence
# ---------------------------------------------------------------------------


async def test_l2_streaming_latency_masking_and_sqlite_persistence(tmp_path: Path) -> None:
    recording_llm = _RecordingMockLLMAdapter(token_delay_ms=5)

    async with run_live_server(tmp_path, llm_adapter=recording_llm) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_l2")

            t0 = time.perf_counter()
            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="今天好累啊"),
                ).model_dump_json()
            )

            first_intent, _ = await recv_until(ws, lambda f: isinstance(f, IntentFrame))
            thinking_ms = (time.perf_counter() - t0) * 1000.0
            assert isinstance(first_intent, IntentFrame)
            assert thinking_ms < 50.0, f"thinking frame took {thinking_ms:.1f}ms (>=50ms)"
            assert first_intent.seq == 0
            assert first_intent.source_layer == SourceLayer.L2
            assert first_intent.emotion == Emotion.THINKING
            assert first_intent.action == Action.NONE
            assert first_intent.speech_text == ""
            assert first_intent.is_final is False

            turn_id = first_intent.turn_id
            l2_frames: list[IntentFrame] = [first_intent]
            saw_state_sync = False

            while True:
                frame = await recv_frame(ws, timeout=4.0)
                if isinstance(frame, IntentFrame) and frame.turn_id == turn_id:
                    l2_frames.append(frame)
                    if frame.is_final:
                        break
                elif isinstance(frame, StateSyncFrame):
                    saw_state_sync = True

            # Wait briefly for post-turn state_sync broadcast if not already received
            if not saw_state_sync:
                sync_frame, _ = await recv_until(ws, lambda f: isinstance(f, StateSyncFrame))
                assert isinstance(sync_frame, StateSyncFrame)

            assert [f.seq for f in l2_frames] == list(range(len(l2_frames)))
            assert l2_frames[1].emotion == Emotion.SHY
            assert l2_frames[1].action == Action.WIGGLE
            assert all(f.action == Action.NONE for f in l2_frames if f.seq >= 2)
            assert l2_frames[-1].is_final is True
            assert l2_frames[-1].aborted is False

            full_text = "".join(f.speech_text for f in l2_frames)
            assert full_text == "辛苦啦，先伸个懒腰喝口温水吧！"
            assert "[emotion:" not in full_text
            assert "|action:" not in full_text
            assert recording_llm.call_count == 1

            # Verify System Prompt enforces [emotion:<e>|action:<a>] and Brain/Body decoupling
            sys_prompt = recording_llm.recorded_messages[0][0]["content"]
            assert "[emotion:<emotion>|action:<action>]" in sys_prompt
            for forbidden in ("px", "Canvas", "DOM", "PWM"):
                assert forbidden not in sys_prompt

            # Verify SQLite persistence of pet_state (id=1) & conversations (user + assistant)
            state_row = await srv.db.fetchone(
                "SELECT id, current_emotion, energy, affinity FROM pet_state WHERE id = 1"
            )
            assert state_row is not None
            assert state_row["current_emotion"] == "shy"
            assert float(state_row["energy"]) == pytest.approx(98.5)
            assert float(state_row["affinity"]) == pytest.approx(50.5)

            conv_rows = await srv.db.fetchall(
                "SELECT turn_id, device_id, role, content, emotion "
                "FROM conversations WHERE turn_id = ? ORDER BY id ASC",
                (turn_id,),
            )
            assert len(conv_rows) == 2
            assert conv_rows[0]["role"] == "user"
            assert conv_rows[0]["content"] == "今天好累啊"
            assert conv_rows[1]["role"] == "assistant"
            assert conv_rows[1]["content"] == "辛苦啦，先伸个懒腰喝口温水吧！"
            assert conv_rows[1]["emotion"] == "shy"


async def test_l2_missing_prefix_fallback_and_llm_error_handling(tmp_path: Path) -> None:
    # A. Missing [emotion|action] prefix falls back cleanly to idle / none
    no_prefix_llm = MockLLMAdapter(
        token_delay_ms=2,
        fixed_response="没有标签也能正常回复哦！",
    )
    async with run_live_server(tmp_path, llm_adapter=no_prefix_llm, db_name="fallback.db") as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_fallback")
            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="测试无前缀"),
                ).model_dump_json()
            )
            frames: list[IntentFrame] = []
            while True:
                f = await recv_frame(ws)
                if isinstance(f, IntentFrame):
                    frames.append(f)
                    if f.is_final:
                        break
            assert frames[0].emotion == Emotion.THINKING
            assert frames[1].emotion == Emotion.IDLE
            assert frames[1].action == Action.NONE
            assert "".join(f.speech_text for f in frames) == "没有标签也能正常回复哦！"

    # B. Pre-body LLMError emits ErrorFrame(LLM_ERROR) + dizzy/shake_head fallback
    pre_err_llm = _FailingLLMAdapter(mode="pre_body")
    async with run_live_server(tmp_path, llm_adapter=pre_err_llm, db_name="pre_err.db") as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_pre_err")
            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="触发首字前失败"),
                ).model_dump_json()
            )
            err_frame, _ = await recv_until(ws, lambda f: isinstance(f, ErrorFrame))
            assert isinstance(err_frame, ErrorFrame)
            assert err_frame.code == ErrorCode.LLM_ERROR
            assert err_frame.recoverable is True

            final_intent, _ = await recv_until(
                ws, lambda f: isinstance(f, IntentFrame) and f.is_final
            )
            assert isinstance(final_intent, IntentFrame)
            assert final_intent.emotion == Emotion.DIZZY
            assert final_intent.action == Action.SHAKE_HEAD
            assert final_intent.speech_text == LLM_PRE_BODY_FALLBACK_TEXT
            assert final_intent.aborted is False

    # C. Mid-stream LLMError emits ErrorFrame + clean aborted terminal intent without error prose
    mid_err_llm = _FailingLLMAdapter(mode="mid_stream")
    async with run_live_server(tmp_path, llm_adapter=mid_err_llm, db_name="mid_err.db") as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_mid_err")
            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="触发流中失败"),
                ).model_dump_json()
            )
            collected_intents: list[IntentFrame] = []
            saw_llm_error = False
            while True:
                frame = await recv_frame(ws)
                if isinstance(frame, ErrorFrame) and frame.code == ErrorCode.LLM_ERROR:
                    saw_llm_error = True
                elif isinstance(frame, IntentFrame):
                    collected_intents.append(frame)
                    if frame.is_final:
                        break
            assert saw_llm_error is True
            assert collected_intents[-1].is_final is True
            assert collected_intents[-1].aborted is True
            assert collected_intents[-1].emotion == Emotion.DIZZY
            assert collected_intents[-1].action == Action.NONE
            assert collected_intents[-1].speech_text == ""
            assert "".join(f.speech_text for f in collected_intents) == "先说前半句，"


# ---------------------------------------------------------------------------
# 7. Mid-Stream Abort Cancellation, Partial Persistence & Zero Leaked Tasks
# ---------------------------------------------------------------------------


async def test_mid_stream_abort_cancellation_and_zero_leaked_tasks(tmp_path: Path) -> None:
    slow_llm = MockLLMAdapter(token_delay_ms=40, chunk_size=5)

    async with run_live_server(tmp_path, llm_adapter=slow_llm) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_abort")

            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="今天好累啊"),
                ).model_dump_json()
            )

            # Wait until seq=1 arrives (partial body emitted) before sending abort.
            seq1, prior_before_abort = await recv_until(
                ws,
                lambda f: isinstance(f, IntentFrame) and f.seq == 1,
                timeout=4.0,
            )
            assert isinstance(seq1, IntentFrame)
            assert any(
                isinstance(f, IntentFrame) and f.seq == 0 and f.emotion == Emotion.THINKING
                for f in prior_before_abort
            )
            turn_id = seq1.turn_id

            await ws.send(
                AbortFrame(turn_id=turn_id, reason="user_barge_in").model_dump_json()
            )

            ack, frames_before_ack = await recv_until(
                ws,
                lambda f: isinstance(f, AbortAckFrame),
                timeout=3.0,
            )
            assert isinstance(ack, AbortAckFrame)
            assert ack.turn_id == turn_id
            assert ack.cancelled is True
            assert ack.reason == "user_barge_in"

            # Deterministic ordering (protocol.md §3.6): terminal aborted intent precedes abort_ack.
            aborted_finals = [
                f
                for f in frames_before_ack
                if isinstance(f, IntentFrame)
                and f.turn_id == turn_id
                and f.is_final
                and f.aborted
            ]
            assert len(aborted_finals) == 1
            assert aborted_finals[0].emotion == Emotion.LISTENING
            assert aborted_finals[0].action == Action.NONE
            assert aborted_finals[0].speech_text == ""

            # Verify no trailing chunks leak after abort_ack.
            await ws.send(PingFrame(ts=777).model_dump_json())
            pong, between = await recv_until(ws, lambda f: isinstance(f, PongFrame))
            assert isinstance(pong, PongFrame) and pong.ts == 777
            assert not any(
                isinstance(f, IntentFrame) and f.turn_id == turn_id for f in between
            )

            # Partial interrupted response persisted with ' [interrupted]' suffix.
            rows = await srv.db.fetchall(
                "SELECT role, content FROM conversations WHERE turn_id = ? ORDER BY id ASC",
                (turn_id,),
            )
            assert len(rows) == 2
            assert rows[0]["role"] == "user"
            assert rows[1]["role"] == "assistant"
            assert rows[1]["content"].endswith("[interrupted]")

            # Idempotent second abort returns cancelled=False without error.
            await ws.send(
                AbortFrame(turn_id=turn_id, reason="user_barge_in").model_dump_json()
            )
            second_ack = await recv_frame(ws)
            assert isinstance(second_ack, AbortAckFrame)
            assert second_ack.turn_id == turn_id
            assert second_ack.cancelled is False

            # Zero leaked L2 asyncio tasks.
            assert srv.orchestrator.active_turn_ids == {}
            leaked = [
                t
                for t in asyncio.all_tasks()
                if not t.done() and t.get_name().startswith("pet-l2-")
            ]
            assert leaked == []


# ---------------------------------------------------------------------------
# 8. L1-During-L2 Coexistence (Non-Interrupting Reflex Overlay)
# ---------------------------------------------------------------------------


async def test_l1_during_l2_coexistence(tmp_path: Path) -> None:
    slow_llm = MockLLMAdapter(token_delay_ms=35)

    async with run_live_server(tmp_path, llm_adapter=slow_llm) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            await handshake(ws, device_id="pc_coexist")

            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="今天特别开心"),
                ).model_dump_json()
            )
            thinking, _ = await recv_until(
                ws, lambda f: isinstance(f, IntentFrame) and f.seq == 0
            )
            assert isinstance(thinking, IntentFrame)
            l2_turn_id = thinking.turn_id

            # Send L1 pet_head mid-stream while L2 is still running.
            await ws.send(
                EventFrame(
                    name=EventName.PET_HEAD,
                    source="mouse_click",
                    payload=EventPayload(intensity=0.7),
                ).model_dump_json()
            )

            saw_l1_intent = False
            l2_frames: list[IntentFrame] = [thinking]
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                frame = await recv_frame(ws, timeout=max(0.1, deadline - time.monotonic()))
                if isinstance(frame, IntentFrame):
                    if frame.source_layer == SourceLayer.L1:
                        saw_l1_intent = True
                        assert frame.emotion == Emotion.HAPPY
                        assert frame.action == Action.WIGGLE
                        assert frame.is_final is True
                    elif frame.turn_id == l2_turn_id:
                        l2_frames.append(frame)
                        if frame.is_final:
                            break

            assert saw_l1_intent is True
            assert l2_frames[-1].is_final is True
            assert l2_frames[-1].aborted is False
            assert "".join(f.speech_text for f in l2_frames) == "太好啦，听你这么说我也超开心！"


# ---------------------------------------------------------------------------
# 9. Multi-Device state_sync Broadcast & Unicast Intent Isolation
# ---------------------------------------------------------------------------


async def test_multi_device_state_sync_broadcast(tmp_path: Path) -> None:
    async with run_live_server(tmp_path) as srv:
        async with websockets.connect(srv.ws_url) as ws_pc:
            ack_pc = await handshake(ws_pc, device_id="pc_main_01")
            assert ack_pc.state.online_devices == ["pc_main_01"]

            async with websockets.connect(srv.ws_url) as ws_esp:
                ack_esp = await handshake(
                    ws_esp,
                    device_id="esp32_desk_01",
                    profile=DeviceProfile.ESP32_DESK,
                    capabilities=DeviceCapabilities(
                        audio_in=AudioCodec.OPUS,
                        audio_out=AudioCodec.OPUS,
                        screen=True,
                        servo_dof=2,
                    ),
                )
                # Opus requested while opus_enabled=False -> negotiated downgrade to pcm_16k
                assert ack_esp.negotiated_audio.audio_in == AudioCodec.PCM_16K
                assert ack_esp.negotiated_audio.audio_out == AudioCodec.PCM_16K
                assert set(ack_esp.state.online_devices) == {"pc_main_01", "esp32_desk_01"}

                # Existing device pc_main_01 receives state_sync when esp32_desk_01 joins
                join_sync, _ = await recv_until(ws_pc, lambda f: isinstance(f, StateSyncFrame))
                assert isinstance(join_sync, StateSyncFrame)
                assert set(join_sync.online_devices) == {"pc_main_01", "esp32_desk_01"}

                # Trigger pet_head on pc_main_01 -> intent unicast to pc_main_01 only,
                # state_sync broadcast to BOTH pc_main_01 and esp32_desk_01.
                await ws_pc.send(
                    EventFrame(
                        name=EventName.PET_HEAD,
                        source="mouse_click",
                        payload=EventPayload(intensity=0.7),
                    ).model_dump_json()
                )

                pc_intent, pc_prior = await recv_until(ws_pc, lambda f: isinstance(f, IntentFrame))
                assert isinstance(pc_intent, IntentFrame)
                assert pc_intent.source_layer == SourceLayer.L1
                pc_syncs = [f for f in pc_prior if isinstance(f, StateSyncFrame)]
                if not pc_syncs:
                    extra_sync, _ = await recv_until(
                        ws_pc, lambda f: isinstance(f, StateSyncFrame)
                    )
                    assert isinstance(extra_sync, StateSyncFrame)
                    pc_syncs.append(extra_sync)
                assert pc_syncs[-1].current_emotion == Emotion.HAPPY
                assert pc_syncs[-1].affinity == pytest.approx(51.5)

                esp_sync, esp_prior = await recv_until(
                    ws_esp, lambda f: isinstance(f, StateSyncFrame)
                )
                assert isinstance(esp_sync, StateSyncFrame)
                assert esp_sync.current_emotion == Emotion.HAPPY
                assert esp_sync.affinity == pytest.approx(51.5)
                assert not any(isinstance(f, IntentFrame) for f in esp_prior)

                # Confirm esp32_desk_01 did NOT receive pc_main_01's unicast intent
                await ws_esp.send(PingFrame(ts=555).model_dump_json())
                esp_pong, esp_between = await recv_until(
                    ws_esp, lambda f: isinstance(f, PongFrame)
                )
                assert isinstance(esp_pong, PongFrame) and esp_pong.ts == 555
                assert not any(isinstance(f, IntentFrame) for f in esp_between)

            # After esp32_desk_01 disconnects, pc_main_01 receives updated state_sync
            leave_sync, _ = await recv_until(
                ws_pc,
                lambda f: isinstance(f, StateSyncFrame)
                and f.online_devices == ["pc_main_01"],
            )
            assert isinstance(leave_sync, StateSyncFrame)
            assert leave_sync.active_device_id == "pc_main_01"
