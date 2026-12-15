"""Comprehensive Phase P2/P3 Wave 2 tests for driving-mode lifecycle, multi-device
handover, MCP tool filtering wiring, and end-to-end Opus WebSocket audio routing.

Aligned with docs/design/architecture.md (§5, §6), docs/design/protocol.md (§3.2, §3.4,
§4, §6.1, §6.2), and docs/design/roadmap.md (§4.1 Wave 2 `p23-driving-mode`, §4.3).
"""

from __future__ import annotations

import asyncio
import ctypes.util
import math
import socket
import struct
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

import app.engine.orchestrator as orchestrator_module
from app.config import Settings
from app.engine.orchestrator import Orchestrator, build_system_prompt
from app.engine.state_machine import StateMachine
from app.gateway.ws_manager import ConnectionManager
from app.main import create_app
from app.pipeline.asr_adapter import MockASRAdapter
from app.pipeline.audio_codec import (
    PCM_20MS_BYTES,
    PCM_60MS_BYTES,
    OpusCodec,
    clear_opus_probe_cache,
    compute_pcm16k_stats,
    get_audio_codec,
    is_opus_available,
)
from app.pipeline.llm_adapter import LLMAdapter, MockLLMAdapter
from app.pipeline.tts_adapter import MockSynthTTSAdapter
from app.protocol.schemas import (
    AUDIO_CHANNELS,
    AUDIO_SAMPLE_RATE,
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
    StateSyncFrame,
    parse_server_frame,
)
from app.tools.mcp_registry import MCPToolRegistry, MCPToolSpec, create_default_mcp_registry

# ---------------------------------------------------------------------------
# Helpers & Recording Test Doubles
# ---------------------------------------------------------------------------


def _make_sine_pcm(
    duration_ms: int,
    *,
    amplitude: int = 8000,
    freq_hz: float = 440.0,
) -> bytes:
    """Synthesize deterministic 16kHz / 16-bit s16le / Mono PCM sine audio."""
    num_samples = int(round((duration_ms / 1000.0) * AUDIO_SAMPLE_RATE))
    samples = [
        int(round(amplitude * math.sin(2.0 * math.pi * freq_hz * i / AUDIO_SAMPLE_RATE)))
        for i in range(num_samples)
    ]
    return struct.pack(f"<{num_samples}h", *samples)


def _slice_bytes(data: bytes, chunk_size: int) -> list[bytes]:
    return [data[i : i + chunk_size] for i in range(0, len(data), chunk_size)]


