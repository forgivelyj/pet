"""Unit tests for protocol schemas, frame parsing, and configuration."""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.config import Settings, get_settings
from app.protocol.schemas import (
    IDENTIFIER_PATTERN,
    PROTOCOL_VERSION,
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
    HealthResponse,
    HelloAckFrame,
    HelloFrame,
    IntentFrame,
    NegotiatedAudio,
    PetStateSnapshot,
    PingFrame,
    PongFrame,
    ProtocolParseError,
    SourceLayer,
    StateSyncFrame,
    WSCloseCode,
    generate_session_id,
    generate_turn_id,
    parse_client_frame,
    parse_server_frame,
)

# ---------------------------------------------------------------------------
# Authoritative Enum Alignment (protocol.md §1 & §2)
# ---------------------------------------------------------------------------


def test_authoritative_enums_match_protocol_spec() -> None:
    assert [e.value for e in Emotion] == [
        "idle",
        "happy",
        "listening",
        "thinking",
        "sleepy",
        "dizzy",
        "surprised",
        "shy",
    ]
    assert [a.value for a in Action] == [
        "none",
        "nod",
        "shake_head",
        "bounce",
        "wiggle",
        "sleep_curl",
    ]
    assert [p.value for p in DeviceProfile] == [
        "pc_desktop",
        "esp32_desk",
        "vehicle_esp32",
    ]
    assert [c.value for c in AudioCodec] == ["pcm_16k", "opus", "none"]
    assert [ev.value for ev in EventName] == [
        "text_input",
        "pet_head",
        "shake",
        "vehicle_ignition_off",
        "system_idle",
        "dnd_changed",
    ]
    assert [s.value for s in SourceLayer] == ["L1", "L2", "system"]
    assert [r.value for r in AudioEndReason] == [
        "completed",
        "aborted",
        "speech_end",
        "timeout",
        "error",
    ]
    assert WSCloseCode.HEARTBEAT_TIMEOUT == 4000
    assert WSCloseCode.HANDSHAKE_FAILED == 4001
    assert WSCloseCode.REPLACED_BY_NEW_SESSION == 4002
    assert WSCloseCode.SERVER_SHUTDOWN == 4003


# ---------------------------------------------------------------------------
# Verbatim JSON Examples from req/doc/req.md §3.1
# ---------------------------------------------------------------------------


def test_req_md_hello_example_validates() -> None:
    raw = """
    {
      "type": "hello",
      "device_id": "pc_main_01",
      "profile": "pc_desktop",
      "capabilities": {
        "audio_in": "pcm_16k",
        "audio_out": "pcm_16k",
        "screen": true,
        "servo_dof": 0
      }
    }
    """
    frame = parse_client_frame(raw)
    assert isinstance(frame, HelloFrame)
    assert frame.device_id == "pc_main_01"
    assert frame.profile == DeviceProfile.PC_DESKTOP
    assert frame.capabilities.audio_in == AudioCodec.PCM_16K
    assert frame.capabilities.audio_out == AudioCodec.PCM_16K
    assert frame.capabilities.screen is True
    assert frame.capabilities.servo_dof == 0
    assert frame.capabilities.tools == []
    assert frame.capabilities.driving_mode_capable is False
    assert frame.protocol_version == PROTOCOL_VERSION


def test_req_md_event_example_validates() -> None:
    raw = """
    {
      "type": "event",
      "name": "pet_head",
      "source": "mouse_click",
      "payload": {
        "intensity": 0.7,
        "text": null
      },
      "timestamp": 1765768800
    }
    """
    frame = parse_client_frame(raw)
    assert isinstance(frame, EventFrame)
    assert frame.name == EventName.PET_HEAD
    assert frame.source == "mouse_click"
    assert frame.payload.intensity == 0.7
    assert frame.payload.text is None
    assert frame.timestamp == 1765768800


def test_req_md_intent_example_validates() -> None:
    raw = """
    {
      "type": "intent",
      "turn_id": "t_20261215_001",
      "emotion": "happy",
      "action": "nod",
      "speech_text": "刚忙完这一段吗？要不要喝口水歇两分钟？",
      "is_final": false
    }
    """
    frame = parse_server_frame(raw)
    assert isinstance(frame, IntentFrame)
    assert frame.turn_id == "t_20261215_001"
    assert frame.emotion == Emotion.HAPPY
    assert frame.action == Action.NOD
    assert frame.speech_text == "刚忙完这一段吗？要不要喝口水歇两分钟？"
    assert frame.is_final is False
    assert frame.seq == 0
    assert frame.source_layer == SourceLayer.L2
    assert frame.aborted is False


