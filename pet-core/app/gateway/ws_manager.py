"""WebSocket connection gateway for pet-core.

Manages multi-device WebSocket sessions, 10s hello handshake validation,
audio codec negotiation, duplicate device_id replacement (4002), per-session
write serialization (send_lock), 15s/45s heartbeat monitoring (4000),
active device election with P2/P3 vehicle priority hooks, and concurrent
state_sync broadcasting.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Literal

from fastapi import WebSocketDisconnect
from pydantic import BaseModel

from app.config import Settings
from app.protocol.schemas import (
    AUDIO_CHANNELS,
    AUDIO_SAMPLE_RATE,
    AUDIO_SAMPLE_WIDTH_BYTES,
    PROTOCOL_VERSION,
    AudioCodec,
    DeviceCapabilities,
    DeviceProfile,
    ErrorCode,
    ErrorFrame,
    HealthResponse,
    HelloAckFrame,
    HelloFrame,
    NegotiatedAudio,
    PetStateSnapshot,
    PingFrame,
    PongFrame,
    ProtocolParseError,
    StateSyncFrame,
    WSCloseCode,
    generate_session_id,
    parse_client_frame,
)

logger = logging.getLogger(__name__)

_SOCKET_CLOSED_ERRORS = (WebSocketDisconnect, RuntimeError, ConnectionError, OSError)


class HandshakeError(Exception):
    """Raised when a WebSocket client fails the initial hello handshake."""

    def __init__(
        self,
        code: ErrorCode,
        message: str,
        *,
        close_code: WSCloseCode = WSCloseCode.HANDSHAKE_FAILED,
        disconnected: bool = False,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.close_code = close_code
        self.disconnected = disconnected


@dataclass(slots=True)
class DeviceSession:
    """State and serialized write channel for a single connected device."""

    device_id: str
    session_id: str
    websocket: Any
    profile: DeviceProfile
    capabilities: DeviceCapabilities
    negotiated_audio: NegotiatedAudio
    connected_at: float
    last_seen_at: float
    last_event_at: float
    protocol_version: str = PROTOCOL_VERSION
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    closed: bool = False
    driving_active: bool = False
    last_ping_sent_at: float | None = None

    @property
    def is_vehicle_driving_active(self) -> bool:
        """Whether this session is an active driving-capable vehicle device."""
        return (
            self.profile == DeviceProfile.VEHICLE_ESP32
            and self.capabilities.driving_mode_capable
            and self.driving_active
        )


def negotiate_audio(
    capabilities: DeviceCapabilities,
    *,
    opus_supported: bool = False,
    device_id: str | None = None,
    frame_ms: Literal[20, 60] = 20,
) -> NegotiatedAudio:
    """Negotiate effective audio_in / audio_out codecs per protocol.md §3.2.

    If a client requests 'opus' while the server does not enable Opus, fall back
    transparently to 'pcm_16k' and log a warning. 'none' is always preserved.
    """

    def _resolve(requested: AudioCodec, direction: str) -> AudioCodec:
        if requested == AudioCodec.NONE:
            return AudioCodec.NONE
        if requested == AudioCodec.OPUS and not opus_supported:
            logger.warning(
                "Audio codec downgrade for device=%s direction=%s: "
                "requested=opus -> negotiated=pcm_16k",
                device_id or "unknown",
                direction,
            )
            return AudioCodec.PCM_16K
        return requested

    return NegotiatedAudio(
        audio_in=_resolve(capabilities.audio_in, "audio_in"),
        audio_out=_resolve(capabilities.audio_out, "audio_out"),
        sample_rate=AUDIO_SAMPLE_RATE,
        channels=AUDIO_CHANNELS,
        sample_width_bytes=AUDIO_SAMPLE_WIDTH_BYTES,
        frame_ms=frame_ms,
    )


def _serialize_json_frame(frame: BaseModel | dict[str, Any]) -> str:
    if isinstance(frame, BaseModel):
        return frame.model_dump_json()
    if isinstance(frame, dict):
        return json.dumps(frame, ensure_ascii=False, separators=(",", ":"))
    raise TypeError(f"Expected BaseModel or dict, got {type(frame).__name__}")


async def _write_text(websocket: Any, payload: str) -> None:
    if hasattr(websocket, "send_text"):
        await websocket.send_text(payload)
        return
    if hasattr(websocket, "send_json"):
        await websocket.send_json(json.loads(payload))
        return
    raise TypeError("WebSocket object must implement send_text() or send_json()")


async def _safe_send_text(websocket: Any, payload: str) -> bool:
    try:
        await _write_text(websocket, payload)
        return True
    except _SOCKET_CLOSED_ERRORS:
        return False


async def _safe_close(
    websocket: Any,
    code: WSCloseCode | int,
    reason: str | None = None,
) -> None:
    close_code = int(code)
    try:
        if reason is not None:
            try:
                await websocket.close(code=close_code, reason=reason)
                return
            except TypeError:
                pass
        await websocket.close(code=close_code)
    except _SOCKET_CLOSED_ERRORS:
        return


class ConnectionManager:
    """Multi-device WebSocket session registry, router, and heartbeat monitor."""

    def __init__(
        self,
        settings: Settings | None = None,
        *,
        handshake_timeout_sec: float | None = None,
        heartbeat_interval_sec: int | None = None,
        heartbeat_timeout_sec: float | None = None,
        heartbeat_check_interval_sec: float | None = None,
        opus_supported: bool | None = None,
        protocol_version: str | None = None,
        clock: Callable[[], float] = time.monotonic,
        on_session_timeout: Callable[[DeviceSession], Awaitable[None]] | None = None,
    ) -> None:
        self._handshake_timeout_sec: float = (
            handshake_timeout_sec
            if handshake_timeout_sec is not None
            else (settings.ws_handshake_timeout_sec if settings is not None else 10.0)
        )
        self._heartbeat_interval_sec: int = (
            heartbeat_interval_sec
            if heartbeat_interval_sec is not None
            else (settings.ws_heartbeat_interval_sec if settings is not None else 15)
        )
        self._heartbeat_timeout_sec: float = (
            heartbeat_timeout_sec
            if heartbeat_timeout_sec is not None
            else (settings.ws_heartbeat_timeout_sec if settings is not None else 45.0)
        )
        self._heartbeat_check_interval_sec: float = (
            heartbeat_check_interval_sec
            if heartbeat_check_interval_sec is not None
            else (settings.ws_heartbeat_check_interval_sec if settings is not None else 5.0)
        )
        self._opus_supported: bool = (
            opus_supported
            if opus_supported is not None
            else (settings.opus_enabled if settings is not None else False)
        )
        self._protocol_version: str = (
            protocol_version
            if protocol_version is not None
            else (settings.protocol_version if settings is not None else PROTOCOL_VERSION)
        )
        self._clock: Callable[[], float] = clock
        self._on_session_timeout: Callable[[DeviceSession], Awaitable[None]] | None = (
            on_session_timeout
        )

        self._sessions: dict[str, DeviceSession] = {}
        self._active_device_id: str | None = None
        self._registry_lock = asyncio.Lock()
        self._heartbeat_task: asyncio.Task[None] | None = None

    def set_on_session_timeout(
        self,
        callback: Callable[[DeviceSession], Awaitable[None]] | None,
    ) -> None:
        """Attach or replace callback invoked when a session is evicted on heartbeat timeout."""
        self._on_session_timeout = callback

    # ------------------------------------------------------------------
    # Properties & Query Helpers
    # ------------------------------------------------------------------

    @property
    def active_device_id(self) -> str | None:
        """Current primary active device_id, or None if no devices are online."""
        return self._active_device_id

    @property
    def connected_device_ids(self) -> list[str]:
        """List of currently connected device_ids in registration order."""
        return list(self._sessions.keys())

    @property
    def online_count(self) -> int:
        """Total number of currently connected devices."""
        return len(self._sessions)

    @property
    def has_active_vehicle_device(self) -> bool:
        """True if any online session is an active driving-capable vehicle_esp32."""
        return any(s.is_vehicle_driving_active for s in self._sessions.values())

    def get_session(self, device_id: str) -> DeviceSession | None:
        """Return the active DeviceSession for device_id, or None."""
        return self._sessions.get(device_id)

    def get_active_session(self) -> DeviceSession | None:
        """Return the currently active DeviceSession, or None."""
        if self._active_device_id is None:
            return None
        return self._sessions.get(self._active_device_id)

    def set_active_device(self, device_id: str, *, now: float | None = None) -> bool:
        """Explicitly promote a connected device_id to active_device_id."""
        session = self._sessions.get(device_id)
        if session is None:
            return False
        ts = self._clock() if now is None else now
        session.last_seen_at = ts
        session.last_event_at = ts
        session.last_ping_sent_at = None
        self._active_device_id = device_id
        return True

    def touch_event(
        self,
        device_id: str,
        *,
        promote_active: bool = True,
        now: float | None = None,
    ) -> bool:
        """Record an interactive event on device_id and optionally promote it to active.

        While a `driving_active` vehicle session holds active voice priority, non-vehicle
        events still refresh that device's timestamps (for handover recency) without
        stealing `active_device_id` away from the active driving vehicle.
        """
        session = self._sessions.get(device_id)
        if session is None:
            return False
        ts = self._clock() if now is None else now
        session.last_seen_at = ts
        session.last_event_at = ts
        session.last_ping_sent_at = None
        if promote_active:
            current_active = (
                self._sessions.get(self._active_device_id)
                if self._active_device_id is not None
                else None
            )
            if (
                current_active is not None
                and not current_active.closed
                and current_active.is_vehicle_driving_active
                and not session.is_vehicle_driving_active
            ):
                return True
            self._active_device_id = device_id
        return True

    def touch_heartbeat(self, device_id: str, *, now: float | None = None) -> bool:
        """Refresh last_seen_at upon receiving any valid text/binary frame."""
        session = self._sessions.get(device_id)
        if session is None:
            return False
        ts = self._clock() if now is None else now
        session.last_seen_at = ts
        session.last_ping_sent_at = None
        return True

    def set_device_driving_active(
        self,
        device_id: str,
        active: bool,
        *,
        now: float | None = None,
    ) -> str | None:
        """Toggle vehicle driving priority and re-elect active device if needed."""
        session = self._sessions.get(device_id)
        if session is None:
            return self._active_device_id
        if (
            session.profile == DeviceProfile.VEHICLE_ESP32
            and session.capabilities.driving_mode_capable
        ):
            ts = self._clock() if now is None else now
            session.driving_active = active
            if active:
                session.last_seen_at = ts
                session.last_event_at = ts
                session.last_ping_sent_at = None
                self._active_device_id = device_id
            elif self._active_device_id == device_id:
                self._active_device_id = self._elect_active_device(exclude_device_id=device_id)
                if self._active_device_id is None and not session.closed:
                    self._active_device_id = device_id
        return self._active_device_id

    def clear_all_driving_active(self) -> str | None:
        """Clear `driving_active` across all vehicle sessions and hand active back.

        Re-elects `active_device_id` to the most recently active online `pc_desktop`
        or `esp32_desk` device (falling back to a remaining connected vehicle only if
        no non-vehicle device is online, or `None` if no devices remain).
        """
        had_active_vehicle = False
        for session in self._sessions.values():
            if session.driving_active:
                session.driving_active = False
                had_active_vehicle = True

        current_active = (
            self._sessions.get(self._active_device_id)
            if self._active_device_id is not None
            else None
        )
        if (
            had_active_vehicle
            or current_active is None
            or current_active.closed
            or current_active.profile == DeviceProfile.VEHICLE_ESP32
        ):
            self._active_device_id = self._elect_active_device()
        return self._active_device_id

    def get_online_devices_summary(self) -> dict[str, Any]:
        """Return a JSON-serializable summary of online devices for /health and diagnostics."""
        return {
            "active_device_id": self._active_device_id,
            "online_count": len(self._sessions),
            "online_devices": self.connected_device_ids,
            "devices": [
                {
                    "device_id": s.device_id,
                    "session_id": s.session_id,
                    "profile": s.profile.value,
                    "audio_in": s.negotiated_audio.audio_in.value,
                    "audio_out": s.negotiated_audio.audio_out.value,
                    "driving_mode_capable": s.capabilities.driving_mode_capable,
                    "driving_active": s.driving_active,
                    "is_active": s.device_id == self._active_device_id,
                }
                for s in self._sessions.values()
            ],
        }

    def build_health_response(self) -> HealthResponse:
        """Construct the authoritative GET /health response model (protocol.md §1)."""
        return HealthResponse(
            status="ok",
            protocol_version=self._protocol_version,
            active_device_id=self._active_device_id,
            online_devices=self.connected_device_ids,
        )

    # ------------------------------------------------------------------
    # Active Device Election Policy
    # ------------------------------------------------------------------

    @staticmethod
    def _device_priority(session: DeviceSession) -> int:
        """Return routing priority (higher wins).

        Priority tiers:
        - 2: Active driving-capable `vehicle_esp32` (`driving_active=True`).
        - 1: Desk devices (`pc_desktop`, `esp32_desk`) — preferred handover targets
             when a vehicle turns ignition off or disconnects.
        - 0: Non-driving / parked `vehicle_esp32`.
        """
        if session.is_vehicle_driving_active:
            return 2
        if session.profile != DeviceProfile.VEHICLE_ESP32:
            return 1
        return 0

    def _elect_active_device(self, *, exclude_device_id: str | None = None) -> str | None:
        """Select highest-priority, most recently active remaining online device."""
        candidates = [
            s
            for dev_id, s in self._sessions.items()
            if dev_id != exclude_device_id and not s.closed
        ]
        if not candidates:
            return None
        winner = max(
            candidates,
            key=lambda s: (
                self._device_priority(s),
                max(s.last_seen_at, s.last_event_at),
                s.last_event_at,
                s.connected_at,
            ),
        )
        return winner.device_id

    # ------------------------------------------------------------------
    # Handshake & Registration Lifecycle
    # ------------------------------------------------------------------

    async def _fail_handshake(
        self,
        websocket: Any,
        code: ErrorCode,
        message: str,
        *,
        close_code: WSCloseCode = WSCloseCode.HANDSHAKE_FAILED,
    ) -> HandshakeError:
        err_frame = ErrorFrame(code=code, message=message, recoverable=False)
        await _safe_send_text(websocket, err_frame.model_dump_json())
        await _safe_close(websocket, close_code, reason=code.value)
        return HandshakeError(code, message, close_code=close_code)

    async def await_hello(
        self,
        websocket: Any,
        timeout_sec: float | None = None,
    ) -> HelloFrame:
        """Wait for and validate the first WebSocket frame as a HelloFrame.

        Enforces the handshake timeout (default 10s) and rejects non-hello,
        binary, malformed JSON, or invalid hello frames by sending a structured
        non-recoverable ErrorFrame and closing with WSCloseCode.HANDSHAKE_FAILED (4001).
        """
        effective_timeout = (
            self._handshake_timeout_sec if timeout_sec is None else timeout_sec
        )

        try:
            raw_text = await asyncio.wait_for(
                self._receive_handshake_text(websocket),
                timeout=effective_timeout,
            )
        except TimeoutError as exc:
            err = await self._fail_handshake(
                websocket,
                ErrorCode.HANDSHAKE_TIMEOUT,
                f"Handshake timed out after {effective_timeout:g}s waiting for 'hello' frame",
            )
            raise err from exc
        except WebSocketDisconnect as exc:
            raise HandshakeError(
                ErrorCode.HANDSHAKE_REQUIRED,
                "Client disconnected before completing 'hello' handshake",
                close_code=WSCloseCode.HANDSHAKE_FAILED,
                disconnected=True,
            ) from exc
        except HandshakeError:
            raise

        # Distinguish JSON errors, non-hello frames, and invalid hello payloads (protocol.md §3.9).
        try:
            decoded = json.loads(raw_text)
        except json.JSONDecodeError as exc:
            err = await self._fail_handshake(
                websocket,
                ErrorCode.INVALID_JSON,
                f"Invalid JSON payload during handshake: {exc.msg}",
            )
            raise err from exc

        if not isinstance(decoded, dict):
            err = await self._fail_handshake(
                websocket,
                ErrorCode.INVALID_FRAME,
                "Handshake payload must be a JSON object",
            )
            raise err

        frame_type = decoded.get("type")
        if not isinstance(frame_type, str) or not frame_type:
            err = await self._fail_handshake(
                websocket,
                ErrorCode.INVALID_FRAME,
                "Missing or non-string 'type' field during handshake",
            )
            raise err

        if frame_type != "hello":
            err = await self._fail_handshake(
                websocket,
                ErrorCode.HANDSHAKE_REQUIRED,
                f"Expected 'hello' as first frame, got '{frame_type}'",
            )
            raise err

        try:
            frame = parse_client_frame(decoded)
        except ProtocolParseError as exc:
            err = await self._fail_handshake(websocket, exc.code, exc.message)
            raise err from exc

        if not isinstance(frame, HelloFrame):  # pragma: no cover - defensive guard
            err = await self._fail_handshake(
                websocket,
                ErrorCode.HANDSHAKE_REQUIRED,
                f"Expected 'hello' as first frame, got '{frame.type}'",
            )
            raise err

        return frame

    async def _receive_handshake_text(self, websocket: Any) -> str:
        """Read the initial frame from either Starlette WebSocket or lightweight fakes."""
        if hasattr(websocket, "receive") and callable(websocket.receive):
            message = await websocket.receive()
            if isinstance(message, dict):
                msg_type = message.get("type")
                if msg_type == "websocket.disconnect":
                    raise HandshakeError(
                        ErrorCode.HANDSHAKE_REQUIRED,
                        "Client disconnected before completing 'hello' handshake",
                        close_code=WSCloseCode.HANDSHAKE_FAILED,
                        disconnected=True,
                    )
                text = message.get("text")
                if isinstance(text, str):
                    return text
                # Binary or non-text frame arrived before hello handshake.
                err = await self._fail_handshake(
                    websocket,
                    ErrorCode.HANDSHAKE_REQUIRED,
                    "First frame must be a JSON 'hello' text frame",
                )
                raise err
            if isinstance(message, str):
                return message
            err = await self._fail_handshake(
                websocket,
                ErrorCode.HANDSHAKE_REQUIRED,
                "First frame must be a JSON 'hello' text frame",
            )
            raise err

        if hasattr(websocket, "receive_text") and callable(websocket.receive_text):
            raw = await websocket.receive_text()
            if not isinstance(raw, str):
                err = await self._fail_handshake(
                    websocket,
                    ErrorCode.HANDSHAKE_REQUIRED,
                    "First frame must be a JSON 'hello' text frame",
                )
                raise err
            return raw

        raise TypeError("WebSocket object must implement receive() or receive_text()")

    async def register(
        self,
        websocket: Any,
        hello: HelloFrame,
        pet_state: PetStateSnapshot,
        opus_supported: bool | None = None,
    ) -> tuple[DeviceSession, HelloAckFrame]:
        """Register an authenticated device session and send its HelloAckFrame.

        - Negotiates audio codecs (downgrading 'opus' -> 'pcm_16k' if unsupported,
          while preserving 'none').
        - If device_id is already connected, cleanly closes the previous session
          with WSCloseCode.REPLACED_BY_NEW_SESSION (4002) before registering the new one.
        - Updates active_device_id according to priority & first-device rules.
        - Sends HelloAckFrame serialized under the new session's send_lock.
        """
        effective_opus = (
            self._opus_supported if opus_supported is None else opus_supported
        )
        negotiated = negotiate_audio(
            hello.capabilities,
            opus_supported=effective_opus,
            device_id=hello.device_id,
        )

        # Remove and cleanly close any existing session for the same device_id BEFORE registering.
        replaced_session: DeviceSession | None = None
        was_active = False
        async with self._registry_lock:
            replaced_session = self._sessions.pop(hello.device_id, None)
            if replaced_session is not None:
                replaced_session.closed = True
                was_active = self._active_device_id == hello.device_id

        if replaced_session is not None:
            logger.info(
                "Replacing existing session for device=%s old_session=%s",
                hello.device_id,
                replaced_session.session_id,
            )
            await self._close_session(
                replaced_session,
                WSCloseCode.REPLACED_BY_NEW_SESSION,
                reason="REPLACED_BY_NEW_SESSION",
            )

        now = self._clock()
        session = DeviceSession(
            device_id=hello.device_id,
            session_id=generate_session_id(),
            websocket=websocket,
            profile=hello.profile,
            capabilities=hello.capabilities.model_copy(deep=True),
            negotiated_audio=negotiated,
            connected_at=now,
            last_seen_at=now,
            last_event_at=now,
            protocol_version=hello.protocol_version,
            driving_active=(
                hello.profile == DeviceProfile.VEHICLE_ESP32
                and hello.capabilities.driving_mode_capable
            ),
        )

        # Acquire new session's send_lock before exposing it in _sessions so hello_ack
        # is guaranteed to be the very first frame written to this WebSocket.
        async with session.send_lock:
            raced_session: DeviceSession | None = None
            async with self._registry_lock:
                raced_session = self._sessions.pop(hello.device_id, None)
                if raced_session is not None:
                    raced_session.closed = True
                    was_active = was_active or (self._active_device_id == hello.device_id)

                self._sessions[hello.device_id] = session

                if session.is_vehicle_driving_active or self._active_device_id is None:
                    self._active_device_id = hello.device_id
                elif was_active:
                    best = self._elect_active_device()
                    if best is not None and (
                        self._device_priority(self._sessions[best])
                        > self._device_priority(session)
                    ):
                        self._active_device_id = best
                    else:
                        self._active_device_id = hello.device_id
                else:
                    current_active = self._sessions.get(self._active_device_id)
                    if current_active is None or (
                        self._device_priority(session) > self._device_priority(current_active)
                    ):
                        self._active_device_id = hello.device_id

                if session.is_vehicle_driving_active:
                    ack_driving_mode = True
                elif replaced_session is not None or raced_session is not None:
                    ack_driving_mode = self.has_active_vehicle_device
                else:
                    ack_driving_mode = pet_state.driving_mode or self.has_active_vehicle_device

                ack_state = pet_state.model_copy(
                    update={
                        "driving_mode": ack_driving_mode,
                        "active_device_id": self._active_device_id,
                        "online_devices": self.connected_device_ids,
                    }
                )
                hello_ack = HelloAckFrame(
                    protocol_version=self._protocol_version,
                    device_id=session.device_id,
                    session_id=session.session_id,
                    heartbeat_interval_sec=self._heartbeat_interval_sec,
                    negotiated_audio=negotiated,
                    state=ack_state,
                )

            if raced_session is not None:
                await self._close_session(
                    raced_session,
                    WSCloseCode.REPLACED_BY_NEW_SESSION,
                    reason="REPLACED_BY_NEW_SESSION",
                )

            try:
                await _write_text(session.websocket, hello_ack.model_dump_json())
            except _SOCKET_CLOSED_ERRORS:
                session.closed = True
                await self.unregister(session.device_id, session_id=session.session_id)
                raise

        return session, hello_ack

    async def unregister(
        self,
        device_id: str,
        session_id: str | None = None,
    ) -> DeviceSession | None:
        """Remove a device session without clobbering a newer replacement session.

        Re-elects active_device_id to the highest-priority / most recently active
        remaining device (or None if no devices remain).
        """
        async with self._registry_lock:
            current = self._sessions.get(device_id)
            if current is None:
                return None
            if session_id is not None and current.session_id != session_id:
                return None

            removed = self._sessions.pop(device_id)
            removed.closed = True

            if self._active_device_id == device_id or self._active_device_id not in self._sessions:
                self._active_device_id = self._elect_active_device()

            return removed

    # ------------------------------------------------------------------
    # Serialized Unicast & Concurrent Broadcast
    # ------------------------------------------------------------------

    async def _send_text_to_session(self, session: DeviceSession, payload: str) -> bool:
        if session.closed:
            return False
        async with session.send_lock:
            if session.closed:
                return False
            sent = await _safe_send_text(session.websocket, payload)
            if not sent:
                session.closed = True
            return sent

    async def send_json(self, device_id: str, frame: BaseModel | dict[str, Any]) -> bool:
        """Send a JSON text frame to device_id, serialized via session.send_lock."""
        session = self._sessions.get(device_id)
        if session is None or session.closed:
            return False
        payload = _serialize_json_frame(frame)
        return await self._send_text_to_session(session, payload)

    async def send_bytes(self, device_id: str, data: bytes) -> bool:
        """Send a raw binary audio frame to device_id, serialized via session.send_lock."""
        session = self._sessions.get(device_id)
        if session is None or session.closed:
            return False
        async with session.send_lock:
            if session.closed:
                return False
            try:
                await session.websocket.send_bytes(data)
                return True
            except _SOCKET_CLOSED_ERRORS:
                session.closed = True
                return False

    async def send_ping(self, device_id: str, ts: int | None = None) -> bool:
        """Send a heartbeat PingFrame to device_id."""
        return await self.send_json(device_id, PingFrame(ts=ts))

    async def send_pong(self, device_id: str, ts: int | None = None) -> bool:
        """Send a heartbeat PongFrame to device_id (echoing ts if provided)."""
        return await self.send_json(device_id, PongFrame(ts=ts))

    async def send_error(
        self,
        device_id: str,
        code: ErrorCode | str,
        message: str,
        *,
        turn_id: str | None = None,
        recoverable: bool = True,
    ) -> bool:
        """Send a structured ErrorFrame to device_id."""
        frame = ErrorFrame(
            code=code.value if isinstance(code, ErrorCode) else code,
            message=message,
            turn_id=turn_id,
            recoverable=recoverable,
        )
        return await self.send_json(device_id, frame)

    async def broadcast_state(self, pet_state: PetStateSnapshot) -> None:
        """Broadcast StateSyncFrame concurrently to all connected devices.

        Signature matches StateMachine.on_state_change
        (Callable[[PetStateSnapshot], Awaitable[None]]).
        Enriches the outgoing StateSyncFrame with live active_device_id and online_devices.
        """
        async with self._registry_lock:
            sessions = list(self._sessions.values())
            if not sessions:
                return
            frame = StateSyncFrame(
                current_emotion=pet_state.current_emotion,
                energy=pet_state.energy,
                affinity=pet_state.affinity,
                dnd_mode=pet_state.dnd_mode,
                driving_mode=pet_state.driving_mode,
                active_device_id=self._active_device_id,
                online_devices=[s.device_id for s in sessions],
                updated_at=pet_state.updated_at,
            )

        payload = frame.model_dump_json()
        await asyncio.gather(
            *(self._send_text_to_session(s, payload) for s in sessions),
            return_exceptions=True,
        )

    # ------------------------------------------------------------------
    # Heartbeat Monitor & Stale Session Sweep
    # ------------------------------------------------------------------

    async def _close_session(
        self,
        session: DeviceSession,
        code: WSCloseCode,
        *,
        reason: str | None = None,
    ) -> None:
        async with session.send_lock:
            session.closed = True
            await _safe_close(session.websocket, code, reason=reason)

    async def sweep_stale_sessions(
        self,
        now: float | None = None,
        *,
        send_ping_to_idle: bool = True,
    ) -> list[str]:
        """Inspect all sessions for heartbeat timeout (> 45s) and idle keepalive pings.

        - Sessions silent for strictly more than heartbeat_timeout_sec (45s) are
          unregistered and closed with WSCloseCode.HEARTBEAT_TIMEOUT (4000).
        - Alive sessions silent for >= heartbeat_interval_sec (15s) receive a
          server-initiated PingFrame (throttled to once per heartbeat interval).

        Returns the list of timed-out device_ids closed during this sweep.
        """
        current_time = self._clock() if now is None else now
        async with self._registry_lock:
            sessions = list(self._sessions.values())

        stale_sessions: list[DeviceSession] = []
        ping_sessions: list[DeviceSession] = []

        for session in sessions:
            idle_sec = current_time - session.last_seen_at
            if idle_sec > self._heartbeat_timeout_sec:
                stale_sessions.append(session)
            elif send_ping_to_idle and idle_sec >= self._heartbeat_interval_sec:
                if (
                    session.last_ping_sent_at is None
                    or (current_time - session.last_ping_sent_at) >= self._heartbeat_interval_sec
                ):
                    session.last_ping_sent_at = current_time
                    ping_sessions.append(session)

        timed_out_ids: list[str] = []
        for session in stale_sessions:
            removed = await self.unregister(session.device_id, session_id=session.session_id)
            if removed is not None:
                logger.warning(
                    "Heartbeat timeout for device=%s session=%s idle_sec=%.1f",
                    session.device_id,
                    session.session_id,
                    current_time - session.last_seen_at,
                )
                await self._close_session(
                    removed,
                    WSCloseCode.HEARTBEAT_TIMEOUT,
                    reason="HEARTBEAT_TIMEOUT",
                )
                timed_out_ids.append(session.device_id)
                if self._on_session_timeout is not None:
                    try:
                        await self._on_session_timeout(removed)
                    except Exception:  # pragma: no cover - defensive runtime guard
                        logger.exception(
                            "on_session_timeout callback failed for device=%s",
                            removed.device_id,
                        )

        if ping_sessions:
            ping_payload = PingFrame(ts=int(time.time())).model_dump_json()
            await asyncio.gather(
                *(self._send_text_to_session(s, ping_payload) for s in ping_sessions),
                return_exceptions=True,
            )

        return timed_out_ids

    def start_heartbeat_monitor(self) -> asyncio.Task[None]:
        """Start the background periodic heartbeat sweep task (idempotent)."""
        if self._heartbeat_task is not None and not self._heartbeat_task.done():
            return self._heartbeat_task

        async def _monitor_loop() -> None:
            while True:
                await asyncio.sleep(self._heartbeat_check_interval_sec)
                try:
                    await self.sweep_stale_sessions()
                except asyncio.CancelledError:
                    raise
                except Exception:  # pragma: no cover - defensive runtime guard
                    logger.exception("Unhandled error during WebSocket heartbeat sweep")

        self._heartbeat_task = asyncio.create_task(
            _monitor_loop(),
            name="pet-core-ws-heartbeat-monitor",
        )
        return self._heartbeat_task

    async def stop_heartbeat_monitor(self) -> None:
        """Stop and await the background heartbeat sweep task cleanly."""
        task = self._heartbeat_task
        self._heartbeat_task = None
        if task is None:
            return
        if not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    async def close_all(
        self,
        code: WSCloseCode = WSCloseCode.SERVER_SHUTDOWN,
        reason: str = "SERVER_SHUTDOWN",
    ) -> None:
        """Stop heartbeat monitor and gracefully close all active device sessions."""
        await self.stop_heartbeat_monitor()
        async with self._registry_lock:
            sessions = list(self._sessions.values())
            self._sessions.clear()
            self._active_device_id = None
            for session in sessions:
                session.closed = True

        if sessions:
            await asyncio.gather(
                *(self._close_session(s, code, reason=reason) for s in sessions),
                return_exceptions=True,
            )