class _CapturingLLMAdapter(MockLLMAdapter):
    """MockLLMAdapter capturing exact `messages` and `tools` kwargs on every L2 call."""

    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.recorded_messages: list[list[dict[str, str]]] = []
        self.recorded_tools: list[list[dict[str, Any]] | None] = []

    async def stream_chat(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> AsyncIterator[str]:
        self.recorded_messages.append([dict(m) for m in messages])
        tools = kwargs.get("tools")
        self.recorded_tools.append(list(tools) if isinstance(tools, list) else None)
        async for chunk in super().stream_chat(messages, **kwargs):
            yield chunk


class _NoKwargsLLMAdapter(LLMAdapter):
    """Minimal LLMAdapter whose `stream_chat(self, messages)` accepts NO kwargs/tools."""

    def __init__(self) -> None:
        super().__init__()
        self.recorded_messages: list[list[dict[str, str]]] = []

    async def stream_chat(  # type: ignore[override]
        self,
        messages: list[dict[str, str]],
    ) -> AsyncIterator[str]:
        self.call_count += 1
        self.recorded_messages.append([dict(m) for m in messages])
        await asyncio.sleep(0)
        yield "[emotion:happy|action:nod]收到啦，一路顺风！"

    async def complete_json(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> str:
        _ = (messages, kwargs)
        return '{"memories": []}'


@dataclass
class LiveP23Server:
    """Handle to an in-process live uvicorn pet-core server for P2/P3 E2E tests."""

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
    def ws_manager(self) -> ConnectionManager:
        return self.app.state.ws_manager

    @property
    def state_machine(self) -> StateMachine:
        return self.app.state.state_machine

    @property
    def orchestrator(self) -> Orchestrator:
        return self.app.state.orchestrator

    @property
    def mcp_registry(self) -> MCPToolRegistry:
        return self.app.state.mcp_registry


@asynccontextmanager
async def run_live_server(
    tmp_path: Path,
    *,
    opus_enabled: bool = False,
    llm_adapter: LLMAdapter | None = None,
    asr_adapter: MockASRAdapter | None = None,
    tts_adapter: MockSynthTTSAdapter | None = None,
    mcp_registry: MCPToolRegistry | None = None,
    token_delay_ms: int = 2,
    tts_chunk_delay_ms: int = 2,
    reflex_clock: Callable[[], float] | None = None,
    ws_clock: Callable[[], float] | None = None,
    db_name: str = "driving_mode.db",
) -> AsyncIterator[LiveP23Server]:
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        pet_db_path=str(tmp_path / db_name),
        llm_provider="mock",
        llm_api_key="",
        mock_llm_token_delay_ms=token_delay_ms,
        asr_provider="mock",
        tts_provider="mock",
        mock_tts_chunk_delay_ms=tts_chunk_delay_ms,
        opus_enabled=opus_enabled,
        ws_handshake_timeout_sec=3.0,
        ws_heartbeat_interval_sec=15,
        ws_heartbeat_timeout_sec=45.0,
        ws_heartbeat_check_interval_sec=5.0,
    )
    app = create_app(
        settings=settings,
        llm_adapter=llm_adapter,
        asr_adapter=asr_adapter,
        tts_adapter=tts_adapter,
        mcp_registry=mcp_registry,
        reflex_clock=reflex_clock,
        ws_clock=ws_clock,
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
    serve_task = asyncio.create_task(server.serve(sockets=[sock]), name="test-p23-uvicorn")

    deadline = time.monotonic() + 5.0
    while not server.started:
        if serve_task.done():
            sock.close()
            raise RuntimeError(f"Uvicorn failed to start: {serve_task.exception()}")
        if time.monotonic() > deadline:
            server.should_exit = True
            await serve_task
            sock.close()
            raise TimeoutError("Timed out starting test uvicorn server")
        await asyncio.sleep(0.01)

    try:
        yield LiveP23Server(app=app, host="127.0.0.1", port=port)
    finally:
        server.should_exit = True
        await serve_task
        sock.close()


async def recv_any(ws: Any, *, timeout: float = 4.0) -> ServerFrame | bytes:
    raw = await asyncio.wait_for(ws.recv(), timeout=timeout)
    if isinstance(raw, bytes):
        return raw
    assert isinstance(raw, str), f"Expected JSON text frame, got {type(raw).__name__}"
    return parse_server_frame(raw)


async def recv_until(
    ws: Any,
    predicate: Callable[[ServerFrame | bytes], bool],
    *,
    timeout: float = 4.0,
) -> tuple[ServerFrame | bytes, list[ServerFrame | bytes]]:
    seen: list[ServerFrame | bytes] = []
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        remaining = max(0.05, deadline - time.monotonic())
        item = await recv_any(ws, timeout=remaining)
        if predicate(item):
            return item, seen
        seen.append(item)
    raise TimeoutError(f"Timed out waiting for matching frame; received so far: {seen!r}")


async def handshake(
    ws: Any,
    *,
    device_id: str,
    profile: DeviceProfile,
    capabilities: DeviceCapabilities,
) -> HelloAckFrame:
    hello = HelloFrame(
        device_id=device_id,
        profile=profile,
        capabilities=capabilities,
    )
    await ws.send(hello.model_dump_json())
    ack = await recv_any(ws)
    assert isinstance(ack, HelloAckFrame)
    return ack


async def run_text_turn(ws: Any, text: str) -> list[IntentFrame]:
    await ws.send(
        EventFrame(
            name=EventName.TEXT_INPUT,
            source="keyboard",
            payload=EventPayload(text=text),
        ).model_dump_json()
    )
    l2_intents: list[IntentFrame] = []
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
        if isinstance(item, bytes):
            continue
        assert not isinstance(item, ErrorFrame), f"Unexpected ErrorFrame: {item}"
        if isinstance(item, IntentFrame) and item.source_layer == SourceLayer.L2:
            l2_intents.append(item)
            if item.is_final:
                break
    assert l2_intents and l2_intents[-1].is_final is True
    return l2_intents


def _tool_names_from_openai(tools: list[dict[str, Any]] | None) -> set[str]:
    if not tools:
        return set()
    return {str(t["function"]["name"]) for t in tools}


# ---------------------------------------------------------------------------
# 1. Strict 6-Event Protocol Guard & Brain/Body Prompt Policy Unit Checks
# ---------------------------------------------------------------------------


def test_strict_six_event_names_and_driving_prompt_policy_purity() -> None:
    """EventName must remain strictly the 6 standard events; prompt obeys C1 decoupling."""
    assert len(EventName) == 6
    assert {e.value for e in EventName} == {
        "text_input",
        "pet_head",
        "shake",
        "vehicle_ignition_off",
        "system_idle",
        "dnd_changed",
    }

    registry = create_default_mcp_registry()
    car_caps = DeviceCapabilities(
        audio_in=AudioCodec.OPUS,
        audio_out=AudioCodec.OPUS,
        screen=False,
        servo_dof=0,
        driving_mode_capable=True,
    )
    driving_tools = registry.filter_for_device(
        DeviceProfile.VEHICLE_ESP32,
        car_caps,
        driving_mode=True,
    )

    from app.protocol.schemas import PetStateSnapshot

    driving_prompt = build_system_prompt(
        PetStateSnapshot(driving_mode=True),
        available_tools=driving_tools,
    )
    assert "驾驶模式策略（Driving Mode）" in driving_prompt
    assert "纯语音交互" in driving_prompt
    assert "安全优先" in driving_prompt
    assert "30 字" in driving_prompt
    assert "Markdown" in driving_prompt
    assert "列表" in driving_prompt
    assert "禁止诱导低头看屏" in driving_prompt
    assert "vehicle_nav_eta" in driving_prompt
    assert "vehicle_safety_alert" in driving_prompt
    assert "pet_time_now" in driving_prompt
    for excluded in (
        "desktop_active_window",
        "desktop_clipboard_note",
        "desktop_notify",
        "desk_track_face",
        "vehicle_trip_report",
    ):
        assert excluded not in driving_prompt

    # Strict C1 Brain/Body decoupling guard (no UI coords / rendering / servo PWM terms)
    for forbidden in ("px", "Canvas", "DOM", "PWM", "servo angle", "坐标"):
        assert forbidden not in driving_prompt

    non_driving_prompt = build_system_prompt(PetStateSnapshot(driving_mode=False))
    assert "驾驶模式策略（Driving Mode）" not in non_driving_prompt


# ---------------------------------------------------------------------------
# 2. Connect Activation, Multi-Device Priority & Non-Vehicle Non-Preemption
# ---------------------------------------------------------------------------


async def test_vehicle_connect_activates_driving_mode_and_holds_priority_over_pc(
    tmp_path: Path,
) -> None:
    clock = [100.0]

    async with run_live_server(tmp_path, ws_clock=lambda: clock[0]) as srv:
        async with websockets.connect(srv.ws_url) as ws_pc:
            ack_pc = await handshake(
                ws_pc,
                device_id="pc_main_01",
                profile=DeviceProfile.PC_DESKTOP,
                capabilities=DeviceCapabilities(
                    audio_in=AudioCodec.PCM_16K,
                    audio_out=AudioCodec.PCM_16K,
                    screen=True,
                    servo_dof=0,
                ),
            )
            assert ack_pc.state.driving_mode is False
            assert ack_pc.state.active_device_id == "pc_main_01"
            assert srv.state_machine.driving_mode is False

            # Vehicle connects with driving_mode_capable=True -> activates driving mode & preempts
            clock[0] = 110.0
            async with websockets.connect(srv.ws_url) as ws_car:
                ack_car = await handshake(
                    ws_car,
                    device_id="car_esp32_01",
                    profile=DeviceProfile.VEHICLE_ESP32,
                    capabilities=DeviceCapabilities(
                        audio_in=AudioCodec.PCM_16K,
                        audio_out=AudioCodec.PCM_16K,
                        screen=False,
                        servo_dof=0,
                        driving_mode_capable=True,
                    ),
                )
                assert ack_car.state.driving_mode is True
                assert ack_car.state.active_device_id == "car_esp32_01"
                assert set(ack_car.state.online_devices) == {"pc_main_01", "car_esp32_01"}
                assert srv.state_machine.driving_mode is True
                assert srv.ws_manager.active_device_id == "car_esp32_01"
                car_session = srv.ws_manager.get_session("car_esp32_01")
                assert car_session is not None and car_session.driving_active is True

                # PC receives state_sync broadcasting driving_mode=True and active_device_id=car
                pc_sync, _ = await recv_until(
                    ws_pc,
                    lambda f: isinstance(f, StateSyncFrame) and f.driving_mode is True,
                )
                assert isinstance(pc_sync, StateSyncFrame)
                assert pc_sync.active_device_id == "car_esp32_01"
                assert set(pc_sync.online_devices) == {"pc_main_01", "car_esp32_01"}

                # GET /health reflects driving_mode=True and active vehicle
                async with httpx.AsyncClient(base_url=srv.http_url) as client:
                    body = (await client.get("/health")).json()
                    assert body["active_device_id"] == "car_esp32_01"
                    assert body["pet_state"]["driving_mode"] is True

                # PC interactive event while vehicle is actively driving MUST NOT steal priority!
                clock[0] = 120.0
                await ws_pc.send(
                    EventFrame(
                        name=EventName.PET_HEAD,
                        source="mouse_click",
                        payload=EventPayload(intensity=0.7),
                    ).model_dump_json()
                )
                pc_intent, _ = await recv_until(ws_pc, lambda f: isinstance(f, IntentFrame))
                assert isinstance(pc_intent, IntentFrame)
                assert srv.ws_manager.active_device_id == "car_esp32_01"
                assert srv.state_machine.driving_mode is True


async def test_vehicle_with_driving_mode_capable_false_does_not_activate_driving(
    tmp_path: Path,
) -> None:
    async with run_live_server(tmp_path) as srv:
        async with websockets.connect(srv.ws_url) as ws_pc:
            await handshake(
                ws_pc,
                device_id="pc_main_01",
                profile=DeviceProfile.PC_DESKTOP,
                capabilities=DeviceCapabilities(screen=True),
            )
            async with websockets.connect(srv.ws_url) as ws_car:
                ack_car = await handshake(
                    ws_car,
                    device_id="car_static_01",
                    profile=DeviceProfile.VEHICLE_ESP32,
                    capabilities=DeviceCapabilities(
                        screen=False,
                        driving_mode_capable=False,
                    ),
                )
                assert ack_car.state.driving_mode is False
                assert ack_car.state.active_device_id == "pc_main_01"
                assert srv.state_machine.driving_mode is False
                assert srv.ws_manager.active_device_id == "pc_main_01"

                # Even imu_6axis shake must NOT activate driving_mode when capable=False
                await ws_car.send(
                    EventFrame(
                        name=EventName.SHAKE,
                        source="imu_6axis",
                        payload=EventPayload(intensity=0.9, reason="hard_brake"),
                    ).model_dump_json()
                )
                await recv_until(ws_car, lambda f: isinstance(f, IntentFrame))
                assert srv.state_machine.driving_mode is False


# ---------------------------------------------------------------------------
# 3. L2 Prompt & Capability-Filtered MCP Tools Across All 3 Device Profiles
# ---------------------------------------------------------------------------


async def test_l2_driving_prompt_and_mcp_tool_filtering_across_profiles(
    tmp_path: Path,
) -> None:
    llm = _CapturingLLMAdapter(token_delay_ms=1)

    async with run_live_server(
        tmp_path,
        llm_adapter=llm,
        tts_chunk_delay_ms=1,
    ) as srv:
        # 1) pc_desktop (non-driving, screen=True, tools=["desktop_notify"])
        async with websockets.connect(srv.ws_url) as ws_pc:
            await handshake(
                ws_pc,
                device_id="pc_desktop_01",
                profile=DeviceProfile.PC_DESKTOP,
                capabilities=DeviceCapabilities(
                    audio_in=AudioCodec.PCM_16K,
                    audio_out=AudioCodec.NONE,
                    screen=True,
                    servo_dof=0,
                    tools=["desktop_notify"],
                ),
            )
            await run_text_turn(ws_pc, "帮我看看当前工作状态")

        # 2) esp32_desk (non-driving, screen=True, servo_dof=2)
        async with websockets.connect(srv.ws_url) as ws_desk:
            await handshake(
                ws_desk,
                device_id="esp32_desk_01",
                profile=DeviceProfile.ESP32_DESK,
                capabilities=DeviceCapabilities(
                    audio_in=AudioCodec.PCM_16K,
                    audio_out=AudioCodec.NONE,
                    screen=True,
                    servo_dof=2,
                ),
            )
            await run_text_turn(ws_desk, "看着我聊天吧")

        # 3) vehicle_esp32 (driving_mode=True -> then ignition_off -> parked L2 comparison!)
        async with websockets.connect(srv.ws_url) as ws_car:
            ack_car = await handshake(
                ws_car,
                device_id="car_esp32_01",
                profile=DeviceProfile.VEHICLE_ESP32,
                capabilities=DeviceCapabilities(
                    audio_in=AudioCodec.PCM_16K,
                    audio_out=AudioCodec.NONE,
                    screen=False,
                    servo_dof=0,
                    driving_mode_capable=True,
                ),
            )
            assert ack_car.state.driving_mode is True
            await run_text_turn(ws_car, "还有多久到公司")

            # Park vehicle via vehicle_ignition_off -> driving_mode=False -> parked tool unlocked
            await ws_car.send(
                EventFrame(
                    name=EventName.VEHICLE_IGNITION_OFF,
                    source="can_bus",
                    payload=EventPayload(reason="engine_stop"),
                ).model_dump_json()
            )
            await recv_until(
                ws_car,
                lambda f: isinstance(f, IntentFrame) and f.source_layer == SourceLayer.L1,
            )
            assert srv.state_machine.driving_mode is False

            await run_text_turn(ws_car, "帮我总结一下今天的行程")

    assert len(llm.recorded_messages) == 4
    pc_prompt = llm.recorded_messages[0][0]["content"]
    desk_prompt = llm.recorded_messages[1][0]["content"]
    car_driving_prompt = llm.recorded_messages[2][0]["content"]
    car_parked_prompt = llm.recorded_messages[3][0]["content"]

    pc_tools = _tool_names_from_openai(llm.recorded_tools[0])
    desk_tools = _tool_names_from_openai(llm.recorded_tools[1])
    car_driving_tools = _tool_names_from_openai(llm.recorded_tools[2])
    car_parked_tools = _tool_names_from_openai(llm.recorded_tools[3])

    # A. pc_desktop (non-driving)
    assert "驾驶模式策略（Driving Mode）" not in pc_prompt
    assert pc_tools == {
        "desktop_active_window",
        "desktop_clipboard_note",
        "desktop_notify",
        "pet_time_now",
    }
    for name in (
        "desktop_active_window",
        "desktop_clipboard_note",
        "desktop_notify",
        "pet_time_now",
    ):
        assert name in pc_prompt
    for excluded in (
        "desk_track_face",
        "vehicle_nav_eta",
        "vehicle_safety_alert",
        "vehicle_trip_report",
    ):
        assert excluded not in pc_prompt

    # B. esp32_desk (servo_dof=2, non-driving)
    assert "驾驶模式策略（Driving Mode）" not in desk_prompt
    assert desk_tools == {"desk_track_face", "pet_time_now"}
    assert "desk_track_face" in desk_prompt
    assert "pet_time_now" in desk_prompt
    for excluded in (
        "desktop_active_window",
        "desktop_clipboard_note",
        "desktop_notify",
        "vehicle_nav_eta",
        "vehicle_safety_alert",
        "vehicle_trip_report",
    ):
        assert excluded not in desk_prompt

    # C. vehicle_esp32 (driving_mode=True)
    assert "驾驶模式策略（Driving Mode）" in car_driving_prompt
    assert "纯语音交互" in car_driving_prompt
    assert "安全优先" in car_driving_prompt
    assert "30 字" in car_driving_prompt
    assert "Markdown" in car_driving_prompt
    assert "禁止诱导低头看屏" in car_driving_prompt
    assert car_driving_tools == {
        "vehicle_nav_eta",
        "vehicle_safety_alert",
        "pet_time_now",
    }
    for name in ("vehicle_nav_eta", "vehicle_safety_alert", "pet_time_now"):
        assert name in car_driving_prompt
    for excluded in (
        "desktop_active_window",
        "desktop_clipboard_note",
        "desktop_notify",
        "desk_track_face",
        "vehicle_trip_report",
    ):
        assert excluded not in car_driving_prompt
        assert excluded not in car_driving_tools

    # D. vehicle_esp32 (parked after vehicle_ignition_off -> driving_mode=False)
    assert "驾驶模式策略（Driving Mode）" not in car_parked_prompt
    assert car_parked_tools == {
        "vehicle_nav_eta",
        "vehicle_safety_alert",
        "vehicle_trip_report",
        "pet_time_now",
    }
    assert "vehicle_trip_report" in car_parked_prompt
    assert "desktop_active_window" not in car_parked_prompt
    assert "desk_track_face" not in car_parked_prompt


async def test_no_kwargs_llm_adapter_and_custom_mcp_registry_injection(
    tmp_path: Path,
) -> None:
    """Orchestrator never raises TypeError on LLMAdapters without `tools`/`**kwargs`."""
    custom_registry = MCPToolRegistry(
        [
            MCPToolSpec(
                name="vehicle_voice_beacon",
                description="车载语音安全播报测试工具",
                allowed_profiles=(DeviceProfile.VEHICLE_ESP32,),
                allowed_in_driving_mode=True,
            ),
        ]
    )
    minimal_llm = _NoKwargsLLMAdapter()

    async with run_live_server(
        tmp_path,
        llm_adapter=minimal_llm,
        mcp_registry=custom_registry,
    ) as srv:
        assert srv.mcp_registry is custom_registry
        async with websockets.connect(srv.ws_url) as ws_car:
            await handshake(
                ws_car,
                device_id="car_custom_01",
                profile=DeviceProfile.VEHICLE_ESP32,
                capabilities=DeviceCapabilities(audio_out=AudioCodec.NONE, screen=False),
            )
            intents = await run_text_turn(ws_car, "你好")
            assert "".join(f.speech_text for f in intents) == "收到啦，一路顺风！"

    assert minimal_llm.call_count == 1
    sys_prompt = minimal_llm.recorded_messages[0][0]["content"]
    assert "vehicle_voice_beacon" in sys_prompt
    assert "驾驶模式策略（Driving Mode）" in sys_prompt


# ---------------------------------------------------------------------------
# 4. vehicle_ignition_off Cancels Active L2, Emits sleepy/sleep_curl & Handover
# ---------------------------------------------------------------------------


async def test_vehicle_ignition_off_cancels_active_l2_and_hands_back_to_most_recent_desk(
    tmp_path: Path,
) -> None:
    ws_now = [100.0]
    reflex_now = [100.0]
    slow_llm = MockLLMAdapter(
        token_delay_ms=35,
        chunk_size=4,
        fixed_response="[emotion:happy|action:nod]前方道路顺畅，预计十五分钟后到达目的地，祝你一路平安。",
    )
    slow_tts = MockSynthTTSAdapter(chunk_delay_ms=10)

    async with run_live_server(
        tmp_path,
        llm_adapter=slow_llm,
        tts_adapter=slow_tts,
        ws_clock=lambda: ws_now[0],
        reflex_clock=lambda: reflex_now[0],
    ) as srv:
        async with websockets.connect(srv.ws_url) as ws_pc:
            await handshake(
                ws_pc,
                device_id="pc_main_01",
                profile=DeviceProfile.PC_DESKTOP,
                capabilities=DeviceCapabilities(screen=True),
            )

            # Connect esp32_desk later and interact with it so esp32_desk is most recently active
            ws_now[0] = 110.0
            async with websockets.connect(srv.ws_url) as ws_desk:
                await handshake(
                    ws_desk,
                    device_id="esp32_desk_01",
                    profile=DeviceProfile.ESP32_DESK,
                    capabilities=DeviceCapabilities(screen=True, servo_dof=2),
                )
                ws_now[0] = 120.0
                await ws_desk.send(
                    EventFrame(
                        name=EventName.PET_HEAD,
                        source="touch_sensor",
                        payload=EventPayload(intensity=0.7),
                    ).model_dump_json()
                )
                await recv_until(ws_desk, lambda f: isinstance(f, IntentFrame))
                assert srv.ws_manager.active_device_id == "esp32_desk_01"

                # Now vehicle connects and takes over driving priority
                ws_now[0] = 130.0
                async with websockets.connect(srv.ws_url) as ws_car:
                    await handshake(
                        ws_car,
                        device_id="car_esp32_01",
                        profile=DeviceProfile.VEHICLE_ESP32,
                        capabilities=DeviceCapabilities(
                            audio_in=AudioCodec.PCM_16K,
                            audio_out=AudioCodec.PCM_16K,
                            screen=False,
                            driving_mode_capable=True,
                        ),
                    )
                    assert srv.state_machine.driving_mode is True
                    assert srv.ws_manager.active_device_id == "car_esp32_01"

                    # Start a slow L2 turn with streaming TTS on vehicle
                    await ws_car.send(
                        EventFrame(
                            name=EventName.TEXT_INPUT,
                            source="keyboard",
                            payload=EventPayload(text="还有多久到家"),
                        ).model_dump_json()
                    )
                    thinking, _ = await recv_until(
                        ws_car,
                        lambda f: isinstance(f, IntentFrame) and f.seq == 0,
                    )
                    assert isinstance(thinking, IntentFrame)
                    l2_turn_id = thinking.turn_id

                    # Send vehicle_ignition_off mid-turn
                    ws_now[0] = 140.0
                    reflex_now[0] = 140.0
                    await ws_car.send(
                        EventFrame(
                            name=EventName.VEHICLE_IGNITION_OFF,
                            source="can_bus",
                            payload=EventPayload(reason="engine_stop"),
                        ).model_dump_json()
                    )

                    l1_sleep, prior = await recv_until(
                        ws_car,
                        lambda f: isinstance(f, IntentFrame) and f.source_layer == SourceLayer.L1,
                        timeout=4.0,
                    )
                    assert isinstance(l1_sleep, IntentFrame)
                    assert l1_sleep.emotion == Emotion.SLEEPY
                    assert l1_sleep.action == Action.SLEEP_CURL
                    assert l1_sleep.is_final is True

                    # Active L2 turn MUST be aborted BEFORE L1 sleepy intent
                    aborted_l2 = [
                        f
                        for f in prior
                        if isinstance(f, IntentFrame)
                        and f.turn_id == l2_turn_id
                        and f.is_final
                        and f.aborted
                    ]
                    assert len(aborted_l2) == 1
                    assert srv.state_machine.driving_mode is False
                    assert srv.orchestrator.active_turn_ids == {}
                    car_session = srv.ws_manager.get_session("car_esp32_01")
                    assert car_session is not None and car_session.driving_active is False

                    # Active device handed back to most recently active desk device (esp32_desk_01)
                    assert srv.ws_manager.active_device_id == "esp32_desk_01"

                    # Both pc_desktop and esp32_desk first saw car take over driving mode,
                    # then receive the post-ignition-off sleepy handover to esp32_desk_01.
                    pc_drive_sync, _ = await recv_until(
                        ws_pc,
                        lambda f: isinstance(f, StateSyncFrame)
                        and f.driving_mode is True
                        and f.active_device_id == "car_esp32_01",
                    )
                    assert isinstance(pc_drive_sync, StateSyncFrame)

                    pc_sync, _ = await recv_until(
                        ws_pc,
                        lambda f: isinstance(f, StateSyncFrame)
                        and f.driving_mode is False
                        and f.active_device_id == "esp32_desk_01"
                        and f.current_emotion == Emotion.SLEEPY,
                    )
                    assert isinstance(pc_sync, StateSyncFrame)

                    desk_drive_sync, _ = await recv_until(
                        ws_desk,
                        lambda f: isinstance(f, StateSyncFrame)
                        and f.driving_mode is True
                        and f.active_device_id == "car_esp32_01",
                    )
                    assert isinstance(desk_drive_sync, StateSyncFrame)

                    desk_sync, _ = await recv_until(
                        ws_desk,
                        lambda f: isinstance(f, StateSyncFrame)
                        and f.driving_mode is False
                        and f.active_device_id == "esp32_desk_01"
                        and f.current_emotion == Emotion.SLEEPY,
                    )
                    assert isinstance(desk_sync, StateSyncFrame)


# ---------------------------------------------------------------------------
# 5. Re-Entry While Connected: imu_6axis shake AND uplink audio_start
# ---------------------------------------------------------------------------


async def test_reentry_via_imu_shake_and_uplink_audio_start(tmp_path: Path) -> None:
    reflex_now = [200.0]
    ws_now = [200.0]
    llm = _CapturingLLMAdapter(token_delay_ms=2)
    asr = MockASRAdapter(fixed_text="查一下前方路况")
    tts = MockSynthTTSAdapter(chunk_delay_ms=2)

    async with run_live_server(
        tmp_path,
        llm_adapter=llm,
        asr_adapter=asr,
        tts_adapter=tts,
        reflex_clock=lambda: reflex_now[0],
        ws_clock=lambda: ws_now[0],
    ) as srv:
        async with websockets.connect(srv.ws_url) as ws_pc:
            await handshake(
                ws_pc,
                device_id="pc_main_01",
                profile=DeviceProfile.PC_DESKTOP,
                capabilities=DeviceCapabilities(screen=True),
            )
            ws_now[0] = 210.0
            async with websockets.connect(srv.ws_url) as ws_car:
                await handshake(
                    ws_car,
                    device_id="car_esp32_01",
                    profile=DeviceProfile.VEHICLE_ESP32,
                    capabilities=DeviceCapabilities(
                        audio_in=AudioCodec.PCM_16K,
                        audio_out=AudioCodec.PCM_16K,
                        screen=False,
                        driving_mode_capable=True,
                    ),
                )
                assert srv.state_machine.driving_mode is True
                assert srv.ws_manager.active_device_id == "car_esp32_01"

                # Exit driving mode via vehicle_ignition_off -> hands back to pc_main_01
                ws_now[0] = 220.0
                reflex_now[0] = 220.0
                await ws_car.send(
                    EventFrame(
                        name=EventName.VEHICLE_IGNITION_OFF,
                        source="can_bus",
                        payload=EventPayload(reason="engine_stop"),
                    ).model_dump_json()
                )
                await recv_until(
                    ws_car,
                    lambda f: isinstance(f, IntentFrame) and f.source_layer == SourceLayer.L1,
                )
                assert srv.state_machine.driving_mode is False
                assert srv.ws_manager.active_device_id == "pc_main_01"

                # Re-entry Path A: connected vehicle sends shake(source="imu_6axis", hard_brake)
                ws_now[0] = 230.0
                reflex_now[0] = 230.0
                await ws_car.send(
                    EventFrame(
                        name=EventName.SHAKE,
                        source="imu_6axis",
                        payload=EventPayload(intensity=0.9, reason="hard_brake"),
                    ).model_dump_json()
                )
                brake_intent, _ = await recv_until(
                    ws_car,
                    lambda f: isinstance(f, IntentFrame) and f.source_layer == SourceLayer.L1,
                )
                assert isinstance(brake_intent, IntentFrame)
                assert brake_intent.emotion == Emotion.DIZZY
                assert brake_intent.action == Action.SHAKE_HEAD
                assert brake_intent.speech_text == "急刹啦，注意安全！"
                assert srv.state_machine.driving_mode is True
                assert srv.ws_manager.active_device_id == "car_esp32_01"
                car_session = srv.ws_manager.get_session("car_esp32_01")
                assert car_session is not None and car_session.driving_active is True

                pc_reenter_sync, _ = await recv_until(
                    ws_pc,
                    lambda f: isinstance(f, StateSyncFrame)
                    and f.driving_mode is True
                    and f.active_device_id == "car_esp32_01"
                    and f.current_emotion == Emotion.DIZZY,
                )
                assert isinstance(pc_reenter_sync, StateSyncFrame)

                # Exit again (advance past 5s ignition_off cooldown)
                ws_now[0] = 240.0
                reflex_now[0] = 240.0
                await ws_car.send(
                    EventFrame(
                        name=EventName.VEHICLE_IGNITION_OFF,
                        source="can_bus",
                        payload=EventPayload(reason="parked"),
                    ).model_dump_json()
                )
                await recv_until(
                    ws_car,
                    lambda f: isinstance(f, IntentFrame) and f.source_layer == SourceLayer.L1,
                )
                assert srv.state_machine.driving_mode is False
                assert srv.ws_manager.active_device_id == "pc_main_01"

                # Re-entry Path B: connected vehicle initiates voice via uplink audio_start
                ws_now[0] = 250.0
                await ws_car.send(
                    AudioStartFrame(
                        codec=AudioCodec.PCM_16K,
                        sample_rate=AUDIO_SAMPLE_RATE,
                        channels=AUDIO_CHANNELS,
                        frame_ms=20,
                    ).model_dump_json()
                )
                listening_intent, _ = await recv_until(
                    ws_car,
                    lambda f: isinstance(f, IntentFrame)
                    and f.source_layer == SourceLayer.SYSTEM
                    and f.emotion == Emotion.LISTENING,
                )
                assert isinstance(listening_intent, IntentFrame)
                assert srv.state_machine.driving_mode is True
                assert srv.ws_manager.active_device_id == "car_esp32_01"
                assert car_session.driving_active is True

                # PC observes driving_mode=True and active_device_id=car_esp32_01 via state_sync
                pc_voice_sync, _ = await recv_until(
                    ws_pc,
                    lambda f: isinstance(f, StateSyncFrame)
                    and f.driving_mode is True
                    and f.active_device_id == "car_esp32_01"
                    and f.current_emotion == Emotion.LISTENING,
                )
                assert isinstance(pc_voice_sync, StateSyncFrame)

                # Stream speech PCM -> ASR -> L2 runs under Driving Mode prompt & safe tools!
                for chunk in _slice_bytes(_make_sine_pcm(240), PCM_20MS_BYTES):
                    await ws_car.send(chunk)
                await ws_car.send(
                    AudioEndFrame(reason=AudioEndReason.SPEECH_END).model_dump_json()
                )
                await recv_until(
                    ws_car,
                    lambda f: isinstance(f, IntentFrame)
                    and f.source_layer == SourceLayer.L2
                    and f.is_final,
                )

                assert len(llm.recorded_messages) == 1
                sys_prompt = llm.recorded_messages[0][0]["content"]
                assert "驾驶模式策略（Driving Mode）" in sys_prompt
                assert _tool_names_from_openai(llm.recorded_tools[0]) == {
                    "vehicle_nav_eta",
                    "vehicle_safety_alert",
                    "pet_time_now",
                }

                # Cooldown resilience: quick vehicle_ignition_off inside 5s cooldown MUST still
                # clear driving_mode=False and hand active_device_id back to pc_main_01!
                ws_now[0] = 251.0
                reflex_now[0] = 242.0  # Only 2s after previous ignition_off (< 5.0s cooldown)
                await ws_car.send(
                    EventFrame(
                        name=EventName.VEHICLE_IGNITION_OFF,
                        source="can_bus",
                        payload=EventPayload(reason="quick_stop"),
                    ).model_dump_json()
                )
                await ws_car.send(PingFrame(ts=505).model_dump_json())
                await recv_until(ws_car, lambda f: isinstance(f, PongFrame) and f.ts == 505)
                assert srv.state_machine.driving_mode is False
                assert srv.ws_manager.active_device_id == "pc_main_01"
                assert car_session.driving_active is False


# ---------------------------------------------------------------------------
# 6. Vehicle Disconnect & Heartbeat Timeout Handover
# ---------------------------------------------------------------------------


async def test_vehicle_disconnect_and_multi_vehicle_handover(tmp_path: Path) -> None:
    ws_now = [300.0]

    async with run_live_server(tmp_path, ws_clock=lambda: ws_now[0]) as srv:
        async with websockets.connect(srv.ws_url) as ws_pc:
            await handshake(
                ws_pc,
                device_id="pc_main_01",
                profile=DeviceProfile.PC_DESKTOP,
                capabilities=DeviceCapabilities(screen=True),
            )

            # Connect two vehicles simultaneously: car_01 and car_02
            ws_now[0] = 310.0
            async with websockets.connect(srv.ws_url) as ws_car1:
                await handshake(
                    ws_car1,
                    device_id="car_01",
                    profile=DeviceProfile.VEHICLE_ESP32,
                    capabilities=DeviceCapabilities(screen=False, driving_mode_capable=True),
                )
                assert srv.state_machine.driving_mode is True
                assert srv.ws_manager.active_device_id == "car_01"

                ws_now[0] = 320.0
                async with websockets.connect(srv.ws_url) as ws_car2:
                    await handshake(
                        ws_car2,
                        device_id="car_02",
                        profile=DeviceProfile.VEHICLE_ESP32,
                        capabilities=DeviceCapabilities(screen=False, driving_mode_capable=True),
                    )
                    assert srv.state_machine.driving_mode is True
                    assert srv.ws_manager.active_device_id == "car_02"

                # car_02 disconnected while car_01 is still driving -> driving_mode stays True!
                sync_after_car2, _ = await recv_until(
                    ws_pc,
                    lambda f: isinstance(f, StateSyncFrame)
                    and "car_02" not in f.online_devices
                    and "car_01" in f.online_devices,
                )
                assert isinstance(sync_after_car2, StateSyncFrame)
                assert sync_after_car2.driving_mode is True
                assert sync_after_car2.active_device_id == "car_01"
                assert srv.state_machine.driving_mode is True
                assert srv.ws_manager.active_device_id == "car_01"

            # Last vehicle car_01 disconnects -> driving_mode=False, hands back to pc_main_01!
            sync_after_car1, _ = await recv_until(
                ws_pc,
                lambda f: isinstance(f, StateSyncFrame)
                and f.online_devices == ["pc_main_01"],
            )
            assert isinstance(sync_after_car1, StateSyncFrame)
            assert sync_after_car1.driving_mode is False
            assert sync_after_car1.active_device_id == "pc_main_01"
            assert srv.state_machine.driving_mode is False
            assert srv.ws_manager.active_device_id == "pc_main_01"

        # Lone vehicle connects & disconnects -> driving_mode=False and active_device_id=None
        ws_now[0] = 350.0
        async with websockets.connect(srv.ws_url) as ws_solo_car:
            await handshake(
                ws_solo_car,
                device_id="car_solo",
                profile=DeviceProfile.VEHICLE_ESP32,
                capabilities=DeviceCapabilities(screen=False, driving_mode_capable=True),
            )
            assert srv.state_machine.driving_mode is True
            assert srv.ws_manager.active_device_id == "car_solo"

        # Wait briefly for server disconnect cleanup
        deadline = time.monotonic() + 2.0
        while srv.ws_manager.online_count > 0 and time.monotonic() < deadline:
            await asyncio.sleep(0.01)
        assert srv.ws_manager.online_count == 0
        assert srv.ws_manager.active_device_id is None
        assert srv.state_machine.driving_mode is False


async def test_vehicle_heartbeat_timeout_clears_driving_mode_and_hands_back(
    tmp_path: Path,
) -> None:
    ws_now = [400.0]

    async with run_live_server(tmp_path, ws_clock=lambda: ws_now[0]) as srv:
        async with websockets.connect(srv.ws_url) as ws_pc:
            await handshake(
                ws_pc,
                device_id="pc_keepalive",
                profile=DeviceProfile.PC_DESKTOP,
                capabilities=DeviceCapabilities(screen=True),
            )
            ws_now[0] = 405.0
            async with websockets.connect(srv.ws_url) as ws_car:
                await handshake(
                    ws_car,
                    device_id="car_timeout",
                    profile=DeviceProfile.VEHICLE_ESP32,
                    capabilities=DeviceCapabilities(screen=False, driving_mode_capable=True),
                )
                assert srv.state_machine.driving_mode is True
                assert srv.ws_manager.active_device_id == "car_timeout"

                # Keep pc alive while car goes silent past 45s heartbeat timeout
                srv.ws_manager.touch_heartbeat("pc_keepalive", now=445.0)
                timed_out = await srv.ws_manager.sweep_stale_sessions(now=455.0)
                assert timed_out == ["car_timeout"]
                assert srv.state_machine.driving_mode is False
                assert srv.ws_manager.active_device_id == "pc_keepalive"

                pc_sync, _ = await recv_until(
                    ws_pc,
                    lambda f: isinstance(f, StateSyncFrame)
                    and f.driving_mode is False
                    and f.active_device_id == "pc_keepalive"
                    and f.online_devices == ["pc_keepalive"],
                )
                assert isinstance(pc_sync, StateSyncFrame)


# ---------------------------------------------------------------------------
# 7. End-to-End Opus WebSocket Audio Flow (20ms & 60ms) + Leak-Free Cleanup
# ---------------------------------------------------------------------------


@pytest.mark.skipif(not is_opus_available(), reason="Native libopus is not installed on host")
@pytest.mark.parametrize(
    ("profile", "device_id", "frame_ms", "pcm_frame_bytes", "expect_driving"),
    [
        (DeviceProfile.VEHICLE_ESP32, "car_opus_20", 20, PCM_20MS_BYTES, True),
        (DeviceProfile.ESP32_DESK, "desk_opus_60", 60, PCM_60MS_BYTES, False),
    ],
)
async def test_e2e_opus_websocket_uplink_asr_l2_downlink_tts_and_codec_cleanup(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    profile: DeviceProfile,
    device_id: str,
    frame_ms: int,
    pcm_frame_bytes: int,
    expect_driving: bool,
) -> None:
    """Full live WS E2E Opus flow: handshake -> Opus uplink -> ASR -> L2 -> Opus downlink."""
    created_codecs: list[OpusCodec] = []
    closed_codecs: list[OpusCodec] = []

    original_get_audio_codec = orchestrator_module.get_audio_codec

    def _tracking_get_audio_codec(*args: Any, **kwargs: Any) -> Any:
        codec = original_get_audio_codec(*args, **kwargs)
        if isinstance(codec, OpusCodec):
            created_codecs.append(codec)
            orig_close = codec.close

            def _tracked_close() -> None:
                if codec not in closed_codecs:
                    closed_codecs.append(codec)
                orig_close()

            codec.close = _tracked_close  # type: ignore[method-assign]
        return codec

    monkeypatch.setattr(orchestrator_module, "get_audio_codec", _tracking_get_audio_codec)

    llm = _CapturingLLMAdapter(token_delay_ms=2)
    asr = MockASRAdapter(fixed_text="今天好累啊")
    tts = MockSynthTTSAdapter(chunk_delay_ms=2)

    async with run_live_server(
        tmp_path,
        opus_enabled=True,
        llm_adapter=llm,
        asr_adapter=asr,
        tts_adapter=tts,
        db_name=f"opus_{device_id}.db",
    ) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            ack = await handshake(
                ws,
                device_id=device_id,
                profile=profile,
                capabilities=DeviceCapabilities(
                    audio_in=AudioCodec.OPUS,
                    audio_out=AudioCodec.OPUS,
                    screen=(profile == DeviceProfile.ESP32_DESK),
                    servo_dof=(2 if profile == DeviceProfile.ESP32_DESK else 0),
                    driving_mode_capable=expect_driving,
                ),
            )
            assert ack.negotiated_audio.audio_in == AudioCodec.OPUS
            assert ack.negotiated_audio.audio_out == AudioCodec.OPUS
            assert ack.negotiated_audio.sample_rate == AUDIO_SAMPLE_RATE
            assert ack.negotiated_audio.channels == AUDIO_CHANNELS
            assert ack.state.driving_mode is expect_driving

            # Client encodes 240ms of synthetic speech PCM into raw Opus packets
            speech_pcm = _make_sine_pcm(240, amplitude=9000, freq_hz=440.0)
            with OpusCodec(frame_ms=frame_ms) as client_enc:
                uplink_packets = client_enc.encode_pcm_stream(
                    speech_pcm,
                    frame_ms=frame_ms,
                    pad_last=False,
                )
            assert len(uplink_packets) == (240 // frame_ms)
            assert all(0 < len(pkt) < pcm_frame_bytes for pkt in uplink_packets)

            # Start Opus uplink stream
            await ws.send(
                AudioStartFrame(
                    codec=AudioCodec.OPUS,
                    sample_rate=AUDIO_SAMPLE_RATE,
                    channels=AUDIO_CHANNELS,
                    frame_ms=frame_ms,  # type: ignore[arg-type]
                ).model_dump_json()
            )
            await recv_until(
                ws,
                lambda f: isinstance(f, IntentFrame)
                and f.source_layer == SourceLayer.SYSTEM
                and f.emotion == Emotion.LISTENING,
            )

            # Inject a corrupt Opus packet mid-stream -> recoverable INVALID_FRAME!
            await ws.send(b"\xff\xff\xff")
            corrupt_err, _ = await recv_until(ws, lambda f: isinstance(f, ErrorFrame))
            assert isinstance(corrupt_err, ErrorFrame)
            assert corrupt_err.code == ErrorCode.INVALID_FRAME
            assert corrupt_err.recoverable is True

            # Send all valid raw Opus packets and end speech
            for pkt in uplink_packets:
                await ws.send(pkt)
            await ws.send(AudioEndFrame(reason=AudioEndReason.SPEECH_END).model_dump_json())

            # Receive downlink AudioStart(codec=opus) + raw Opus Binary packets + AudioEnd + final
            turn_id: str | None = None
            audio_start: AudioStartFrame | None = None
            audio_end: AudioEndFrame | None = None
            downlink_opus_packets: list[bytes] = []
            l2_intents: list[IntentFrame] = []
            wire_order: list[str] = []

            deadline = time.monotonic() + 8.0
            while time.monotonic() < deadline:
                item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                if isinstance(item, bytes):
                    if not downlink_opus_packets:
                        wire_order.append("first_binary")
                    downlink_opus_packets.append(item)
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
            assert llm.call_count == 1
            assert tts.call_count >= 1
            assert wire_order == ["audio_start", "first_binary", "audio_end", "intent_final"]

            assert audio_start is not None
            assert audio_start.turn_id == turn_id
            assert audio_start.codec == AudioCodec.OPUS
            assert audio_start.sample_rate == AUDIO_SAMPLE_RATE
            assert audio_start.channels == AUDIO_CHANNELS
            assert audio_start.frame_ms == 20

            assert audio_end is not None
            assert audio_end.turn_id == turn_id
            assert audio_end.reason == AudioEndReason.COMPLETED

            # Every downlink binary packet must be raw compressed Opus (< 640B) and decodable
            assert len(downlink_opus_packets) >= 5
            assert all(0 < len(pkt) < PCM_20MS_BYTES for pkt in downlink_opus_packets)
            with get_audio_codec("opus", frame_ms=audio_start.frame_ms, opus_enabled=True) as dec:
                decoded_pcm = dec.decode_packets(downlink_opus_packets)
            dur_ms, rms = compute_pcm16k_stats(decoded_pcm)
            assert dur_ms >= 200.0
            assert rms > 100.0

            assert l2_intents[-1].is_final is True
            assert l2_intents[-1].aborted is False
            assert "".join(f.speech_text for f in l2_intents) == "辛苦啦，先伸个懒腰喝口温水吧！"

            # Verify driving-mode prompt/tools matched the device profile
            sys_prompt = llm.recorded_messages[0][0]["content"]
            if expect_driving:
                assert "驾驶模式策略（Driving Mode）" in sys_prompt
                assert _tool_names_from_openai(llm.recorded_tools[0]) == {
                    "vehicle_nav_eta",
                    "vehicle_safety_alert",
                    "pet_time_now",
                }
            else:
                assert "驾驶模式策略（Driving Mode）" not in sys_prompt
                assert _tool_names_from_openai(llm.recorded_tools[0]) == {
                    "desk_track_face",
                    "pet_time_now",
                }

            await srv.orchestrator.drain_background_tasks()

    # Zero native libopus leaks: EVERY OpusCodec created (uplink + downlink) was closed!
    assert len(created_codecs) == 2
    assert len(closed_codecs) == len(created_codecs)
    assert all(c in closed_codecs for c in created_codecs)


@pytest.mark.skipif(not is_opus_available(), reason="Native libopus is not installed on host")
async def test_e2e_opus_mid_tts_barge_in_closes_downlink_codec_cleanly(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Aborting mid-Opus TTS stream MUST close the turn's OpusCodec with zero leaks."""
    created_codecs: list[OpusCodec] = []
    closed_codecs: list[OpusCodec] = []
    original_get_audio_codec = orchestrator_module.get_audio_codec

    def _tracking_get_audio_codec(*args: Any, **kwargs: Any) -> Any:
        codec = original_get_audio_codec(*args, **kwargs)
        if isinstance(codec, OpusCodec):
            created_codecs.append(codec)
            orig_close = codec.close

            def _tracked_close() -> None:
                if codec not in closed_codecs:
                    closed_codecs.append(codec)
                orig_close()

            codec.close = _tracked_close  # type: ignore[method-assign]
        return codec

    monkeypatch.setattr(orchestrator_module, "get_audio_codec", _tracking_get_audio_codec)

    tts = MockSynthTTSAdapter(chunk_delay_ms=12)
    async with run_live_server(
        tmp_path,
        opus_enabled=True,
        tts_adapter=tts,
        token_delay_ms=8,
        db_name="opus_barge.db",
    ) as srv:
        async with websockets.connect(srv.ws_url) as ws:
            ack = await handshake(
                ws,
                device_id="car_opus_abort",
                profile=DeviceProfile.VEHICLE_ESP32,
                capabilities=DeviceCapabilities(
                    audio_in=AudioCodec.OPUS,
                    audio_out=AudioCodec.OPUS,
                    screen=False,
                ),
            )
            assert ack.negotiated_audio.audio_out == AudioCodec.OPUS

            await ws.send(
                EventFrame(
                    name=EventName.TEXT_INPUT,
                    source="keyboard",
                    payload=EventPayload(text="今天特别开心"),
                ).model_dump_json()
            )
            turn_id: str | None = None
            deadline = time.monotonic() + 5.0
            while time.monotonic() < deadline:
                item = await recv_any(ws, timeout=max(0.1, deadline - time.monotonic()))
                if isinstance(item, AudioStartFrame):
                    assert item.codec == AudioCodec.OPUS
                    turn_id = item.turn_id
                elif isinstance(item, bytes) and turn_id is not None:
                    break
            assert turn_id is not None

            await ws.send(
                AbortFrame(turn_id=turn_id, reason="user_barge_in").model_dump_json()
            )
            abort_ack, prior = await recv_until(ws, lambda f: isinstance(f, AbortAckFrame))
            assert isinstance(abort_ack, AbortAckFrame)
            assert abort_ack.cancelled is True
            assert any(
                isinstance(f, AudioEndFrame)
                and f.turn_id == turn_id
                and f.reason == AudioEndReason.ABORTED
                for f in prior
            )

    assert len(created_codecs) == 1
    assert closed_codecs == created_codecs


async def test_opus_handshake_graceful_downgrade_when_libopus_unavailable(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Even with opus_enabled=True, missing libopus downgrades opus -> pcm_16k cleanly."""
    monkeypatch.setattr(ctypes.util, "find_library", lambda _name: None)
    clear_opus_probe_cache()

    async with run_live_server(tmp_path, opus_enabled=True, db_name="opus_fallback.db") as srv:
        async with websockets.connect(srv.ws_url) as ws:
            ack = await handshake(
                ws,
                device_id="esp_fallback_01",
                profile=DeviceProfile.ESP32_DESK,
                capabilities=DeviceCapabilities(
                    audio_in=AudioCodec.OPUS,
                    audio_out=AudioCodec.NONE,
                    screen=True,
                    servo_dof=2,
                ),
            )
            assert ack.negotiated_audio.audio_in == AudioCodec.PCM_16K
            assert ack.negotiated_audio.audio_out == AudioCodec.NONE

            # Forcing opus audio_start returns recoverable UNSUPPORTED_CODEC
            await ws.send(AudioStartFrame(codec=AudioCodec.OPUS).model_dump_json())
            err = await recv_any(ws)
            assert isinstance(err, ErrorFrame)
            assert err.code == ErrorCode.UNSUPPORTED_CODEC
            assert err.recoverable is True
            assert srv.orchestrator.is_recording_audio("esp_fallback_01") is False