def test_req_md_abort_example_validates() -> None:
    raw = """
    {
      "type": "abort",
      "turn_id": "t_20261215_001",
      "reason": "user_barge_in"
    }
    """
    frame = parse_client_frame(raw)
    assert isinstance(frame, AbortFrame)
    assert frame.turn_id == "t_20261215_001"
    assert frame.reason == "user_barge_in"


def test_req_md_ping_pong_examples_validate() -> None:
    ping = parse_client_frame('{"type": "ping"}')
    assert isinstance(ping, PingFrame)
    assert ping.ts is None

    pong_client = parse_client_frame('{"type": "pong"}')
    assert isinstance(pong_client, PongFrame)
    assert pong_client.ts is None

    pong_server = parse_server_frame({"type": "pong", "ts": 1765768800123})
    assert isinstance(pong_server, PongFrame)
    assert pong_server.ts == 1765768800123


# ---------------------------------------------------------------------------
# Detailed Frame Coverage (protocol.md §3.1 - §3.9)
# ---------------------------------------------------------------------------


def test_vehicle_hello_auto_enables_driving_mode_capable_unless_explicitly_false() -> None:
    auto_frame = parse_client_frame(
        {
            "type": "hello",
            "device_id": "car_esp32_01",
            "profile": "vehicle_esp32",
            "capabilities": {
                "audio_in": "opus",
                "audio_out": "opus",
                "screen": False,
                "servo_dof": 2,
            },
        }
    )
    assert isinstance(auto_frame, HelloFrame)
    assert auto_frame.capabilities.driving_mode_capable is True

    explicit_false = parse_client_frame(
        {
            "type": "hello",
            "device_id": "car_esp32_02",
            "profile": "vehicle_esp32",
            "capabilities": {
                "audio_in": "opus",
                "audio_out": "opus",
                "driving_mode_capable": False,
            },
        }
    )
    assert isinstance(explicit_false, HelloFrame)
    assert explicit_false.capabilities.driving_mode_capable is False


def test_hello_ack_and_state_sync_examples_and_conversion() -> None:
    ack_raw = {
        "type": "hello_ack",
        "protocol_version": "1.0",
        "device_id": "pc_main_01",
        "session_id": "sess_20261215_a1b2c3",
        "heartbeat_interval_sec": 15,
        "negotiated_audio": {
            "audio_in": "pcm_16k",
            "audio_out": "pcm_16k",
            "sample_rate": 16000,
            "channels": 1,
            "sample_width_bytes": 2,
            "frame_ms": 20,
        },
        "state": {
            "current_emotion": "idle",
            "energy": 100.0,
            "affinity": 50.0,
            "dnd_mode": False,
            "driving_mode": False,
            "active_device_id": "pc_main_01",
            "online_devices": ["pc_main_01"],
            "updated_at": 1765768800,
        },
    }
    ack = parse_server_frame(ack_raw)
    assert isinstance(ack, HelloAckFrame)
    assert ack.negotiated_audio == NegotiatedAudio()
    assert ack.state.current_emotion == Emotion.IDLE

    sync = ack.state.to_state_sync()
    assert isinstance(sync, StateSyncFrame)
    assert sync.model_dump(mode="json")["type"] == "state_sync"
    assert sync.to_snapshot() == ack.state

    sync_parsed = parse_server_frame(
        {
            "type": "state_sync",
            "current_emotion": "happy",
            "energy": 99.0,
            "affinity": 51.5,
            "dnd_mode": False,
            "driving_mode": False,
            "active_device_id": "pc_main_01",
            "online_devices": ["pc_main_01", "esp32_desk_01"],
            "updated_at": 1765768805,
        }
    )
    assert isinstance(sync_parsed, StateSyncFrame)
    assert sync_parsed.online_devices == ["pc_main_01", "esp32_desk_01"]


