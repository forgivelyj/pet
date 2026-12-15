"""Authoritative WebSocket protocol schemas for pet-core (v1.0).

Single Source of Truth aligned 1:1 with docs/design/protocol.md and req/doc/req.md.
"""

from __future__ import annotations

import json
import re
import secrets
import time
from datetime import UTC, datetime
from enum import IntEnum, StrEnum
from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    TypeAdapter,
    ValidationError,
    field_validator,
    model_validator,
)

# ---------------------------------------------------------------------------
# Protocol Constants
# ---------------------------------------------------------------------------

PROTOCOL_VERSION: str = "1.0"
IDENTIFIER_PATTERN: str = r"^[A-Za-z0-9_-]{1,64}$"
_IDENTIFIER_RE = re.compile(IDENTIFIER_PATTERN)

AUDIO_SAMPLE_RATE: int = 16000
AUDIO_CHANNELS: int = 1
AUDIO_SAMPLE_WIDTH_BYTES: int = 2
PCM_20MS_BYTES: int = 640
PCM_60MS_BYTES: int = 1920
MAX_BINARY_FRAME_BYTES: int = 16384


# ---------------------------------------------------------------------------
# Authoritative Enums (protocol.md §1, §2, §3.8, §3.9)
# ---------------------------------------------------------------------------


class WSCloseCode(IntEnum):
    """Server-side custom WebSocket close codes."""

    HEARTBEAT_TIMEOUT = 4000
    HANDSHAKE_FAILED = 4001
    REPLACED_BY_NEW_SESSION = 4002
    SERVER_SHUTDOWN = 4003


class Emotion(StrEnum):
    """Standard 8 abstract pet emotions."""

    IDLE = "idle"
    HAPPY = "happy"
    LISTENING = "listening"
    THINKING = "thinking"
    SLEEPY = "sleepy"
    DIZZY = "dizzy"
    SURPRISED = "surprised"
    SHY = "shy"


class Action(StrEnum):
    """Standard 6 abstract one-shot pet actions."""

    NONE = "none"
    NOD = "nod"
    SHAKE_HEAD = "shake_head"
    BOUNCE = "bounce"
    WIGGLE = "wiggle"
    SLEEP_CURL = "sleep_curl"


class DeviceProfile(StrEnum):
    """Supported physical/virtual body form factors."""

    PC_DESKTOP = "pc_desktop"
    ESP32_DESK = "esp32_desk"
    VEHICLE_ESP32 = "vehicle_esp32"


class AudioCodec(StrEnum):
    """Audio codec capability identifiers."""

    PCM_16K = "pcm_16k"
    OPUS = "opus"
    NONE = "none"


class EventName(StrEnum):
    """Standard 6 abstract perception events."""

    TEXT_INPUT = "text_input"
    PET_HEAD = "pet_head"
    SHAKE = "shake"
    VEHICLE_IGNITION_OFF = "vehicle_ignition_off"
    SYSTEM_IDLE = "system_idle"
    DND_CHANGED = "dnd_changed"


class SourceLayer(StrEnum):
    """Core processing layer originating an intent."""

    L1 = "L1"
    L2 = "L2"
    SYSTEM = "system"


class AudioEndReason(StrEnum):
    """Audio stream termination reasons."""

    COMPLETED = "completed"
    ABORTED = "aborted"
    SPEECH_END = "speech_end"
    TIMEOUT = "timeout"
    ERROR = "error"


class ErrorCode(StrEnum):
    """Standard uppercase snake-case protocol error codes."""

    HANDSHAKE_REQUIRED = "HANDSHAKE_REQUIRED"
    HANDSHAKE_TIMEOUT = "HANDSHAKE_TIMEOUT"
    INVALID_JSON = "INVALID_JSON"
    INVALID_FRAME = "INVALID_FRAME"
    UNSUPPORTED_CODEC = "UNSUPPORTED_CODEC"
    RATE_LIMITED = "RATE_LIMITED"
    LLM_ERROR = "LLM_ERROR"
    ASR_ERROR = "ASR_ERROR"
    TTS_ERROR = "TTS_ERROR"
    INTERNAL_ERROR = "INTERNAL_ERROR"


