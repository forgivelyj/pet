"""Core interaction orchestrator wiring Gateway, L1 Reflex, L2 LLM Streaming, State & Memory.

Aligned with docs/design/architecture.md (§2.1, §3, §4, §5) and docs/design/protocol.md
(§3.4-§3.8, §5, §6). Strictly respects Brain/Body decoupling (C1): only abstract
emotions, actions, and spoken text are handled—never UI coordinates or actuator angles.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import time
from collections.abc import AsyncIterator, Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from app.config import Settings
from app.engine.reflex import ReflexEngine, ReflexResult, is_reflex_event
from app.engine.state_machine import LOW_ENERGY_SLEEPY_THRESHOLD, StateMachine
from app.engine.stream_parser import (
    DEFAULT_PREFIX_TIMEOUT_SEC,
    ParseOutput,
    ParserState,
    StreamParser,
)
from app.gateway.ws_manager import ConnectionManager, DeviceSession
from app.memory.manager import MemoryManager, MemoryRecord, format_memories_for_prompt
from app.pipeline.asr_adapter import ASRAdapter, ASRError
from app.pipeline.audio_codec import (
    AudioCodec as AudioCodecImpl,
)
from app.pipeline.audio_codec import (
    UnsupportedCodecError,
    get_audio_codec,
    is_codec_supported,
)
from app.pipeline.llm_adapter import LLMAdapter, LLMError
from app.pipeline.tts_adapter import TTSAdapter, TTSError
from app.protocol.schemas import (
    AUDIO_CHANNELS,
    AUDIO_SAMPLE_RATE,
    MAX_BINARY_FRAME_BYTES,
    AbortAckFrame,
    AbortFrame,
    Action,
    AudioCodec,
    AudioEndFrame,
    AudioEndReason,
    AudioStartFrame,
    DeviceProfile,
    Emotion,
    ErrorCode,
    EventFrame,
    EventName,
    IntentFrame,
    PetStateSnapshot,
    SourceLayer,
    StateSyncFrame,
    generate_turn_id,
)
from app.tools.mcp_registry import (
    MCPToolRegistry,
    MCPToolSpec,
    create_default_mcp_registry,
    format_tools_summary,
)

logger = logging.getLogger(__name__)

# Pre-body LLM fallback message mandated by protocol.md §5.2
LLM_PRE_BODY_FALLBACK_TEXT: str = "唔，我刚才走神了一下，能再说一遍吗？"

_ACTIVE_PROMOTING_EVENTS: frozenset[EventName] = frozenset(
    {
        EventName.TEXT_INPUT,
        EventName.PET_HEAD,
        EventName.SHAKE,
    }
)

_EMOTION_LIST_STR: str = ", ".join(e.value for e in Emotion)
_ACTION_LIST_STR: str = ", ".join(a.value for a in Action)


def _llm_supports_tools_kwarg(adapter: LLMAdapter) -> bool:
    """Return True iff `adapter.stream_chat` accepts a `tools` keyword argument."""
    try:
        sig = inspect.signature(adapter.stream_chat)
    except (TypeError, ValueError):
        return False
    return any(
        param.kind == inspect.Parameter.VAR_KEYWORD or param.name == "tools"
        for param in sig.parameters.values()
    )


def build_system_prompt(
    state: PetStateSnapshot,
    recalled_memories: list[MemoryRecord] | None = None,
    available_tools: Sequence[MCPToolSpec] | None = None,
) -> str:
    """Build the Brain/Body-decoupled system prompt enforcing [emotion:<e>|action:<a>] prefix."""
    lines: list[str] = [
        "你是一只温暖、自然、低打扰的 AI 伴侣宠物大脑内核，负责通过简短自然的口语陪伴主人。",
        "",
        "[输出格式硬性要求]",
        "1. 每次回复必须以元数据前缀开头，紧跟口语正文，中间不换行：",
        "   [emotion:<emotion>|action:<action>]<口语正文>",
        f"2. <emotion> 只能从以下 8 个枚举中选择：{_EMOTION_LIST_STR}",
        f"3. <action> 只能从以下 6 个枚举中选择：{_ACTION_LIST_STR}",
        "4. 示例：[emotion:happy|action:nod]刚忙完这一段吗？要不要喝口水歇两分钟？",
        (
            "5. 口语正文简洁自然、温暖真诚，禁止使用 Markdown 语法、"
            "代码块、项目符号列表或任何界面/硬件底层术语。"
        ),
        "",
        "[当前宠物状态]",
        (
            f"- 情绪: {state.current_emotion.value} | "
            f"精力: {state.energy:.1f}/100 | "
            f"好感度: {state.affinity:.1f}/100 | "
            f"免打扰: {'开启' if state.dnd_mode else '关闭'} | "
            f"驾驶模式: {'开启' if state.driving_mode else '关闭'}"
        ),
    ]

    if state.driving_mode:
        lines.extend(
            [
                "",
                "[驾驶模式策略（Driving Mode）]",
                "当前处于车载驾驶模式，必须严格遵守以下安全规则：",
                "1. 纯语音交互，安全优先，语气温和克制，绝不分散驾驶员注意力。",
                "2. 单次口语回复严格不超过 30 字（最多 1~2 句短口语），直接给出核心结论。",
                "3. 禁止使用 Markdown 语法、代码块、项目符号或任何列表符号。",
                "4. 禁止诱导低头看屏或执行任何需要目视或手动操作屏幕的行为。",
            ]
        )

    if available_tools:
        tools_block = format_tools_summary(available_tools)
        if tools_block:
            lines.extend(["", tools_block])

    if recalled_memories:
        mem_block = format_memories_for_prompt(recalled_memories)
        if mem_block:
            lines.extend(["", mem_block])

    return "\n".join(lines)


@dataclass
class ActiveUplinkAudio:
    """Per-session uplink voice recording buffer state."""

    device_id: str
    codec_enum: AudioCodec
    codec: AudioCodecImpl
    frame_ms: Literal[20, 60]
    started_at: float
    generation: int
    buffer: bytearray = field(default_factory=bytearray)
    overflowed: bool = False


@dataclass
class ActiveL2Turn:
    """Lifecycle state for an in-flight L2 streaming turn."""

    turn_id: str
    device_id: str
    user_text: str
    started_at: float
    l2_started_at: float
    asr_ms: float | None = None
    tts_enabled: bool = False
    audio_out_codec: AudioCodec = AudioCodec.PCM_16K
    frame_ms: Literal[20, 60] = 20
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event)
    send_guard_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    task: asyncio.Task[None] | None = None
    tts_task: asyncio.Task[None] | None = None
    next_seq: int = 1  # seq=0 (thinking latency-masking frame) is sent before task start
    prefix_emitted: bool = False
    has_emitted_body_text: bool = False
    finalized: bool = False
    resolved_emotion: Emotion | None = None
    resolved_action: Action = Action.NONE
    accumulated_text_parts: list[str] = field(default_factory=list)
    audio_started: bool = False
    audio_ended: bool = False
    abort_reason: str | None = None
    llm_first_token_ms: float | None = None
    tts_first_sentence_enqueued_at: float | None = None
    tts_first_chunk_ms: float | None = None
    e2e_first_audio_ms: float | None = None
    metrics_logged: bool = False


class Orchestrator:
    """Central interaction orchestrator for pet-core.

    Coordinates L1 fast reflexes (<100ms, 0 LLM calls), uplink voice capture + ASR,
    L2 streaming cognitive turns with immediate `thinking` latency masking,
    `[emotion|action]` prefix parsing, concurrent punctuation-chunked streaming TTS,
    atomic barge-in `abort` cancellation, per-turn latency telemetry, SQLite persistence,
    async long-term memory recall/extraction, and multi-device state sync.
    """

    def __init__(
        self,
        *,
        settings: Settings,
        state_machine: StateMachine,
        reflex_engine: ReflexEngine,
        llm_adapter: LLMAdapter,
        memory_manager: MemoryManager,
        ws_manager: ConnectionManager,
        asr_adapter: ASRAdapter | None = None,
        tts_adapter: TTSAdapter | None = None,
        mcp_registry: MCPToolRegistry | None = None,
        stream_parser_factory: Callable[[], StreamParser] | None = None,
        prefix_timeout_sec: float = DEFAULT_PREFIX_TIMEOUT_SEC,
        wire_callbacks: bool = True,
    ) -> None:
        self.settings = settings
        self.state_machine = state_machine
        self.reflex_engine = reflex_engine
        self.llm_adapter = llm_adapter
        self.asr_adapter = asr_adapter
        self.tts_adapter = tts_adapter
        self.memory_manager = memory_manager
        self.ws_manager = ws_manager
        self.mcp_registry: MCPToolRegistry = (
            mcp_registry if mcp_registry is not None else create_default_mcp_registry()
        )
        self._prefix_timeout_sec = float(prefix_timeout_sec)
        self._stream_parser_factory: Callable[[], StreamParser] = (
            stream_parser_factory
            or (lambda: StreamParser(prefix_timeout_sec=self._prefix_timeout_sec))
        )

        self._active_turns: dict[str, ActiveL2Turn] = {}
        self._uplink_streams: dict[str, ActiveUplinkAudio] = {}
        self._uplink_generation: dict[str, int] = {}
        self._device_locks: dict[str, asyncio.Lock] = {}
        self._bg_tasks: set[asyncio.Task[Any]] = set()

        if wire_callbacks:
            self.state_machine.set_on_state_change(self.ws_manager.broadcast_state)
            self.state_machine.set_device_status_provider(
                lambda: (
                    self.ws_manager.active_device_id,
                    self.ws_manager.connected_device_ids,
                )
            )
            self.ws_manager.set_on_session_timeout(self.on_device_disconnected)

    # ------------------------------------------------------------------
    # Inspection & Lock Helpers
    # ------------------------------------------------------------------

    @property
    def _background_tasks(self) -> set[asyncio.Task[Any]]:
        """Backwards-compatible alias for tracked background asyncio tasks."""
        return self._bg_tasks

    @property
    def active_turn_ids(self) -> dict[str, str]:
        """Map of device_id -> currently active L2 turn_id."""
        return {
            dev_id: turn.turn_id
            for dev_id, turn in self._active_turns.items()
            if not turn.finalized
        }

    def get_active_turn(self, device_id: str) -> ActiveL2Turn | None:
        """Return the currently tracked L2 turn for device_id, or None."""
        return self._active_turns.get(device_id)

    def is_recording_audio(self, device_id: str) -> bool:
        """Return True if device_id currently has an open uplink voice buffer."""
        return device_id in self._uplink_streams

    def get_device_tools(self, device_id: str) -> list[MCPToolSpec]:
        """Resolve capability- and driving-mode-filtered MCP tools for `device_id`."""
        session = self.ws_manager.get_session(device_id)
        if session is None:
            return []
        return self.mcp_registry.filter_for_device(
            session.profile,
            session.capabilities,
            driving_mode=self.state_machine.driving_mode,
        )

    @staticmethod
    def _close_codec_safely(codec: AudioCodecImpl | None) -> None:
        """Close an AudioCodec instance (releasing native libopus handles) without raising."""
        if codec is None:
            return
        try:
            codec.close()
        except Exception:
            logger.exception("Error closing audio codec instance")

    def _pop_and_close_uplink(self, device_id: str) -> ActiveUplinkAudio | None:
        """Remove and close any open uplink audio stream for `device_id`."""
        uplink = self._uplink_streams.pop(device_id, None)
        if uplink is not None:
            self._close_codec_safely(uplink.codec)
        return uplink

    def _get_device_lock(self, device_id: str) -> asyncio.Lock:
        lock = self._device_locks.get(device_id)
        if lock is None:
            lock = asyncio.Lock()
            self._device_locks[device_id] = lock
        return lock

    def _allocate_turn_id(self) -> str:
        active_ids = {t.turn_id for t in self._active_turns.values()}
        for _ in range(16):
            candidate = generate_turn_id()
            if candidate not in active_ids:
                return candidate
        return generate_turn_id()

    def _should_enable_tts(
        self,
        device_id: str,
        *,
        triggered_by_voice: bool = False,
    ) -> tuple[bool, AudioCodec, Literal[20, 60]]:
        """Determine whether downlink streaming TTS is enabled, plus output codec & frame_ms."""
        if self.tts_adapter is None:
            return False, AudioCodec.PCM_16K, 20
        if self.state_machine.snapshot().dnd_mode and not triggered_by_voice:
            return False, AudioCodec.PCM_16K, 20
        session = self.ws_manager.get_session(device_id)
        if session is None:
            return False, AudioCodec.PCM_16K, 20
        out_codec = session.negotiated_audio.audio_out
        if out_codec == AudioCodec.NONE:
            return False, AudioCodec.NONE, session.negotiated_audio.frame_ms
        if not is_codec_supported(out_codec, opus_enabled=self.settings.opus_enabled):
            logger.warning(
                "Negotiated audio_out=%s for device=%s is unavailable; falling back to pcm_16k",
                out_codec.value,
                device_id,
            )
            out_codec = AudioCodec.PCM_16K
        return True, out_codec, session.negotiated_audio.frame_ms

    # ------------------------------------------------------------------
    # Session Lifecycle Hooks (called by main.py /ws/pet)
    # ------------------------------------------------------------------

    async def on_device_connected(self, session: DeviceSession) -> None:
        """Handle post-registration setup, vehicle driving activation, and multi-device sync."""
        # Clear any leftover uplink buffer and cancel any leftover L2 turn from a replaced session.
        self._pop_and_close_uplink(session.device_id)
        if session.device_id in self._active_turns:
            await self._cancel_device_turn(
                session.device_id,
                reason="session_replaced",
                emit_terminal=False,
            )

        # P2/P3 connect activation (protocol.md §6.1, roadmap.md §4.1):
        # vehicle_esp32 with driving_mode_capable=True activates driving_mode.
        if session.is_vehicle_driving_active:
            await self.state_machine.set_driving_mode(True, notify=False)
        elif self.state_machine.driving_mode and not self.ws_manager.has_active_vehicle_device:
            await self.state_machine.set_driving_mode(False, notify=False)

        # Notify OTHER already-connected devices of updated online_devices / active_device_id /
        # driving_mode (the newly connected device already received them in hello_ack.state).
        other_ids = [
            dev_id
            for dev_id in self.ws_manager.connected_device_ids
            if dev_id != session.device_id
        ]
        if other_ids:
            snap = self.state_machine.snapshot()
            sync_frame = StateSyncFrame.from_snapshot(snap)
            await asyncio.gather(
                *(self.ws_manager.send_json(dev_id, sync_frame) for dev_id in other_ids),
                return_exceptions=True,
            )

    async def on_device_disconnected(self, session: DeviceSession) -> None:
        """Clean up active turns & uplink buffers on disconnect, update driving mode & sync."""
        self._pop_and_close_uplink(session.device_id)
        self._uplink_generation.pop(session.device_id, None)
        await self._cancel_device_turn(
            session.device_id,
            reason="client_disconnected",
            emit_terminal=False,
        )
        self._device_locks.pop(session.device_id, None)

        if self.state_machine.driving_mode and not self.ws_manager.has_active_vehicle_device:
            # set_driving_mode(False) notifies all remaining connected devices via on_state_change.
            await self.state_machine.set_driving_mode(False, notify=True)
            return

        if self.ws_manager.online_count > 0:
            await self.ws_manager.broadcast_state(self.state_machine.snapshot())

    # ------------------------------------------------------------------
    # Event Routing (L1 Reflex vs. L2 Cognitive Streaming)
    # ------------------------------------------------------------------

    async def handle_event(
        self,
        device_id: str,
        event: EventFrame,
    ) -> ReflexResult | str | None:
        """Route an incoming EventFrame to L1 ReflexEngine or L2 LLM streaming pipeline.

        Returns:
            - `ReflexResult` for L1 reflex events.
            - Allocated `turn_id` (`str`) for L2 `text_input` events.
            - `None` if rejected due to invalid payload.
        """
        if is_reflex_event(event.name):
            return await self._handle_l1_event(device_id, event)

        if event.name == EventName.TEXT_INPUT:
            return await self._handle_text_input(device_id, event)

        await self.ws_manager.send_error(
            device_id,
            ErrorCode.INVALID_FRAME,
            f"Unsupported event name: {event.name}",
            recoverable=True,
        )
        return None

    async def _handle_l1_event(self, device_id: str, event: EventFrame) -> ReflexResult:
        """Execute an L1 fast reflex rule (<100ms, 0 LLM calls) without blocking active L2."""
        t0 = time.monotonic()
        reactivated_driving = False

        if event.name == EventName.VEHICLE_IGNITION_OFF:
            # Per protocol.md §3.4/§3.5 & architecture.md §3.1: cancel active L2 BEFORE sleepy.
            await self._cancel_all_active_turns(
                reason="vehicle_ignition_off",
                emit_terminal=True,
            )
            self.ws_manager.touch_heartbeat(device_id)
            self.ws_manager.clear_all_driving_active()
        else:
            # P3 driving reactivation hook (protocol.md §6.1): already-connected vehicle_esp32
            # reporting imu_6axis shake re-enters driving_mode and reclaims active priority.
            if event.name == EventName.SHAKE and event.source == "imu_6axis":
                session = self.ws_manager.get_session(device_id)
                if (
                    session is not None
                    and session.profile == DeviceProfile.VEHICLE_ESP32
                    and session.capabilities.driving_mode_capable
                ):
                    if not session.driving_active or self.ws_manager.active_device_id != device_id:
                        self.ws_manager.set_device_driving_active(device_id, True)
                        reactivated_driving = True
                    if not self.state_machine.driving_mode:
                        await self.state_machine.set_driving_mode(True, notify=False)
                        reactivated_driving = True

            promote = event.name in _ACTIVE_PROMOTING_EVENTS
            self.ws_manager.touch_event(device_id, promote_active=promote)

        result = await self.reflex_engine.handle_event(event)
        if result.suppressed_by_cooldown:
            if event.name == EventName.VEHICLE_IGNITION_OFF and self.state_machine.driving_mode:
                # Ensure driving_mode exit and active_device_id handover never desync on cooldown.
                await self.state_machine.set_driving_mode(False, notify=True)
            elif reactivated_driving:
                await self.ws_manager.broadcast_state(self.state_machine.snapshot())
            return result

        if result.cancel_active_l2:
            await self._cancel_all_active_turns(
                reason=event.name.value,
                emit_terminal=True,
            )

        if result.intent is not None:
            await self.ws_manager.send_json(device_id, result.intent)

        elapsed_ms = (time.monotonic() - t0) * 1000.0
        logger.debug(
            "[l1_reflex] event=%s device=%s turn_id=%s elapsed_ms=%.2f",
            event.name.value,
            device_id,
            result.intent.turn_id if result.intent is not None else "none",
            elapsed_ms,
        )
        return result

    async def _handle_text_input(self, device_id: str, event: EventFrame) -> str | None:
        """Handle L2 text_input: supersede active turn, emit thinking <50ms, start LLM task."""
        user_text = (event.payload.text or "").strip()
        if not user_text:
            await self.ws_manager.send_error(
                device_id,
                ErrorCode.INVALID_FRAME,
                "text_input event requires non-empty payload.text",
                recoverable=True,
            )
            return None

        self.ws_manager.touch_event(device_id, promote_active=True)
        return await self._start_l2_turn(
            device_id,
            user_text,
            asr_ms=None,
            turn_started_at=None,
            clear_uplink=True,
            triggered_by_voice=False,
        )

    async def _start_l2_turn(
        self,
        device_id: str,
        user_text: str,
        *,
        asr_ms: float | None = None,
        turn_started_at: float | None = None,
        expected_uplink_gen: int | None = None,
        clear_uplink: bool = False,
        triggered_by_voice: bool = False,
    ) -> str | None:
        """Atomically supersede any active L2 turn, emit seq=0 thinking, and launch L2 task."""
        device_lock = self._get_device_lock(device_id)
        async with device_lock:
            if self.ws_manager.get_session(device_id) is None:
                return None

            if (
                expected_uplink_gen is not None
                and self._uplink_generation.get(device_id) != expected_uplink_gen
            ):
                # A newer audio_start superseded this in-flight ASR transcript.
                return None

            if clear_uplink:
                self._pop_and_close_uplink(device_id)

            # Implicitly cancel any in-flight L2 turn on this device first;
            # if the previous turn already emitted is_final=True and is just finishing
            # its brief post-turn DB/state persistence, await it so Turn 2 sees consistent state.
            prev_turn = self._active_turns.get(device_id)
            if prev_turn is not None:
                if prev_turn.finalized:
                    if prev_turn.task is not None and not prev_turn.task.done():
                        try:
                            await prev_turn.task
                        except (asyncio.CancelledError, Exception):
                            pass
                    if self._active_turns.get(device_id) is prev_turn:
                        self._active_turns.pop(device_id, None)
                else:
                    await self._cancel_turn_unlocked(
                        device_id,
                        reason="superseded",
                        emit_terminal=True,
                    )

            turn_id = self._allocate_turn_id()
            l2_started_at = time.monotonic()
            started_at = turn_started_at if turn_started_at is not None else l2_started_at
            tts_enabled, audio_out_codec, frame_ms = self._should_enable_tts(
                device_id,
                triggered_by_voice=triggered_by_voice,
            )

            # 0ms-class latency masking: emit seq=0 thinking intent BEFORE any DB/LLM work.
            thinking_frame = IntentFrame(
                turn_id=turn_id,
                seq=0,
                source_layer=SourceLayer.L2,
                emotion=Emotion.THINKING,
                action=Action.NONE,
                speech_text="",
                is_final=False,
                aborted=False,
            )
            await self.ws_manager.send_json(device_id, thinking_frame)

            turn = ActiveL2Turn(
                turn_id=turn_id,
                device_id=device_id,
                user_text=user_text,
                started_at=started_at,
                l2_started_at=l2_started_at,
                asr_ms=asr_ms,
                tts_enabled=tts_enabled,
                audio_out_codec=audio_out_codec,
                frame_ms=frame_ms,
                next_seq=1,
            )
            self._active_turns[device_id] = turn
            turn.task = asyncio.create_task(
                self._run_l2_turn(turn),
                name=f"pet-l2-turn-{turn_id}",
            )
            return turn_id

    # ------------------------------------------------------------------
    # L2 Streaming Cognitive & Concurrent TTS Tasks
    # ------------------------------------------------------------------

    def _log_turn_metrics(self, turn: ActiveL2Turn, *, aborted: bool) -> None:
        """Emit one structured INFO telemetry line per L2 turn (roadmap.md §3.1)."""
        if turn.metrics_logged:
            return
        turn.metrics_logged = True
        e2e_total_ms = (time.monotonic() - turn.started_at) * 1000.0
        asr_ms = turn.asr_ms if turn.asr_ms is not None else 0.0
        llm_first_ms = (
            turn.llm_first_token_ms if turn.llm_first_token_ms is not None else -1.0
        )
        tts_first_ms = (
            turn.tts_first_chunk_ms if turn.tts_first_chunk_ms is not None else -1.0
        )
        e2e_first_audio_ms = (
            turn.e2e_first_audio_ms if turn.e2e_first_audio_ms is not None else -1.0
        )
        logger.info(
            "[turn_metrics] turn_id=%s asr_ms=%.1f llm_first_token_ms=%.1f "
            "tts_first_chunk_ms=%.1f e2e_first_audio_ms=%.1f e2e_total_ms=%.1f aborted=%s",
            turn.turn_id,
            asr_ms,
            llm_first_ms,
            tts_first_ms,
            e2e_first_audio_ms,
            e2e_total_ms,
            "true" if aborted else "false",
        )

    async def _send_turn_intent(
        self,
        turn: ActiveL2Turn,
        *,
        emotion: Emotion,
        action: Action,
        speech_text: str,
        is_final: bool,
        aborted: bool = False,
    ) -> bool:
        """Send an IntentFrame for `turn` under send_guard_lock to prevent post-abort leaks."""
        async with turn.send_guard_lock:
            if turn.finalized:
                return False
            if not aborted and turn.cancel_event.is_set():
                return False

            seq = turn.next_seq
            turn.next_seq += 1
            if is_final:
                turn.finalized = True

            frame = IntentFrame(
                turn_id=turn.turn_id,
                seq=seq,
                source_layer=SourceLayer.L2,
                emotion=emotion,
                action=action,
                speech_text=speech_text,
                is_final=is_final,
                aborted=aborted,
            )
            return await self.ws_manager.send_json(turn.device_id, frame)

    async def _send_turn_audio_chunk(self, turn: ActiveL2Turn, wire_chunk: bytes) -> bool:
        """Send audio_start (once) and a Binary audio packet atomically under send_guard_lock."""
        async with turn.send_guard_lock:
            if turn.finalized or turn.cancel_event.is_set():
                return False

            if not turn.audio_started:
                turn.audio_started = True
                start_frame = AudioStartFrame(
                    turn_id=turn.turn_id,
                    codec=turn.audio_out_codec,
                    sample_rate=AUDIO_SAMPLE_RATE,
                    channels=AUDIO_CHANNELS,
                    frame_ms=turn.frame_ms,
                )
                sent_start = await self.ws_manager.send_json(turn.device_id, start_frame)
                if not sent_start:
                    return False

            if turn.tts_first_chunk_ms is None:
                now = time.monotonic()
                if turn.tts_first_sentence_enqueued_at is not None:
                    turn.tts_first_chunk_ms = (
                        now - turn.tts_first_sentence_enqueued_at
                    ) * 1000.0
                else:
                    turn.tts_first_chunk_ms = 0.0
                turn.e2e_first_audio_ms = (now - turn.started_at) * 1000.0

            return await self.ws_manager.send_bytes(turn.device_id, wire_chunk)

    async def _send_turn_audio_end(
        self,
        turn: ActiveL2Turn,
        *,
        reason: AudioEndReason,
    ) -> bool:
        """Send AudioEndFrame once if audio_start was emitted for this turn."""
        async with turn.send_guard_lock:
            if turn.finalized or not turn.audio_started or turn.audio_ended:
                return False
            if reason == AudioEndReason.COMPLETED and turn.cancel_event.is_set():
                return False
            turn.audio_ended = True
            end_frame = AudioEndFrame(turn_id=turn.turn_id, reason=reason)
            return await self.ws_manager.send_json(turn.device_id, end_frame)

    async def _handle_tts_error(self, turn: ActiveL2Turn, message: str) -> None:
        """Emit recoverable TTS_ERROR + audio_end(error) without interrupting text IntentFrames."""
        async with turn.send_guard_lock:
            if turn.finalized or turn.cancel_event.is_set():
                return
            await self.ws_manager.send_error(
                turn.device_id,
                ErrorCode.TTS_ERROR,
                message,
                turn_id=turn.turn_id,
                recoverable=True,
            )
            if turn.audio_started and not turn.audio_ended:
                turn.audio_ended = True
                await self.ws_manager.send_json(
                    turn.device_id,
                    AudioEndFrame(turn_id=turn.turn_id, reason=AudioEndReason.ERROR),
                )

    async def _run_tts_consumer(
        self,
        turn: ActiveL2Turn,
        sentence_queue: asyncio.Queue[str | None],
    ) -> None:
        """Concurrently synthesize queued sentences and encode via negotiated output codec."""
        assert self.tts_adapter is not None
        tts_stream: AsyncIterator[bytes] | None = None
        out_codec: AudioCodecImpl | None = None
        expected_pcm_bytes: int = 0
        try:
            while True:
                if turn.cancel_event.is_set():
                    raise asyncio.CancelledError

                sentence = await sentence_queue.get()
                if sentence is None:
                    break

                cleaned = sentence.strip()
                if not cleaned:
                    continue

                if turn.tts_first_sentence_enqueued_at is None:
                    turn.tts_first_sentence_enqueued_at = time.monotonic()

                tts_stream = self.tts_adapter.synthesize_stream(
                    cleaned,
                    frame_ms=turn.frame_ms,
                )
                async for pcm_chunk in tts_stream:
                    if turn.cancel_event.is_set():
                        raise asyncio.CancelledError
                    if not pcm_chunk:
                        continue

                    if out_codec is None:
                        out_codec = get_audio_codec(
                            turn.audio_out_codec,
                            frame_ms=turn.frame_ms,
                            opus_enabled=self.settings.opus_enabled,
                        )
                        expected_pcm_bytes = out_codec.frame_bytes(turn.frame_ms)

                    if out_codec.codec_name == AudioCodec.PCM_16K:
                        wire_packets = [out_codec.encode_from_pcm16k(pcm_chunk)]
                    elif len(pcm_chunk) == expected_pcm_bytes:
                        wire_packets = [out_codec.encode_from_pcm16k(pcm_chunk)]
                    else:
                        wire_packets = out_codec.encode_pcm_stream(
                            pcm_chunk,
                            frame_ms=turn.frame_ms,
                            pad_last=True,
                        )

                    for wire_pkt in wire_packets:
                        if turn.cancel_event.is_set():
                            raise asyncio.CancelledError
                        sent = await self._send_turn_audio_chunk(turn, wire_pkt)
                        if not sent:
                            return
                tts_stream = None

            await self._send_turn_audio_end(turn, reason=AudioEndReason.COMPLETED)
        except asyncio.CancelledError:
            raise
        except TTSError as exc:
            logger.warning(
                "TTSError during turn=%s device=%s: %s",
                turn.turn_id,
                turn.device_id,
                exc,
            )
            await self._handle_tts_error(turn, str(exc) or "TTS synthesis failed")
        except Exception as exc:
            logger.exception(
                "Unexpected TTS error during turn=%s device=%s",
                turn.turn_id,
                turn.device_id,
            )
            await self._handle_tts_error(turn, f"Unexpected TTS error: {exc}")
        finally:
            if tts_stream is not None and hasattr(tts_stream, "aclose"):
                try:
                    await tts_stream.aclose()
                except Exception:
                    pass
            self._close_codec_safely(out_codec)

    async def _enqueue_tts_sentences(
        self,
        turn: ActiveL2Turn,
        sentence_queue: asyncio.Queue[str | None] | None,
        sentences: list[str],
    ) -> None:
        """Push StreamParser sentence chunks into the concurrent TTS queue."""
        if sentence_queue is None or not sentences:
            return
        for sentence in sentences:
            if turn.cancel_event.is_set():
                return
            cleaned = sentence.strip()
            if not cleaned:
                continue
            if turn.tts_first_sentence_enqueued_at is None:
                turn.tts_first_sentence_enqueued_at = time.monotonic()
            await sentence_queue.put(cleaned)

    async def _emit_parse_output(
        self,
        turn: ActiveL2Turn,
        out: ParseOutput,
        sentence_queue: asyncio.Queue[str | None] | None = None,
    ) -> None:
        """Translate a StreamParser ParseOutput into delta IntentFrames and TTS queue items."""
        if out.prefix is not None:
            turn.resolved_emotion = out.prefix.emotion
            turn.resolved_action = out.prefix.action
            turn.prefix_emitted = True
            delta = out.text_delta
            if delta:
                turn.accumulated_text_parts.append(delta)
                turn.has_emitted_body_text = True
            # seq=1 carries parsed emotion + one-shot action + initial body delta (protocol.md §3.5)
            await self._send_turn_intent(
                turn,
                emotion=out.prefix.emotion,
                action=out.prefix.action,
                speech_text=delta,
                is_final=False,
            )
            await self._enqueue_tts_sentences(turn, sentence_queue, out.sentences)
            return

        if out.text_delta:
            delta = out.text_delta
            turn.accumulated_text_parts.append(delta)
            turn.has_emitted_body_text = True
            # seq>=2 MUST set action="none" to avoid re-triggering animations (protocol.md §3.5)
            await self._send_turn_intent(
                turn,
                emotion=turn.resolved_emotion or Emotion.IDLE,
                action=Action.NONE,
                speech_text=delta,
                is_final=False,
            )

        await self._enqueue_tts_sentences(turn, sentence_queue, out.sentences)

    async def _build_llm_context(
        self,
        device_id: str,
        user_text: str,
    ) -> tuple[list[dict[str, str]], list[dict[str, Any]]]:
        """Assemble LLM messages (driving policy + MCP tools) and OpenAI tool schemas."""
        history = await self.memory_manager.get_sliding_window()
        recalled = await self.memory_manager.recall_memories(
            user_text,
            top_k=self.settings.memory_top_k,
        )
        state_snapshot = self.state_machine.snapshot()
        is_driving = state_snapshot.driving_mode

        available_tools: list[MCPToolSpec] = []
        openai_tools: list[dict[str, Any]] = []
        session = self.ws_manager.get_session(device_id)
        if session is not None:
            available_tools = self.mcp_registry.filter_for_device(
                session.profile,
                session.capabilities,
                driving_mode=is_driving,
            )
            openai_tools = [
                self.mcp_registry.to_openai_tool_schema(tool) for tool in available_tools
            ]

        system_prompt = build_system_prompt(
            state_snapshot,
            recalled_memories=recalled,
            available_tools=available_tools,
        )
        messages: list[dict[str, str]] = [{"role": "system", "content": system_prompt}]
        messages.extend(msg.to_llm_message() for msg in history)
        messages.append({"role": "user", "content": user_text})
        return messages, openai_tools

    async def _build_llm_messages(
        self,
        user_text: str,
        *,
        device_id: str | None = None,
    ) -> list[dict[str, str]]:
        """Load cross-device sliding window & Top-K recalled memories and assemble LLM messages."""
        target_device = device_id or self.ws_manager.active_device_id or ""
        messages, _ = await self._build_llm_context(target_device, user_text)
        return messages

    def _schedule_memory_extraction(self, user_text: str, assistant_text: str) -> None:
        """Launch async long-term memory extraction tracked in `_bg_tasks` for clean shutdown."""
        if not user_text.strip():
            return

        async def _extract() -> None:
            try:
                await self.memory_manager.extract_and_store_async(
                    user_text,
                    assistant_text,
                    llm_adapter=self.llm_adapter,
                    extractor_mode=self.settings.memory_extractor_mode,
                )
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Background long-term memory extraction failed")

        task = asyncio.create_task(_extract(), name="pet-memory-extract")
        self._bg_tasks.add(task)
        task.add_done_callback(self._bg_tasks.discard)

    async def drain_background_tasks(self, timeout: float | None = 5.0) -> None:
        """Await finalizing L2 turns and scheduled background tasks for deterministic tests."""
        deadline = (time.monotonic() + timeout) if timeout is not None else None
        while True:
            finalizing_turns = [
                turn.task
                for turn in list(self._active_turns.values())
                if turn.finalized and turn.task is not None and not turn.task.done()
            ]
            bg_tasks = [task for task in list(self._bg_tasks) if not task.done()]
            pending = finalizing_turns + bg_tasks
            if not pending:
                return
            if deadline is not None:
                remaining = max(0.01, deadline - time.monotonic())
                await asyncio.wait_for(
                    asyncio.gather(*pending, return_exceptions=True),
                    timeout=remaining,
                )
            else:
                await asyncio.gather(*pending, return_exceptions=True)

    async def _cancel_turn_tts_task(self, turn: ActiveL2Turn) -> None:
        """Cancel and await `turn.tts_task` cleanly with zero leaks."""
        tts_task = turn.tts_task
        if tts_task is None:
            return
        if not tts_task.done():
            tts_task.cancel()
        try:
            await tts_task
        except asyncio.CancelledError:
            pass
        except Exception:
            logger.exception("Error awaiting cancelled TTS task turn=%s", turn.turn_id)

    async def _run_l2_turn(self, turn: ActiveL2Turn) -> None:
        """Execute streaming LLM generation, concurrent TTS, error fallback, and persistence."""
        parser = self._stream_parser_factory()
        stream_iter: Any = None
        pending_next_task: asyncio.Task[str] | None = None
        sentence_queue: asyncio.Queue[str | None] | None = None

        try:
            messages, openai_tools = await self._build_llm_context(
                turn.device_id,
                turn.user_text,
            )
            if turn.cancel_event.is_set():
                raise asyncio.CancelledError

            if turn.tts_enabled and self.tts_adapter is not None:
                sentence_queue = asyncio.Queue()
                turn.tts_task = asyncio.create_task(
                    self._run_tts_consumer(turn, sentence_queue),
                    name=f"pet-l2-tts-{turn.turn_id}",
                )

            if openai_tools and _llm_supports_tools_kwarg(self.llm_adapter):
                stream_iter = self.llm_adapter.stream_chat(
                    messages,
                    tools=openai_tools,
                ).__aiter__()
            else:
                stream_iter = self.llm_adapter.stream_chat(messages).__aiter__()
            got_first_token = False

            while True:
                if turn.cancel_event.is_set():
                    raise asyncio.CancelledError

                if pending_next_task is None:
                    pending_next_task = asyncio.create_task(
                        stream_iter.__anext__(),
                        name=f"pet-l2-next-{turn.turn_id}",
                    )

                wait_timeout = (
                    self._prefix_timeout_sec
                    if (got_first_token and parser.state == ParserState.PARSING_PREFIX)
                    else self.settings.llm_timeout_sec
                )
                done, _ = await asyncio.wait(
                    {pending_next_task},
                    timeout=wait_timeout,
                )

                if not done:
                    if got_first_token and parser.state == ParserState.PARSING_PREFIX:
                        timeout_out = parser.check_timeout()
                        await self._emit_parse_output(turn, timeout_out, sentence_queue)
                        continue
                    pending_next_task.cancel()
                    try:
                        await pending_next_task
                    except (asyncio.CancelledError, StopAsyncIteration, Exception):
                        pass
                    pending_next_task = None
                    raise LLMError(
                        f"LLM stream timed out after {self.settings.llm_timeout_sec:g}s"
                    )

                completed_task = pending_next_task
                pending_next_task = None
                try:
                    token = completed_task.result()
                except StopAsyncIteration:
                    break

                if not got_first_token:
                    got_first_token = True
                    turn.llm_first_token_ms = (time.monotonic() - turn.l2_started_at) * 1000.0

                out = parser.feed(token)
                await self._emit_parse_output(turn, out, sentence_queue)

            flush_out = parser.flush()
            await self._emit_parse_output(turn, flush_out, sentence_queue)

            if turn.cancel_event.is_set():
                raise asyncio.CancelledError

            # Signal end-of-sentences and wait for concurrent TTS consumer to drain & emit audio_end
            # BEFORE emitting turn-level terminal intent(is_final=True) (architecture.md §3.2).
            if sentence_queue is not None and turn.tts_task is not None:
                await sentence_queue.put(None)
                await turn.tts_task

            if turn.cancel_event.is_set():
                raise asyncio.CancelledError

            final_emotion = turn.resolved_emotion or parser.emotion
            sent_final = await self._send_turn_intent(
                turn,
                emotion=final_emotion,
                action=Action.NONE,
                speech_text="",
                is_final=True,
                aborted=False,
            )
            if not sent_final:
                return

            assistant_text = "".join(turn.accumulated_text_parts).strip()
            await self.memory_manager.save_conversation_turn(
                turn_id=turn.turn_id,
                device_id=turn.device_id,
                user_text=turn.user_text,
                assistant_text=assistant_text,
                assistant_emotion=final_emotion,
                interrupted=False,
            )
            await self.state_machine.apply_l2_turn_complete(
                emotion=final_emotion,
                notify=True,
            )
            self._schedule_memory_extraction(turn.user_text, assistant_text)
            self._log_turn_metrics(turn, aborted=False)

        except asyncio.CancelledError:
            raise
        except LLMError as exc:
            logger.warning(
                "LLMError during turn=%s device=%s (has_body=%s): %s",
                turn.turn_id,
                turn.device_id,
                turn.has_emitted_body_text,
                exc,
            )
            await self._cancel_turn_tts_task(turn)
            await self._handle_turn_error(
                turn,
                code=ErrorCode.LLM_ERROR,
                message=str(exc) or "Upstream LLM request failed",
            )
        except Exception as exc:
            logger.exception(
                "Unexpected error during L2 turn=%s device=%s",
                turn.turn_id,
                turn.device_id,
            )
            await self._cancel_turn_tts_task(turn)
            await self._handle_turn_error(
                turn,
                code=ErrorCode.INTERNAL_ERROR,
                message=f"Unexpected L2 error: {exc}",
            )
        finally:
            if pending_next_task is not None and not pending_next_task.done():
                pending_next_task.cancel()
                try:
                    await pending_next_task
                except (asyncio.CancelledError, StopAsyncIteration, Exception):
                    pass
            if turn.tts_task is not None and not turn.tts_task.done():
                turn.tts_task.cancel()
                try:
                    await turn.tts_task
                except (asyncio.CancelledError, Exception):
                    pass
            if stream_iter is not None and hasattr(stream_iter, "aclose"):
                try:
                    await stream_iter.aclose()
                except Exception:
                    pass
            if self._active_turns.get(turn.device_id) is turn:
                self._active_turns.pop(turn.device_id, None)

    async def _handle_turn_error(
        self,
        turn: ActiveL2Turn,
        *,
        code: ErrorCode,
        message: str,
    ) -> None:
        """Handle pre-body vs mid-stream LLM errors strictly per protocol.md §5.2."""
        if turn.cancel_event.is_set():
            return

        async with turn.send_guard_lock:
            if turn.finalized or turn.cancel_event.is_set():
                return

            await self.ws_manager.send_error(
                turn.device_id,
                code,
                message,
                turn_id=turn.turn_id,
                recoverable=True,
            )

            seq = turn.next_seq
            turn.next_seq += 1
            turn.finalized = True

            if turn.has_emitted_body_text:
                # Mid-stream failure: never append error prose onto partial spoken text.
                if turn.audio_started and not turn.audio_ended:
                    turn.audio_ended = True
                    await self.ws_manager.send_json(
                        turn.device_id,
                        AudioEndFrame(turn_id=turn.turn_id, reason=AudioEndReason.ERROR),
                    )
                fallback_frame = IntentFrame(
                    turn_id=turn.turn_id,
                    seq=seq,
                    source_layer=SourceLayer.L2,
                    emotion=Emotion.DIZZY,
                    action=Action.NONE,
                    speech_text="",
                    is_final=True,
                    aborted=True,
                )
            else:
                # Pre-body failure: friendly fallback so client never stalls in thinking.
                fallback_frame = IntentFrame(
                    turn_id=turn.turn_id,
                    seq=seq,
                    source_layer=SourceLayer.L2,
                    emotion=Emotion.DIZZY,
                    action=Action.SHAKE_HEAD,
                    speech_text=LLM_PRE_BODY_FALLBACK_TEXT,
                    is_final=True,
                    aborted=False,
                )

            await self.ws_manager.send_json(turn.device_id, fallback_frame)

        # Persist partial text with [interrupted] marker if body had already streamed.
        if turn.has_emitted_body_text:
            partial_text = "".join(turn.accumulated_text_parts).strip()
            if partial_text:
                await self.memory_manager.save_conversation_turn(
                    turn_id=turn.turn_id,
                    device_id=turn.device_id,
                    user_text=turn.user_text,
                    assistant_text=partial_text,
                    assistant_emotion=turn.resolved_emotion or Emotion.IDLE,
                    interrupted=True,
                )

        self._log_turn_metrics(turn, aborted=True)

    # ------------------------------------------------------------------
    # Abort & Cancellation (protocol.md §3.6 & architecture.md §4)
    # ------------------------------------------------------------------

    def _resolve_abort_emotion(self, turn: ActiveL2Turn, reason: str) -> Emotion:
        if reason == "user_barge_in":
            return Emotion.LISTENING
        if turn.resolved_emotion is not None and turn.resolved_emotion != Emotion.THINKING:
            return turn.resolved_emotion
        if self.state_machine.current_emotion != Emotion.THINKING:
            return self.state_machine.current_emotion
        return Emotion.IDLE

    async def _cancel_turn_unlocked(
        self,
        device_id: str,
        *,
        target_turn_id: str | None = None,
        reason: str = "user_barge_in",
        emit_terminal: bool = True,
    ) -> tuple[str | None, bool]:
        """Cancel a device's active L2 & TTS tasks cleanly (caller MUST hold device_lock).

        Returns `(resolved_turn_id, cancelled)`.
        """
        turn = self._active_turns.get(device_id)
        if turn is None:
            return target_turn_id, False

        if target_turn_id not in (None, "*") and turn.turn_id != target_turn_id:
            return target_turn_id, False

        if turn.finalized:
            self._active_turns.pop(device_id, None)
            return turn.turn_id, False

        # 1. Signal cancellation & cancel BOTH concurrent TTS and LLM tasks synchronously.
        turn.abort_reason = reason
        turn.cancel_event.set()
        tts_task = turn.tts_task
        task = turn.task
        if tts_task is not None and not tts_task.done():
            tts_task.cancel()
        if task is not None and not task.done():
            task.cancel()

        if tts_task is not None:
            try:
                await tts_task
            except asyncio.CancelledError:
                pass
            except Exception:
                logger.exception("Error awaiting cancelled TTS task turn=%s", turn.turn_id)

        if task is not None:
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:
                logger.exception("Error awaiting cancelled L2 task turn=%s", turn.turn_id)

        if self._active_turns.get(device_id) is turn:
            self._active_turns.pop(device_id, None)

        # 2. Emit deterministic terminal frames under send_guard_lock if not already finalized:
        #    audio_end(aborted) [if audio_started] -> intent(is_final=True, aborted=True).
        cancelled = False
        async with turn.send_guard_lock:
            if not turn.finalized:
                turn.finalized = True
                cancelled = True
                if emit_terminal:
                    if turn.audio_started and not turn.audio_ended:
                        turn.audio_ended = True
                        await self.ws_manager.send_json(
                            device_id,
                            AudioEndFrame(
                                turn_id=turn.turn_id,
                                reason=AudioEndReason.ABORTED,
                            ),
                        )
                    seq = turn.next_seq
                    turn.next_seq += 1
                    terminal_frame = IntentFrame(
                        turn_id=turn.turn_id,
                        seq=seq,
                        source_layer=SourceLayer.L2,
                        emotion=self._resolve_abort_emotion(turn, reason),
                        action=Action.NONE,
                        speech_text="",
                        is_final=True,
                        aborted=True,
                    )
                    await self.ws_manager.send_json(device_id, terminal_frame)

        # 3. Persist partial assistant utterance with [interrupted] marker (skip empty body & LTM).
        if cancelled:
            partial_text = "".join(turn.accumulated_text_parts).strip()
            if partial_text:
                await self.memory_manager.save_conversation_turn(
                    turn_id=turn.turn_id,
                    device_id=turn.device_id,
                    user_text=turn.user_text,
                    assistant_text=partial_text,
                    assistant_emotion=turn.resolved_emotion or Emotion.IDLE,
                    interrupted=True,
                )
            self._log_turn_metrics(turn, aborted=True)

        return turn.turn_id, cancelled

    async def _cancel_device_turn(
        self,
        device_id: str,
        *,
        target_turn_id: str | None = None,
        reason: str = "user_barge_in",
        emit_terminal: bool = True,
    ) -> tuple[str | None, bool]:
        device_lock = self._get_device_lock(device_id)
        async with device_lock:
            return await self._cancel_turn_unlocked(
                device_id,
                target_turn_id=target_turn_id,
                reason=reason,
                emit_terminal=emit_terminal,
            )

    async def _cancel_all_active_turns(
        self,
        *,
        reason: str,
        emit_terminal: bool = True,
    ) -> int:
        """Cancel all active L2 turns across connected devices."""
        device_ids = list(self._active_turns.keys())
        cancelled_count = 0
        for dev_id in device_ids:
            _, cancelled = await self._cancel_device_turn(
                dev_id,
                reason=reason,
                emit_terminal=emit_terminal,
            )
            if cancelled:
                cancelled_count += 1
        return cancelled_count

    async def handle_abort(
        self,
        device_id: str,
        frame: AbortFrame,
    ) -> AbortAckFrame:
        """Handle an incoming AbortFrame deterministically and idempotently (protocol.md §3.6)."""
        self.ws_manager.touch_heartbeat(device_id)
        resolved_turn_id, cancelled = await self._cancel_device_turn(
            device_id,
            target_turn_id=frame.turn_id,
            reason=frame.reason,
            emit_terminal=True,
        )
        ack = AbortAckFrame(
            turn_id=resolved_turn_id,
            cancelled=cancelled,
            reason=frame.reason,
        )
        await self.ws_manager.send_json(device_id, ack)
        return ack

    # ------------------------------------------------------------------
    # P1 Uplink Voice Stream (audio_start -> Binary PCM -> audio_end -> ASR -> L2)
    # ------------------------------------------------------------------

    async def _reset_from_listening(self, device_id: str) -> None:
        """Reset pet state cleanly from listening back to idle (or sleepy if low energy)."""
        reset_emotion = (
            Emotion.SLEEPY
            if self.state_machine.energy < LOW_ENERGY_SLEEPY_THRESHOLD
            else Emotion.IDLE
        )
        await self.state_machine.set_emotion(reset_emotion, notify=True)
        await self.ws_manager.send_json(
            device_id,
            IntentFrame(
                turn_id=self._allocate_turn_id(),
                seq=0,
                source_layer=SourceLayer.SYSTEM,
                emotion=reset_emotion,
                action=Action.NONE,
                speech_text="",
                is_final=True,
                aborted=False,
            ),
        )

    async def handle_audio_start(self, device_id: str, frame: AudioStartFrame) -> None:
        """Validate codec, trigger implicit barge-in, open uplink audio, and set listening."""
        self.ws_manager.touch_heartbeat(device_id)
        if not is_codec_supported(frame.codec, opus_enabled=self.settings.opus_enabled):
            await self.ws_manager.send_error(
                device_id,
                ErrorCode.UNSUPPORTED_CODEC,
                f"Audio codec '{frame.codec.value}' is not enabled on this server; "
                "negotiate 'pcm_16k'",
                turn_id=frame.turn_id,
                recoverable=True,
            )
            return

        try:
            codec_impl = get_audio_codec(
                frame.codec,
                frame_ms=frame.frame_ms,
                opus_enabled=self.settings.opus_enabled,
            )
        except UnsupportedCodecError as exc:
            await self.ws_manager.send_error(
                device_id,
                ErrorCode.UNSUPPORTED_CODEC,
                str(exc),
                turn_id=frame.turn_id,
                recoverable=True,
            )
            return

        codec_stored = False
        try:
            device_lock = self._get_device_lock(device_id)
            async with device_lock:
                session = self.ws_manager.get_session(device_id)
                if session is None:
                    return

                # P3 driving reactivation hook (protocol.md §6.1): already-connected
                # vehicle_esp32 initiating voice re-enters driving_mode & reclaims priority.
                if (
                    session.profile == DeviceProfile.VEHICLE_ESP32
                    and session.capabilities.driving_mode_capable
                ):
                    if not session.driving_active or self.ws_manager.active_device_id != device_id:
                        self.ws_manager.set_device_driving_active(device_id, True)
                    if not self.state_machine.driving_mode:
                        await self.state_machine.set_driving_mode(True, notify=False)

                self.ws_manager.touch_event(device_id, promote_active=True)

                # Implicit barge-in: cancel any active L2/TTS turn first (protocol.md §3.8).
                if device_id in self._active_turns:
                    await self._cancel_turn_unlocked(
                        device_id,
                        reason="user_barge_in",
                        emit_terminal=True,
                    )

                # Close any previous unclosed uplink codec on this device before replacing it.
                self._pop_and_close_uplink(device_id)

                gen = self._uplink_generation.get(device_id, 0) + 1
                self._uplink_generation[device_id] = gen
                self._uplink_streams[device_id] = ActiveUplinkAudio(
                    device_id=device_id,
                    codec_enum=frame.codec,
                    codec=codec_impl,
                    frame_ms=frame.frame_ms,
                    started_at=time.monotonic(),
                    generation=gen,
                )
                codec_stored = True

                await self.state_machine.set_emotion(
                    Emotion.LISTENING,
                    touch_active=True,
                    notify=True,
                )
                listening_intent = IntentFrame(
                    turn_id=self._allocate_turn_id(),
                    seq=0,
                    source_layer=SourceLayer.SYSTEM,
                    emotion=Emotion.LISTENING,
                    action=Action.NONE,
                    speech_text="",
                    is_final=True,
                    aborted=False,
                )
                await self.ws_manager.send_json(device_id, listening_intent)
        finally:
            if not codec_stored:
                self._close_codec_safely(codec_impl)

    async def handle_audio_chunk(self, device_id: str, data: bytes) -> None:
        """Validate binary frame size & codec alignment and append PCM to active uplink buffer."""
        self.ws_manager.touch_heartbeat(device_id)
        if len(data) > MAX_BINARY_FRAME_BYTES:
            await self.ws_manager.send_error(
                device_id,
                ErrorCode.INVALID_FRAME,
                f"Binary audio frame size {len(data)} exceeds limit {MAX_BINARY_FRAME_BYTES} bytes",
                recoverable=True,
            )
            return

        uplink = self._uplink_streams.get(device_id)
        if uplink is None:
            logger.debug(
                "Ignored raw binary audio frame without active audio_start from device=%s bytes=%d",
                device_id,
                len(data),
            )
            return

        if not data:
            return

        try:
            pcm_chunk = uplink.codec.decode_to_pcm16k(data)
        except (ValueError, TypeError, UnsupportedCodecError) as exc:
            await self.ws_manager.send_error(
                device_id,
                ErrorCode.INVALID_FRAME,
                f"Invalid binary audio chunk for codec '{uplink.codec_enum.value}': {exc}",
                recoverable=True,
            )
            return

        max_bytes = self.settings.max_uplink_audio_bytes
        if len(uplink.buffer) + len(pcm_chunk) > max_bytes:
            if not uplink.overflowed:
                uplink.overflowed = True
                await self.ws_manager.send_error(
                    device_id,
                    ErrorCode.INVALID_FRAME,
                    f"Uplink audio buffer exceeded max limit ({max_bytes} bytes)",
                    recoverable=True,
                )
            return

        uplink.buffer.extend(pcm_chunk)

    async def handle_audio_end(self, device_id: str, frame: AudioEndFrame) -> str | None:
        """Finalize uplink PCM capture, run ASR, reset on silence, or launch L2 cognitive turn."""
        self.ws_manager.touch_heartbeat(device_id)
        device_lock = self._get_device_lock(device_id)
        async with device_lock:
            uplink = self._uplink_streams.pop(device_id, None)

        if uplink is None:
            logger.debug(
                "Ignored audio_end without active recording from device=%s reason=%s",
                device_id,
                frame.reason.value,
            )
            return None

        try:
            pcm_bytes = bytes(uplink.buffer)
            uplink_gen = uplink.generation
        finally:
            self._close_codec_safely(uplink.codec)

        if frame.reason == AudioEndReason.ABORTED:
            await self._reset_from_listening(device_id)
            return None

        if self.asr_adapter is None:
            await self.ws_manager.send_error(
                device_id,
                ErrorCode.ASR_ERROR,
                "ASR adapter is not configured on this server",
                turn_id=frame.turn_id,
                recoverable=True,
            )
            await self._reset_from_listening(device_id)
            return None

        t_asr_start = time.monotonic()
        try:
            asr_result = await self.asr_adapter.transcribe_pcm16k(pcm_bytes)
        except asyncio.CancelledError:
            raise
        except (ASRError, ValueError, Exception) as exc:
            logger.warning("ASR transcription failed for device=%s: %s", device_id, exc)
            await self.ws_manager.send_error(
                device_id,
                ErrorCode.ASR_ERROR,
                f"ASR transcription failed: {exc}",
                turn_id=frame.turn_id,
                recoverable=True,
            )
            await self._reset_from_listening(device_id)
            return None

        asr_ms = (time.monotonic() - t_asr_start) * 1000.0

        # If client disconnected or started a newer audio_start while ASR ran, drop stale result.
        if (
            self.ws_manager.get_session(device_id) is None
            or self._uplink_generation.get(device_id) != uplink_gen
        ):
            return None

        transcript = asr_result.text.strip()
        if not transcript:
            logger.info(
                "asr_empty_transcript device=%s duration_ms=%.1f rms=%.1f asr_ms=%.1f",
                device_id,
                asr_result.duration_ms,
                asr_result.rms,
                asr_ms,
            )
            await self._reset_from_listening(device_id)
            return None

        return await self._start_l2_turn(
            device_id,
            transcript,
            asr_ms=asr_ms,
            turn_started_at=t_asr_start,
            expected_uplink_gen=uplink_gen,
            triggered_by_voice=True,
        )

    # ------------------------------------------------------------------
    # Graceful Shutdown
    # ------------------------------------------------------------------

    async def shutdown(self) -> None:
        """Cancel all active L2/TTS turns and background tasks cleanly with zero leaked tasks."""
        for uplink in list(self._uplink_streams.values()):
            self._close_codec_safely(uplink.codec)
        self._uplink_streams.clear()
        self._uplink_generation.clear()

        await self._cancel_all_active_turns(
            reason="server_shutdown",
            emit_terminal=False,
        )

        bg_tasks = list(self._bg_tasks)
        for task in bg_tasks:
            if not task.done():
                task.cancel()
        if bg_tasks:
            await asyncio.gather(*bg_tasks, return_exceptions=True)
        self._bg_tasks.clear()
        self._device_locks.clear()

        for name, adapter in (
            ("LLM", self.llm_adapter),
            ("ASR", self.asr_adapter),
            ("TTS", self.tts_adapter),
        ):
            if adapter is None:
                continue
            try:
                await adapter.aclose()
            except Exception:
                logger.exception(
                    "Error closing %s adapter during orchestrator shutdown",
                    name,
                )


# Convenience alias matching roadmap/brief terminology
PetOrchestrator = Orchestrator
