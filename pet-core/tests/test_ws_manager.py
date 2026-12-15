"""Unit tests for pet-core WebSocket ConnectionManager and DeviceSession."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest
from fastapi import WebSocketDisconnect

from app.config import Settings
from app.gateway import ConnectionManager, DeviceSession, HandshakeError, negotiate_audio
from app.protocol.schemas import (
    Action,
    AudioCodec,
    DeviceCapabilities,
    DeviceProfile,
    Emotion,
    ErrorCode,
    ErrorFrame,
    HelloAckFrame,
    HelloFrame,
    IntentFrame,
    PetStateSnapshot,
    PingFrame,
    PongFrame,
    SourceLayer,
    StateSyncFrame,
    WSCloseCode,
    parse_server_frame,
)


class FakeWebSocket:
    """Lightweight async fake WebSocket for deterministic gateway unit tests."""

    def __init__(
        self,
        incoming: list[dict[str, Any] | str | Exception] | None = None,
        *,
        write_delay_sec: float = 0.0,
        fail_on_send: Exception | None = None,
        text_only_receive: bool = False,
    ) -> None:
        self._incoming: asyncio.Queue[dict[str, Any] | str | Exception] = asyncio.Queue()
        for item in incoming or []:
            self._incoming.put_nowait(item)

        self.write_delay_sec = write_delay_sec
        self.fail_on_send = fail_on_send
        self.sent_texts: list[str] = []
        self.sent_bytes: list[bytes] = []
        self.sent_frames: list[tuple[str, Any]] = []
        self.closed: bool = False
        self.close_code: int | None = None
        self.close_reason: str | None = None
        self.close_calls: list[tuple[int, str | None]] = []

        # Concurrency instrumentation for verifying send_lock serialization.
        self.in_flight_writes: int = 0
        self.max_concurrent_writes: int = 0
        self.write_trace: list[tuple[str, str]] = []

        if text_only_receive:
            # Hide receive() to verify fallback path to receive_text().
            self.receive = None  # type: ignore[assignment]

    def push_incoming(self, item: dict[str, Any] | str | Exception) -> None:
        self._incoming.put_nowait(item)

    async def receive(self) -> dict[str, Any]:
        item = await self._incoming.get()
        if isinstance(item, Exception):
            raise item
        if isinstance(item, str):
            return {"type": "websocket.receive", "text": item}
        return item

    async def receive_text(self) -> str:
        item = await self._incoming.get()
        if isinstance(item, Exception):
            raise item
        if isinstance(item, dict):
            return str(item.get("text", ""))
        return item

    async def send_text(self, data: str) -> None:
        if self.fail_on_send is not None:
            raise self.fail_on_send
        if self.closed:
            raise RuntimeError("WebSocket is already closed")

        self.in_flight_writes += 1
        self.max_concurrent_writes = max(self.max_concurrent_writes, self.in_flight_writes)
        self.write_trace.append(("start", "text"))
        try:
            if self.write_delay_sec > 0:
                await asyncio.sleep(self.write_delay_sec)
            self.sent_texts.append(data)
            self.sent_frames.append(("text", data))
        finally:
            self.write_trace.append(("end", "text"))
            self.in_flight_writes -= 1

    async def send_bytes(self, data: bytes) -> None:
        if self.fail_on_send is not None:
            raise self.fail_on_send
        if self.closed:
            raise RuntimeError("WebSocket is already closed")

        self.in_flight_writes += 1
        self.max_concurrent_writes = max(self.max_concurrent_writes, self.in_flight_writes)
        self.write_trace.append(("start", "bytes"))
        try:
            if self.write_delay_sec > 0:
                await asyncio.sleep(self.write_delay_sec)
            self.sent_bytes.append(data)
            self.sent_frames.append(("bytes", data))
        finally:
            self.write_trace.append(("end", "bytes"))
            self.in_flight_writes -= 1

    async def close(self, code: int = 1000, reason: str | None = None) -> None:
        self.closed = True
        self.close_code = code
        self.close_reason = reason
        self.close_calls.append((code, reason))

    def parsed_server_frames(self) -> list[Any]:
        return [parse_server_frame(raw) for raw in self.sent_texts]


def _make_hello(
    device_id: str = "pc_main_01",
    profile: DeviceProfile = DeviceProfile.PC_DESKTOP,
    *,
    audio_in: AudioCodec = AudioCodec.PCM_16K,
    audio_out: AudioCodec = AudioCodec.PCM_16K,
    screen: bool = True,
    servo_dof: int = 0,
    driving_mode_capable: bool | None = None,
) -> HelloFrame:
    caps_data: dict[str, Any] = {
        "audio_in": audio_in,
        "audio_out": audio_out,
        "screen": screen,
        "servo_dof": servo_dof,
    }
    if driving_mode_capable is not None:
        caps_data["driving_mode_capable"] = driving_mode_capable
    return HelloFrame.model_validate(
        {
            "type": "hello",
            "device_id": device_id,
            "profile": profile.value,
            "capabilities": caps_data,
        }
    )


def _make_state(
    emotion: Emotion = Emotion.IDLE,
    energy: float = 100.0,
    affinity: float = 50.0,
    dnd_mode: bool = False,
    driving_mode: bool = False,
) -> PetStateSnapshot:
    return PetStateSnapshot(
        current_emotion=emotion,
        energy=energy,
        affinity=affinity,
        dnd_mode=dnd_mode,
        driving_mode=driving_mode,
        updated_at=1765768800,
    )


# ---------------------------------------------------------------------------
# Handshake Tests (await_hello)
# ---------------------------------------------------------------------------


async def test_await_hello_success_via_asgi_receive_and_text_only() -> None:
    manager = ConnectionManager()
    hello_payload = json.dumps(
        {
            "type": "hello",
            "device_id": "pc_main_01",
            "profile": "pc_desktop",
            "capabilities": {"audio_in": "pcm_16k", "audio_out": "pcm_16k", "screen": True},
        }
    )

    ws1 = FakeWebSocket([{"type": "websocket.receive", "text": hello_payload}])
    frame1 = await manager.await_hello(ws1, timeout_sec=1.0)
    assert isinstance(frame1, HelloFrame)
    assert frame1.device_id == "pc_main_01"
    assert frame1.profile == DeviceProfile.PC_DESKTOP
    assert not ws1.closed

    ws2 = FakeWebSocket([hello_payload], text_only_receive=True)
    frame2 = await manager.await_hello(ws2, timeout_sec=1.0)
    assert frame2.device_id == "pc_main_01"
    assert not ws2.closed


async def test_await_hello_timeout_closes_with_4001() -> None:
    manager = ConnectionManager()
    ws = FakeWebSocket()  # Never sends any frame.

    with pytest.raises(HandshakeError) as exc_info:
        await manager.await_hello(ws, timeout_sec=0.03)

    assert exc_info.value.code == ErrorCode.HANDSHAKE_TIMEOUT
    assert exc_info.value.close_code == WSCloseCode.HANDSHAKE_FAILED
    assert ws.closed
    assert ws.close_code == WSCloseCode.HANDSHAKE_FAILED == 4001

    frames = ws.parsed_server_frames()
    assert len(frames) == 1
    assert isinstance(frames[0], ErrorFrame)
    assert frames[0].code == ErrorCode.HANDSHAKE_TIMEOUT
    assert frames[0].recoverable is False


async def test_await_hello_rejects_non_hello_frame_with_4001() -> None:
    manager = ConnectionManager()
    event_json = json.dumps(
        {
            "type": "event",
            "name": "pet_head",
            "source": "mouse_click",
            "payload": {"intensity": 0.7},
        }
    )
    ws = FakeWebSocket([event_json])

    with pytest.raises(HandshakeError) as exc_info:
        await manager.await_hello(ws, timeout_sec=1.0)

    assert exc_info.value.code == ErrorCode.HANDSHAKE_REQUIRED
    assert exc_info.value.close_code == WSCloseCode.HANDSHAKE_FAILED
    assert ws.closed
    assert ws.close_code == 4001

    frames = ws.parsed_server_frames()
    assert len(frames) == 1
    assert isinstance(frames[0], ErrorFrame)
    assert frames[0].code == ErrorCode.HANDSHAKE_REQUIRED
    assert frames[0].recoverable is False


async def test_await_hello_rejects_binary_invalid_json_and_bad_hello_schema() -> None:
    manager = ConnectionManager()

    # 1. Binary frame before hello
    ws_bin = FakeWebSocket([{"type": "websocket.receive", "bytes": b"\x00\x01\x02\x03"}])
    with pytest.raises(HandshakeError) as exc_bin:
        await manager.await_hello(ws_bin, timeout_sec=1.0)
    assert exc_bin.value.code == ErrorCode.HANDSHAKE_REQUIRED
    assert ws_bin.close_code == WSCloseCode.HANDSHAKE_FAILED

    # 2. Malformed JSON
    ws_json = FakeWebSocket(["{not valid json"])
    with pytest.raises(HandshakeError) as exc_json:
        await manager.await_hello(ws_json, timeout_sec=1.0)
    assert exc_json.value.code == ErrorCode.INVALID_JSON
    assert ws_json.close_code == WSCloseCode.HANDSHAKE_FAILED
    assert ws_json.parsed_server_frames()[0].code == ErrorCode.INVALID_JSON

    # 3. Missing required fields on hello frame
    ws_bad_hello = FakeWebSocket([json.dumps({"type": "hello", "device_id": "pc_1"})])
    with pytest.raises(HandshakeError) as exc_bad:
        await manager.await_hello(ws_bad_hello, timeout_sec=1.0)
    assert exc_bad.value.code == ErrorCode.INVALID_FRAME
    assert ws_bad_hello.close_code == WSCloseCode.HANDSHAKE_FAILED
    assert ws_bad_hello.parsed_server_frames()[0].code == ErrorCode.INVALID_FRAME


async def test_await_hello_handles_premature_disconnect() -> None:
    manager = ConnectionManager()

    ws_exc = FakeWebSocket([WebSocketDisconnect(code=1001)])
    with pytest.raises(HandshakeError) as exc_info:
        await manager.await_hello(ws_exc, timeout_sec=1.0)
    assert exc_info.value.disconnected is True

    ws_asgi = FakeWebSocket([{"type": "websocket.disconnect", "code": 1000}])
    with pytest.raises(HandshakeError) as exc_asgi:
        await manager.await_hello(ws_asgi, timeout_sec=1.0)
    assert exc_asgi.value.disconnected is True


# ---------------------------------------------------------------------------
# Codec Negotiation & Registration Tests
# ---------------------------------------------------------------------------


async def test_register_negotiates_opus_fallback_and_respects_none(
    caplog: pytest.LogCaptureFixture,
) -> None:
    manager = ConnectionManager()
    ws = FakeWebSocket()
    hello = _make_hello(
        "esp32_desk_01",
        profile=DeviceProfile.ESP32_DESK,
        audio_in=AudioCodec.OPUS,
        audio_out=AudioCodec.NONE,
        servo_dof=2,
    )

    with caplog.at_level("WARNING"):
        session, ack = await manager.register(ws, hello, _make_state(), opus_supported=False)

    assert isinstance(session, DeviceSession)
    assert isinstance(ack, HelloAckFrame)
    assert session.negotiated_audio.audio_in == AudioCodec.PCM_16K
    assert session.negotiated_audio.audio_out == AudioCodec.NONE
    assert ack.negotiated_audio.audio_in == AudioCodec.PCM_16K
    assert ack.negotiated_audio.audio_out == AudioCodec.NONE
    assert ack.device_id == "esp32_desk_01"
    assert ack.session_id == session.session_id
    assert ack.heartbeat_interval_sec == 15
    assert ack.state.active_device_id == "esp32_desk_01"
    assert ack.state.online_devices == ["esp32_desk_01"]
    assert "requested=opus -> negotiated=pcm_16k" in caplog.text

    # Verify wire frame parses cleanly as HelloAckFrame.
    wire_frames = ws.parsed_server_frames()
    assert len(wire_frames) == 1
    assert isinstance(wire_frames[0], HelloAckFrame)
    assert wire_frames[0].session_id == session.session_id
    assert wire_frames[0].negotiated_audio.audio_in == AudioCodec.PCM_16K
    assert wire_frames[0].negotiated_audio.audio_out == AudioCodec.NONE


async def test_negotiate_audio_allows_opus_when_supported() -> None:
    caps = DeviceCapabilities(audio_in=AudioCodec.OPUS, audio_out=AudioCodec.OPUS)
    negotiated = negotiate_audio(caps, opus_supported=True, device_id="esp_01")
    assert negotiated.audio_in == AudioCodec.OPUS
    assert negotiated.audio_out == AudioCodec.OPUS
    assert negotiated.sample_rate == 16000
    assert negotiated.channels == 1
    assert negotiated.sample_width_bytes == 2
    assert negotiated.frame_ms == 20


# ---------------------------------------------------------------------------
# Duplicate device_id Takeover (4002) & Safe Unregister
# ---------------------------------------------------------------------------


async def test_duplicate_device_id_replaces_old_session_with_4002_and_guards_unregister() -> None:
    now = [100.0]
    manager = ConnectionManager(clock=lambda: now[0])
    ws_old = FakeWebSocket()
    ws_new = FakeWebSocket()

    old_session, _ = await manager.register(ws_old, _make_hello("pc_main_01"), _make_state())
    assert manager.online_count == 1
    assert manager.active_device_id == "pc_main_01"

    now[0] = 110.0
    new_session, new_ack = await manager.register(ws_new, _make_hello("pc_main_01"), _make_state())

    # Old socket was cleanly closed with 4002 BEFORE registering the new session.
    assert ws_old.closed is True
    assert ws_old.close_code == WSCloseCode.REPLACED_BY_NEW_SESSION == 4002
    assert old_session.closed is True

    # New session owns the slot with a fresh session_id.
    assert new_session.session_id != old_session.session_id
    assert new_ack.session_id == new_session.session_id
    assert manager.online_count == 1
    assert manager.get_session("pc_main_01") is new_session
    assert manager.active_device_id == "pc_main_01"

    # Late cleanup from the replaced connection MUST NOT clobber the new session.
    removed = await manager.unregister("pc_main_01", session_id=old_session.session_id)
    assert removed is None
    assert manager.get_session("pc_main_01") is new_session
    assert manager.online_count == 1

    # Unregistering with the new session_id removes it cleanly.
    removed_new = await manager.unregister("pc_main_01", session_id=new_session.session_id)
    assert removed_new is new_session
    assert manager.online_count == 0
    assert manager.active_device_id is None


# ---------------------------------------------------------------------------
# Concurrent send_json + send_bytes Serialization via send_lock
# ---------------------------------------------------------------------------


async def test_concurrent_send_json_and_send_bytes_serialized_by_send_lock() -> None:
    manager = ConnectionManager()
    ws = FakeWebSocket(write_delay_sec=0.005)
    await manager.register(ws, _make_hello("pc_main_01"), _make_state())
    ws.write_trace.clear()
    ws.max_concurrent_writes = 0

    intent = IntentFrame(
        turn_id="t_20261215_001",
        emotion=Emotion.HAPPY,
        action=Action.NOD,
        speech_text="你好呀",
        is_final=False,
        seq=1,
        source_layer=SourceLayer.L2,
    )
    pcm_chunk = b"\x01\x02" * 320  # 640B (20ms PCM)

    tasks = [
        manager.send_json("pc_main_01", intent),
        manager.send_bytes("pc_main_01", pcm_chunk),
        manager.send_json("pc_main_01", {"type": "pong", "ts": 12345}),
        manager.send_bytes("pc_main_01", pcm_chunk),
        manager.send_json("pc_main_01", PingFrame(ts=999)),
        manager.send_bytes("pc_main_01", pcm_chunk),
    ]
    results = await asyncio.gather(*tasks)

    assert all(results)
    # Lock guaranteed strictly 1 write in flight at any instant.
    assert ws.max_concurrent_writes == 1
    assert len(ws.write_trace) == 12
    for idx in range(0, len(ws.write_trace), 2):
        start_phase, start_kind = ws.write_trace[idx]
        end_phase, end_kind = ws.write_trace[idx + 1]
        assert start_phase == "start"
        assert end_phase == "end"
        assert start_kind == end_kind

    assert len(ws.sent_bytes) == 3
    # 1 hello_ack + 3 text frames sent concurrently = 4 total text frames
    assert len(ws.sent_texts) == 4


async def test_send_json_and_send_bytes_handle_closed_and_missing_sockets() -> None:
    manager = ConnectionManager()
    ws = FakeWebSocket()
    await manager.register(ws, _make_hello("pc_main_01"), _make_state())

    # Unknown device returns False cleanly.
    assert await manager.send_json("missing_dev", PongFrame()) is False
    assert await manager.send_bytes("missing_dev", b"\x00\x00") is False

    # Helpers work on open socket.
    assert await manager.send_pong("pc_main_01", ts=42) is True
    assert await manager.send_error("pc_main_01", ErrorCode.INVALID_FRAME, "bad") is True
    frames = ws.parsed_server_frames()
    assert isinstance(frames[-2], PongFrame)
    assert frames[-2].ts == 42
    assert isinstance(frames[-1], ErrorFrame)
    assert frames[-1].code == ErrorCode.INVALID_FRAME

    # Once underlying socket fails, send_json / send_bytes return False without raising.
    ws.fail_on_send = RuntimeError("socket closed")
    assert await manager.send_json("pc_main_01", PongFrame()) is False
    assert await manager.send_bytes("pc_main_01", b"\x00\x01") is False


# ---------------------------------------------------------------------------
# Heartbeat Timeout Sweep (4000) & Background Monitor
# ---------------------------------------------------------------------------


async def test_heartbeat_sweep_pings_idle_and_closes_stale_with_4000() -> None:
    now = [1000.0]
    manager = ConnectionManager(
        heartbeat_interval_sec=15,
        heartbeat_timeout_sec=45.0,
        clock=lambda: now[0],
    )
    ws_active = FakeWebSocket()
    ws_stale = FakeWebSocket()

    await manager.register(ws_stale, _make_hello("pc_stale"), _make_state())
    await manager.register(ws_active, _make_hello("pc_alive"), _make_state())
    assert manager.active_device_id == "pc_stale"

    # At +20s: both idle >= 15s and <= 45s -> both receive a server ping, neither closed.
    timed_out = await manager.sweep_stale_sessions(now=1020.0)
    assert timed_out == []
    assert not ws_stale.closed
    assert not ws_active.closed
    assert isinstance(ws_stale.parsed_server_frames()[-1], PingFrame)
    assert isinstance(ws_active.parsed_server_frames()[-1], PingFrame)

    # At +25s: throttled (only 5s since last ping) -> no duplicate ping spam.
    prev_ping_count = len(ws_stale.sent_texts)
    assert await manager.sweep_stale_sessions(now=1025.0) == []
    assert len(ws_stale.sent_texts) == prev_ping_count

    # pc_alive refreshes heartbeat at +30s; pc_stale stays silent.
    assert manager.touch_heartbeat("pc_alive", now=1030.0) is True

    # At +45.0s exact boundary: still NOT strictly > 45.0s.
    assert await manager.sweep_stale_sessions(now=1045.0) == []
    assert not ws_stale.closed

    # At +45.1s: pc_stale exceeds 45s -> closed with 4000, unregistered, active re-elected!
    timed_out = await manager.sweep_stale_sessions(now=1045.1)
    assert timed_out == ["pc_stale"]
    assert ws_stale.closed is True
    assert ws_stale.close_code == WSCloseCode.HEARTBEAT_TIMEOUT == 4000
    assert manager.get_session("pc_stale") is None
    assert manager.online_count == 1
    assert manager.active_device_id == "pc_alive"
    assert not ws_active.closed


async def test_heartbeat_monitor_background_task_and_close_all() -> None:
    now = [0.0]
    manager = ConnectionManager(
        heartbeat_interval_sec=15,
        heartbeat_timeout_sec=45.0,
        heartbeat_check_interval_sec=0.02,
        clock=lambda: now[0],
    )
    ws_stale = FakeWebSocket()
    ws_keep = FakeWebSocket()
    await manager.register(ws_stale, _make_hello("dev_stale"), _make_state())
    await manager.register(ws_keep, _make_hello("dev_keep"), _make_state())

    task = manager.start_heartbeat_monitor()
    # Calling start_heartbeat_monitor again is idempotent and returns same task.
    assert manager.start_heartbeat_monitor() is task

    # Advance clock past 45s for dev_stale only.
    manager.touch_heartbeat("dev_keep", now=40.0)
    now[0] = 50.0
    await asyncio.sleep(0.06)

    assert ws_stale.closed is True
    assert ws_stale.close_code == WSCloseCode.HEARTBEAT_TIMEOUT
    assert manager.get_session("dev_stale") is None
    assert manager.get_session("dev_keep") is not None

    # Graceful shutdown stops monitor and closes remaining sockets with 4003.
    await manager.close_all()
    assert task.done()
    assert ws_keep.closed is True
    assert ws_keep.close_code == WSCloseCode.SERVER_SHUTDOWN == 4003
    assert manager.online_count == 0
    assert manager.active_device_id is None


# ---------------------------------------------------------------------------
# broadcast_state Tests (StateMachine.on_state_change Compatibility)
# ---------------------------------------------------------------------------


async def test_broadcast_state_sends_concurrently_and_isolates_dead_sockets() -> None:
    manager = ConnectionManager()
    ws1 = FakeWebSocket()
    ws2 = FakeWebSocket()
    ws_dead = FakeWebSocket()

    await manager.register(ws1, _make_hello("pc_01"), _make_state())
    await manager.register(ws2, _make_hello("esp_01", DeviceProfile.ESP32_DESK), _make_state())
    await manager.register(ws_dead, _make_hello("pc_dead"), _make_state())

    # Simulate ws_dead dropping before unregister.
    ws_dead.fail_on_send = ConnectionResetError("peer reset")

    # Pass a snapshot with empty device fields (as produced by decoupled StateMachine).
    snapshot = PetStateSnapshot(
        current_emotion=Emotion.HAPPY,
        energy=98.5,
        affinity=52.0,
        dnd_mode=True,
        driving_mode=False,
        updated_at=1765768900,
    )
    await manager.broadcast_state(snapshot)

    for ws in (ws1, ws2):
        frames = ws.parsed_server_frames()
        assert isinstance(frames[-1], StateSyncFrame)
        sync: StateSyncFrame = frames[-1]
        assert sync.current_emotion == Emotion.HAPPY
        assert sync.energy == 98.5
        assert sync.affinity == 52.0
        assert sync.dnd_mode is True
        assert sync.active_device_id == "pc_01"
        assert sync.online_devices == ["pc_01", "esp_01", "pc_dead"]
        assert sync.updated_at == 1765768900


# ---------------------------------------------------------------------------
# Active Device Re-Election, P2/P3 Vehicle Priority Hooks & Query Helpers
# ---------------------------------------------------------------------------


async def test_active_device_reelection_on_disconnect() -> None:
    now = [10.0]
    manager = ConnectionManager(clock=lambda: now[0])

    ws_a = FakeWebSocket()
    ws_b = FakeWebSocket()
    ws_c = FakeWebSocket()

    await manager.register(ws_a, _make_hello("dev_a"), _make_state())
    now[0] = 20.0
    await manager.register(ws_b, _make_hello("dev_b", DeviceProfile.ESP32_DESK), _make_state())
    now[0] = 30.0
    await manager.register(ws_c, _make_hello("dev_c"), _make_state())

    # First connected device remains active until another triggers an event.
    assert manager.active_device_id == "dev_a"
    assert manager.get_active_session() is manager.get_session("dev_a")

    # dev_b becomes most recently active via touch_event (without stealing if promote=False)
    # or via explicit set_active_device.
    now[0] = 40.0
    assert manager.touch_event("dev_b", promote_active=False) is True
    assert manager.active_device_id == "dev_a"

    # Disconnect dev_a -> dev_b (last_event_at=40) beats dev_c (connected_at=30).
    await manager.unregister("dev_a")
    assert manager.active_device_id == "dev_b"

    # Explicit promotion to dev_c.
    now[0] = 50.0
    assert manager.set_active_device("dev_c") is True
    assert manager.set_active_device("nonexistent") is False
    assert manager.active_device_id == "dev_c"

    # Disconnect dev_c -> falls back to dev_b.
    await manager.unregister("dev_c")
    assert manager.active_device_id == "dev_b"

    # Disconnect final device -> active_device_id becomes None.
    await manager.unregister("dev_b")
    assert manager.active_device_id is None
    assert manager.get_active_session() is None


async def test_vehicle_esp32_priority_hook_and_health_summary() -> None:
    now = [100.0]
    settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        ws_heartbeat_interval_sec=15,
        ws_heartbeat_timeout_sec=45.0,
        opus_enabled=False,
    )
    manager = ConnectionManager(settings=settings, clock=lambda: now[0])

    ws_pc = FakeWebSocket()
    ws_car = FakeWebSocket()

    await manager.register(ws_pc, _make_hello("pc_main_01"), _make_state())
    assert manager.active_device_id == "pc_main_01"
    assert manager.has_active_vehicle_device is False

    # vehicle_esp32 defaults driving_mode_capable=True and preempts pc_desktop.
    now[0] = 110.0
    car_hello = _make_hello(
        "car_01",
        profile=DeviceProfile.VEHICLE_ESP32,
        audio_in=AudioCodec.OPUS,
        audio_out=AudioCodec.OPUS,
        screen=False,
    )
    assert car_hello.capabilities.driving_mode_capable is True
    await manager.register(ws_car, car_hello, _make_state())

    assert manager.active_device_id == "car_01"
    assert manager.has_active_vehicle_device is True

    # Verify /health summary & HealthResponse helper.
    summary = manager.get_online_devices_summary()
    assert summary["active_device_id"] == "car_01"
    assert summary["online_count"] == 2
    assert summary["online_devices"] == ["pc_main_01", "car_01"]
    assert len(summary["devices"]) == 2

    health = manager.build_health_response()
    assert health.status == "ok"
    assert health.active_device_id == "car_01"
    assert health.online_devices == ["pc_main_01", "car_01"]

    # Vehicle ignition off demotes driving priority and hands active back to pc_main_01.
    new_active = manager.set_device_driving_active("car_01", False)
    assert new_active == "pc_main_01"
    assert manager.active_device_id == "pc_main_01"
    assert manager.has_active_vehicle_device is False

    # Re-engaging driving mode promotes car_01 again; disconnecting car_01 returns to pc_main_01.
    assert manager.set_device_driving_active("car_01", True) == "car_01"
    await manager.unregister("car_01")
    assert manager.active_device_id == "pc_main_01"
    assert manager.connected_device_ids == ["pc_main_01"]