# ---------------------------------------------------------------------------
# ID Generators
# ---------------------------------------------------------------------------


def generate_turn_id(now: datetime | None = None) -> str:
    """Generate a canonical turn_id: t_<YYYYMMDD>_<HHMMSS>_<4hex>."""
    dt = (now or datetime.now(UTC)).astimezone(UTC)
    return f"t_{dt:%Y%m%d}_{dt:%H%M%S}_{secrets.token_hex(2)}"


def generate_session_id(now: datetime | None = None) -> str:
    """Generate a canonical session_id: sess_<YYYYMMDD>_<6hex>."""
    dt = (now or datetime.now(UTC)).astimezone(UTC)
    return f"sess_{dt:%Y%m%d}_{secrets.token_hex(3)}"


def _validate_abort_turn_id(value: str | None) -> str | None:
    """Allow None, wildcard '*', or a standard identifier for abort turn_id."""
    if value is None or value == "*":
        return value
    if not _IDENTIFIER_RE.match(value):
        raise ValueError(
            "turn_id must be null, '*', or match ^[A-Za-z0-9_-]{1,64}$"
        )
    return value


# ---------------------------------------------------------------------------
# Base Model & Shared Sub-Models
# ---------------------------------------------------------------------------


class ProtocolBaseModel(BaseModel):
    """Base protocol model ignoring unknown forward-compatible extension fields."""

    model_config = ConfigDict(extra="ignore")


class DeviceCapabilities(ProtocolBaseModel):
    """Device hardware & local tool capability declaration."""

    audio_in: AudioCodec = AudioCodec.PCM_16K
    audio_out: AudioCodec = AudioCodec.PCM_16K
    screen: bool = False
    servo_dof: int = Field(default=0, ge=0, le=12)
    tools: list[str] = Field(default_factory=list)
    driving_mode_capable: bool = False


class NegotiatedAudio(ProtocolBaseModel):
    """Audio stream parameters negotiated during hello_ack."""

    audio_in: AudioCodec = AudioCodec.PCM_16K
    audio_out: AudioCodec = AudioCodec.PCM_16K
    sample_rate: Literal[16000] = AUDIO_SAMPLE_RATE
    channels: Literal[1] = AUDIO_CHANNELS
    sample_width_bytes: Literal[2] = AUDIO_SAMPLE_WIDTH_BYTES
    frame_ms: Literal[20, 60] = 20


class PetStateSnapshot(ProtocolBaseModel):
    """Global pet state snapshot shared by hello_ack.state and state_sync."""

    current_emotion: Emotion = Emotion.IDLE
    energy: float = Field(default=100.0, ge=0.0, le=100.0)
    affinity: float = Field(default=50.0, ge=0.0, le=100.0)
    dnd_mode: bool = False
    driving_mode: bool = False
    active_device_id: str | None = Field(default=None, pattern=IDENTIFIER_PATTERN)
    online_devices: list[str] = Field(default_factory=list)
    updated_at: int = Field(default_factory=lambda: int(time.time()))

    def to_state_sync(self) -> StateSyncFrame:
        """Convert this snapshot into a broadcastable StateSyncFrame."""
        return StateSyncFrame(
            current_emotion=self.current_emotion,
            energy=self.energy,
            affinity=self.affinity,
            dnd_mode=self.dnd_mode,
            driving_mode=self.driving_mode,
            active_device_id=self.active_device_id,
            online_devices=list(self.online_devices),
            updated_at=self.updated_at,
        )