def test_streaming_intent_sequence_and_abort_ack_and_audio_frames() -> None:
    stream_lines = [
        '{"type":"intent","turn_id":"t_20261215_001","seq":0,"source_layer":"L2","emotion":"thinking","action":"none","speech_text":"","is_final":false}',
        '{"type":"intent","turn_id":"t_20261215_001","seq":1,"source_layer":"L2","emotion":"happy","action":"nod","speech_text":"刚忙完这一段吗？","is_final":false}',
        '{"type":"intent","turn_id":"t_20261215_001","seq":2,"source_layer":"L2","emotion":"happy","action":"none","speech_text":"要不要喝口水歇两分钟？","is_final":false}',
        '{"type":"intent","turn_id":"t_20261215_001","seq":3,"source_layer":"L2","emotion":"happy","action":"none","speech_text":"","is_final":true}',
    ]
    parsed = [parse_server_frame(line) for line in stream_lines]
    assert all(isinstance(item, IntentFrame) for item in parsed)
    combined_text = "".join(item.speech_text for item in parsed if isinstance(item, IntentFrame))
    assert combined_text == "刚忙完这一段吗？要不要喝口水歇两分钟？"
    assert parsed[-1].is_final is True  # type: ignore[union-attr]

    # Wildcard and null abort frames
    wildcard_abort = parse_client_frame({"type": "abort", "turn_id": "*"})
    assert isinstance(wildcard_abort, AbortFrame)
    assert wildcard_abort.turn_id == "*"
    assert wildcard_abort.reason == "user_barge_in"

    null_abort = parse_client_frame({"type": "abort"})
    assert isinstance(null_abort, AbortFrame)
    assert null_abort.turn_id is None

    ack = parse_server_frame(
        {
            "type": "abort_ack",
            "turn_id": "t_20261215_001",
            "cancelled": True,
            "reason": "user_barge_in",
        }
    )
    assert isinstance(ack, AbortAckFrame)
    assert ack.cancelled is True

    # Audio start / end (both directions)
    audio_start = parse_client_frame(
        {
            "type": "audio_start",
            "codec": "opus",
            "sample_rate": 16000,
            "channels": 1,
            "frame_ms": 60,
        }
    )
    assert isinstance(audio_start, AudioStartFrame)
    assert audio_start.codec == AudioCodec.OPUS
    assert audio_start.frame_ms == 60
    assert audio_start.turn_id is None

    audio_end = parse_client_frame(
        {"type": "audio_end", "turn_id": "t_20261215_001", "reason": "speech_end"}
    )
    assert isinstance(audio_end, AudioEndFrame)
    assert audio_end.reason == AudioEndReason.SPEECH_END

    err = parse_server_frame(
        {
            "type": "error",
            "code": ErrorCode.UNSUPPORTED_CODEC,
            "message": "Opus is not enabled",
            "recoverable": True,
        }
    )
    assert isinstance(err, ErrorFrame)
    assert err.code == "UNSUPPORTED_CODEC"

    health = HealthResponse(active_device_id="pc_main_01", online_devices=["pc_main_01"])
    assert health.model_dump() == {
        "status": "ok",
        "protocol_version": "1.0",
        "active_device_id": "pc_main_01",
        "online_devices": ["pc_main_01"],
    }


def test_extra_unknown_fields_are_ignored() -> None:
    frame = parse_client_frame(
        {
            "type": "hello",
            "device_id": "esp32_desk_01",
            "profile": "esp32_desk",
            "capabilities": {
                "audio_in": "opus",
                "audio_out": "opus",
                "screen": True,
                "servo_dof": 2,
                "future_hw_flag": True,
            },
            "firmware_version": "2.1.0",
        }
    )
    assert isinstance(frame, HelloFrame)
    assert not hasattr(frame, "firmware_version")
    assert not hasattr(frame.capabilities, "future_hw_flag")


def test_all_six_event_names_parse_cleanly() -> None:
    valid_events = [
        {"type": "event", "name": "text_input", "source": "keyboard", "payload": {"text": "你好"}},
        {"type": "event", "name": "pet_head", "source": "mouse_click"},
        {
            "type": "event",
            "name": "shake",
            "source": "imu_6axis",
            "payload": {"intensity": 0.9, "reason": "hard_brake"},
        },
        {
            "type": "event",
            "name": "vehicle_ignition_off",
            "source": "can_bus",
            "payload": {"reason": "engine_stop"},
        },
        {
            "type": "event",
            "name": "system_idle",
            "source": "os_monitor",
            "payload": {"enabled": True, "idle_seconds": 900},
        },
        {
            "type": "event",
            "name": "dnd_changed",
            "source": "os_monitor",
            "payload": {"enabled": True, "reason": "fullscreen_app"},
        },
    ]
    for raw in valid_events:
        parsed = parse_client_frame(raw)
        assert isinstance(parsed, EventFrame)
        assert isinstance(parsed.timestamp, int)


# ---------------------------------------------------------------------------
# Validation Error Cases
# ---------------------------------------------------------------------------


def test_parse_client_frame_invalid_json_error() -> None:
    with pytest.raises(ProtocolParseError) as exc_info:
        parse_client_frame("{not valid json")
    assert exc_info.value.code == ErrorCode.INVALID_JSON
    err_frame = exc_info.value.to_error_frame()
    assert err_frame.code == "INVALID_JSON"
    assert err_frame.recoverable is True