class EventPayload(ProtocolBaseModel):
    """Unified perception event payload."""

    intensity: float | None = Field(default=None, ge=0.0, le=1.0)
    text: str | None = Field(default=None, max_length=2000)
    enabled: bool | None = None
    idle_seconds: int | None = Field(default=None, ge=0)
    reason: str | None = Field(default=None, max_length=128)
    meta: dict[str, Any] | None = None


# ---------------------------------------------------------------------------
# Protocol Frames (protocol.md §3.1 - §3.9)
# ---------------------------------------------------------------------------


class HelloFrame(ProtocolBaseModel):
    """Client -> Core device registration handshake frame."""

    type: Literal["hello"] = "hello"
    device_id: str = Field(..., pattern=IDENTIFIER_PATTERN)
    profile: DeviceProfile
    capabilities: DeviceCapabilities
    protocol_version: str = PROTOCOL_VERSION

    @model_validator(mode="after")
    def _default_vehicle_driving_capability(self) -> HelloFrame:
        """Per protocol.md §3.1, vehicle_esp32 defaults driving_mode_capable=True
        unless the client explicitly set it to False.
        """
        if (
            self.profile == DeviceProfile.VEHICLE_ESP32
            and "driving_mode_capable" not in self.capabilities.model_fields_set
        ):
            self.capabilities.driving_mode_capable = True
        return self


class HelloAckFrame(ProtocolBaseModel):
    """Core -> Client handshake acknowledgement with initial state snapshot."""

    type: Literal["hello_ack"] = "hello_ack"
    protocol_version: str = PROTOCOL_VERSION
    device_id: str = Field(..., pattern=IDENTIFIER_PATTERN)
    session_id: str = Field(..., min_length=1, max_length=128)
    heartbeat_interval_sec: int = Field(default=15, ge=1)
    negotiated_audio: NegotiatedAudio = Field(default_factory=NegotiatedAudio)
    state: PetStateSnapshot


class StateSyncFrame(ProtocolBaseModel):
    """Core -> Client broadcast frame synchronizing global pet state."""

    type: Literal["state_sync"] = "state_sync"
    current_emotion: Emotion = Emotion.IDLE
    energy: float = Field(default=100.0, ge=0.0, le=100.0)
    affinity: float = Field(default=50.0, ge=0.0, le=100.0)
    dnd_mode: bool = False
    driving_mode: bool = False
    active_device_id: str | None = Field(default=None, pattern=IDENTIFIER_PATTERN)
    online_devices: list[str] = Field(default_factory=list)
    updated_at: int = Field(default_factory=lambda: int(time.time()))

    @classmethod
    def from_snapshot(cls, snapshot: PetStateSnapshot) -> StateSyncFrame:
        return snapshot.to_state_sync()

    def to_snapshot(self) -> PetStateSnapshot:
        return PetStateSnapshot(
            current_emotion=self.current_emotion,
            energy=self.energy,
            affinity=self.affinity,
            dnd_mode=self.dnd_mode,
            driving_mode=self.driving_mode,
            active_device_id=self.active_device_id,
            online_devices=list(self.online_devices),
            updated_at=self.updated_at,
        )


class EventFrame(ProtocolBaseModel):
    """Client -> Core abstract perception event frame."""

    type: Literal["event"] = "event"
    name: EventName
    source: str = Field(..., min_length=1, max_length=64)
    payload: EventPayload = Field(default_factory=EventPayload)
    timestamp: int = Field(default_factory=lambda: int(time.time()))

    @field_validator("timestamp", mode="before")
    @classmethod
    def _default_null_timestamp(cls, value: Any) -> Any:
        if value is None:
            return int(time.time())
        return value

    @model_validator(mode="after")
    def _validate_event_payload_contract(self) -> EventFrame:
        if self.name == EventName.TEXT_INPUT and (
            self.payload.text is None or not self.payload.text.strip()
        ):
            raise ValueError("text_input event requires non-empty payload.text")
        if self.name == EventName.DND_CHANGED and self.payload.enabled is None:
            raise ValueError("dnd_changed event requires boolean payload.enabled")
        return self


class IntentFrame(ProtocolBaseModel):
    """Core -> Client abstract emotion/action/streaming-delta intent frame."""

    type: Literal["intent"] = "intent"
    turn_id: str = Field(..., pattern=IDENTIFIER_PATTERN)
    emotion: Emotion
    action: Action
    speech_text: str = ""
    is_final: bool
    seq: int = Field(default=0, ge=0)
    source_layer: SourceLayer = SourceLayer.L2
    aborted: bool = False


class AbortFrame(ProtocolBaseModel):
    """Client -> Core interruption / barge-in control frame."""

    type: Literal["abort"] = "abort"
    turn_id: str | None = None
    reason: str = Field(default="user_barge_in", min_length=1, max_length=64)

    @field_validator("turn_id")
    @classmethod
    def _check_turn_id(cls, value: str | None) -> str | None:
        return _validate_abort_turn_id(value)


class AbortAckFrame(ProtocolBaseModel):
    """Core -> Client idempotent acknowledgement of an abort request."""

    type: Literal["abort_ack"] = "abort_ack"
    turn_id: str | None
    cancelled: bool
    reason: str = Field(default="user_barge_in", min_length=1, max_length=64)

    @field_validator("turn_id")
    @classmethod
    def _check_turn_id(cls, value: str | None) -> str | None:
        return _validate_abort_turn_id(value)


class PingFrame(ProtocolBaseModel):
    """Bidirectional heartbeat ping frame."""

    type: Literal["ping"] = "ping"
    ts: int | None = None


class PongFrame(ProtocolBaseModel):
    """Bidirectional heartbeat pong frame."""

    type: Literal["pong"] = "pong"
    ts: int | None = None


class AudioStartFrame(ProtocolBaseModel):
    """Bidirectional lightweight boundary frame starting a raw audio stream."""

    type: Literal["audio_start"] = "audio_start"
    turn_id: str | None = Field(default=None, pattern=IDENTIFIER_PATTERN)
    codec: AudioCodec = AudioCodec.PCM_16K
    sample_rate: Literal[16000] = AUDIO_SAMPLE_RATE
    channels: Literal[1] = AUDIO_CHANNELS
    frame_ms: Literal[20, 60] = 20

    @field_validator("codec")
    @classmethod
    def _disallow_none_codec(cls, value: AudioCodec) -> AudioCodec:
        if value == AudioCodec.NONE:
            raise ValueError("audio_start.codec must be 'pcm_16k' or 'opus'")
        return value


class AudioEndFrame(ProtocolBaseModel):
    """Bidirectional lightweight boundary frame ending a raw audio stream."""

    type: Literal["audio_end"] = "audio_end"
    turn_id: str | None = Field(default=None, pattern=IDENTIFIER_PATTERN)
    reason: AudioEndReason = AudioEndReason.COMPLETED


class ErrorFrame(ProtocolBaseModel):
    """Core -> Client structured protocol or runtime error frame."""

    type: Literal["error"] = "error"
    code: str = Field(..., min_length=1, max_length=64)
    message: str = Field(..., min_length=1)
    turn_id: str | None = Field(default=None, pattern=IDENTIFIER_PATTERN)
    recoverable: bool = True


class HealthResponse(ProtocolBaseModel):
    """HTTP GET /health response schema (protocol.md §1)."""

    status: Literal["ok"] = "ok"
    protocol_version: str = PROTOCOL_VERSION
    active_device_id: str | None = None
    online_devices: list[str] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Discriminated Frame Unions & Parsers
# ---------------------------------------------------------------------------

ClientFrame = Annotated[
    HelloFrame
    | EventFrame
    | AbortFrame
    | PingFrame
    | PongFrame
    | AudioStartFrame
    | AudioEndFrame,
    Field(discriminator="type"),
]