@pytest.mark.parametrize(
    "bad_payload",
    [
        "[]",
        '"hello"',
        "{}",
        {"type": "unknown_frame"},
        {"type": "hello", "device_id": "bad id!", "profile": "pc_desktop", "capabilities": {}},
        {"type": "hello", "device_id": "pc_1", "profile": "tablet", "capabilities": {}},
        {
            "type": "hello",
            "device_id": "pc_1",
            "profile": "pc_desktop",
            "capabilities": {"servo_dof": 99},
        },
        {"type": "event", "name": "unknown_event", "source": "debug_panel"},
        {"type": "event", "name": "text_input", "source": "keyboard", "payload": {}},
        {"type": "event", "name": "text_input", "source": "keyboard", "payload": {"text": "   "}},
        {"type": "event", "name": "dnd_changed", "source": "os_monitor", "payload": {}},
        {
            "type": "event",
            "name": "pet_head",
            "source": "mouse_click",
            "payload": {"intensity": 1.5},
        },
        {"type": "abort", "turn_id": "bad turn id with spaces"},
        {"type": "audio_start", "codec": "none"},
        {"type": "audio_start", "codec": "pcm_16k", "sample_rate": 44100},
        {"type": "audio_start", "codec": "pcm_16k", "frame_ms": 40},
        {"type": "audio_end", "reason": "unknown_reason"},
    ],
)
def test_parse_client_frame_rejects_invalid_frames(bad_payload: dict | str) -> None:
    with pytest.raises(ProtocolParseError) as exc_info:
        parse_client_frame(bad_payload)
    assert exc_info.value.code == ErrorCode.INVALID_FRAME


def test_intent_speech_text_cannot_be_none_and_enum_bounds_enforced() -> None:
    with pytest.raises(ValidationError):
        IntentFrame(
            turn_id="t_1",
            emotion=Emotion.HAPPY,
            action=Action.NOD,
            speech_text=None,  # type: ignore[arg-type]
            is_final=True,
        )

    with pytest.raises(ValidationError):
        PetStateSnapshot(energy=105.0)

    with pytest.raises(ValidationError):
        PetStateSnapshot(affinity=-1.0)

    with pytest.raises(ValidationError):
        DeviceCapabilities(audio_in="mp3")  # type: ignore[arg-type]


def test_id_generators_match_spec_format() -> None:
    turn_id = generate_turn_id()
    session_id = generate_session_id()
    assert re.match(r"^t_\d{8}_\d{6}_[0-9a-f]{4}$", turn_id)
    assert re.match(IDENTIFIER_PATTERN, turn_id)
    assert re.match(r"^sess_\d{8}_[0-9a-f]{6}$", session_id)
    assert re.match(IDENTIFIER_PATTERN, session_id)


def test_intent_serialization_keeps_empty_speech_text_as_string() -> None:
    frame = IntentFrame(
        turn_id="t_20261215_001",
        emotion=Emotion.THINKING,
        action=Action.NONE,
        is_final=False,
    )
    payload = json.loads(frame.model_dump_json())
    assert payload["speech_text"] == ""
    assert isinstance(payload["speech_text"], str)


# ---------------------------------------------------------------------------
# Settings & .env.example Alignment
# ---------------------------------------------------------------------------


def test_settings_loads_env_example_cleanly() -> None:
    env_example = Path(__file__).resolve().parent.parent / ".env.example"
    assert env_example.exists()

    loaded = Settings(_env_file=env_example)  # type: ignore[call-arg]
    assert loaded.pet_core_host == "0.0.0.0"
    assert loaded.pet_core_port == 8765
    assert loaded.pet_db_path == "./data/pet_core.db"
    assert loaded.llm_provider == "auto"
    assert loaded.llm_base_url == "https://api.openai.com/v1"
    assert loaded.llm_api_key == ""
    assert loaded.llm_model == "gpt-4o-mini"
    assert loaded.llm_timeout_sec == 10.0
    assert loaded.mock_llm_token_delay_ms == 20
    assert loaded.asr_provider == "mock"
    assert loaded.tts_provider == "mock"
    assert loaded.mock_asr_default_text == "你好，今天天气真不错"
    assert loaded.memory_window_messages == 20
    assert loaded.memory_window_max_chars == 4000
    assert loaded.memory_extractor_mode == "auto"
    assert loaded.memory_top_k == 5
    assert loaded.effective_llm_provider == "mock"

    openai_settings = Settings(
        _env_file=None,  # type: ignore[call-arg]
        llm_provider="auto",
        llm_api_key="sk-test-123",
    )
    assert openai_settings.effective_llm_provider == "openai"

    forced_mock = Settings(
        _env_file=None,  # type: ignore[call-arg]
        llm_provider="mock",
        llm_api_key="sk-test-123",
    )
    assert forced_mock.effective_llm_provider == "mock"

    get_settings.cache_clear()
    s1 = get_settings()
    s2 = get_settings()
    assert s1 is s2
    get_settings.cache_clear()