ServerFrame = Annotated[
    HelloAckFrame
    | StateSyncFrame
    | IntentFrame
    | AbortAckFrame
    | PingFrame
    | PongFrame
    | AudioStartFrame
    | AudioEndFrame
    | ErrorFrame,
    Field(discriminator="type"),
]

_CLIENT_FRAME_ADAPTER: TypeAdapter[ClientFrame] = TypeAdapter(ClientFrame)
_SERVER_FRAME_ADAPTER: TypeAdapter[ServerFrame] = TypeAdapter(ServerFrame)


class ProtocolParseError(ValueError):
    """Structured error raised when parsing an incoming JSON frame fails."""

    def __init__(
        self,
        code: ErrorCode,
        message: str,
        *,
        recoverable: bool = True,
        turn_id: str | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.recoverable = recoverable
        self.turn_id = turn_id

    def to_error_frame(self) -> ErrorFrame:
        return ErrorFrame(
            code=self.code,
            message=self.message,
            turn_id=self.turn_id,
            recoverable=self.recoverable,
        )


def _decode_raw_object(raw: dict[str, Any] | str | bytes) -> dict[str, Any]:
    if isinstance(raw, (str, bytes)):
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            raise ProtocolParseError(
                ErrorCode.INVALID_JSON,
                f"Invalid JSON payload: {exc.msg}",
            ) from exc
    elif isinstance(raw, dict):
        data = raw
    else:
        raise ProtocolParseError(
            ErrorCode.INVALID_FRAME,
            f"Expected JSON object or dict, got {type(raw).__name__}",
        )

    if not isinstance(data, dict):
        raise ProtocolParseError(
            ErrorCode.INVALID_FRAME,
            "Frame payload must be a JSON object",
        )

    frame_type = data.get("type")
    if not isinstance(frame_type, str) or not frame_type:
        raise ProtocolParseError(
            ErrorCode.INVALID_FRAME,
            "Missing or non-string 'type' field",
        )

    return data


def _extract_safe_turn_id(data: dict[str, Any]) -> str | None:
    raw_turn_id = data.get("turn_id")
    if isinstance(raw_turn_id, str) and _IDENTIFIER_RE.match(raw_turn_id):
        return raw_turn_id
    return None


def _summarize_validation_error(exc: ValidationError) -> str:
    parts: list[str] = []
    for err in exc.errors()[:3]:
        loc = ".".join(str(item) for item in err.get("loc", ()))
        msg = err.get("msg", "invalid value")
        parts.append(f"{loc}: {msg}" if loc else msg)
    return "; ".join(parts) or "frame validation failed"


def parse_client_frame(raw: dict[str, Any] | str | bytes) -> ClientFrame:
    """Parse and validate a Client -> Core WebSocket text frame.

    Raises ProtocolParseError with ErrorCode.INVALID_JSON or ErrorCode.INVALID_FRAME.
    """
    data = _decode_raw_object(raw)
    try:
        return _CLIENT_FRAME_ADAPTER.validate_python(data)
    except ValidationError as exc:
        frame_type = data.get("type", "unknown")
        raise ProtocolParseError(
            ErrorCode.INVALID_FRAME,
            f"Invalid '{frame_type}' frame: {_summarize_validation_error(exc)}",
            turn_id=_extract_safe_turn_id(data),
        ) from exc


def parse_server_frame(raw: dict[str, Any] | str | bytes) -> ServerFrame:
    """Parse and validate a Core -> Client WebSocket text frame.

    Useful for sim_client.py and end-to-end tests.
    """
    data = _decode_raw_object(raw)
    try:
        return _SERVER_FRAME_ADAPTER.validate_python(data)
    except ValidationError as exc:
        frame_type = data.get("type", "unknown")
        raise ProtocolParseError(
            ErrorCode.INVALID_FRAME,
            f"Invalid '{frame_type}' frame: {_summarize_validation_error(exc)}",
            turn_id=_extract_safe_turn_id(data),
        ) from exc
