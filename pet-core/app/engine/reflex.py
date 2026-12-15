"""L1 fast local reflex engine (<100ms, 0 LLM tokens, per-event cooldowns).

Implements all 5 L1 perception event rules verbatim from docs/design/protocol.md §6.2.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable
from dataclasses import dataclass

from app.engine.state_machine import StateMachine
from app.protocol.schemas import (
    Action,
    Emotion,
    EventFrame,
    EventName,
    IntentFrame,
    PetStateSnapshot,
    SourceLayer,
    generate_turn_id,
)

logger = logging.getLogger(__name__)

# Per-rule cooldown durations in seconds (protocol.md §6.2)
REFLEX_COOLDOWNS: dict[str, float] = {
    "pet_head": 1.0,
    "shake": 2.0,
    "vehicle_ignition_off": 5.0,
    "system_idle:enter": 30.0,
    "system_idle:exit": 5.0,
    "dnd_changed:enter": 0.5,
    "dnd_changed:exit": 0.5,
}

_L1_EVENT_NAMES: frozenset[EventName] = frozenset(
    {
        EventName.PET_HEAD,
        EventName.SHAKE,
        EventName.VEHICLE_IGNITION_OFF,
        EventName.SYSTEM_IDLE,
        EventName.DND_CHANGED,
    }
)

_VEHICLE_SHAKE_REASONS: frozenset[str] = frozenset({"hard_brake", "sharp_turn"})

DEFAULT_PET_HEAD_INTENSITY: float = 0.7
DEFAULT_SHAKE_INTENSITY: float = 0.8
DEFAULT_SYSTEM_IDLE_THRESHOLD_SEC: int = 900


def is_reflex_event(name: EventName) -> bool:
    """Return True if the event is handled by the L1 ReflexEngine."""
    return name in _L1_EVENT_NAMES


@dataclass(slots=True)
class ReflexResult:
    """Structured outcome from evaluating an EventFrame in the L1 ReflexEngine."""

    handled: bool
    suppressed_by_cooldown: bool = False
    cancel_active_l2: bool = False
    intent: IntentFrame | None = None
    state_snapshot: PetStateSnapshot | None = None


class ReflexEngine:
    """Deterministic L1 reflex rule evaluator with zero LLM calls and injectable clock."""

    def __init__(
        self,
        state_machine: StateMachine,
        *,
        clock: Callable[[], float] = time.monotonic,
        cooldowns: dict[str, float] | None = None,
    ) -> None:
        self._state_machine = state_machine
        self._clock = clock
        self._cooldown_windows: dict[str, float] = dict(REFLEX_COOLDOWNS)
        if cooldowns is not None:
            self._cooldown_windows.update(cooldowns)
        self._last_triggered: dict[str, float] = {}

    def reset_cooldowns(self) -> None:
        """Clear all recorded cooldown timestamps."""
        self._last_triggered.clear()

    def _check_and_record_cooldown(self, key: str, event_name: EventName) -> bool:
        """Return True if the event is suppressed by an active cooldown window."""
        now = self._clock()
        window = self._cooldown_windows.get(key, 0.0)
        last_ts = self._last_triggered.get(key)
        if last_ts is not None and (now - last_ts) < window:
            logger.debug(
                "reflex_cooldown_suppressed event=%s key=%s elapsed=%.3fs cooldown=%.3fs",
                event_name.value,
                key,
                now - last_ts,
                window,
            )
            return True
        self._last_triggered[key] = now
        return False

    @staticmethod
    def _make_intent(
        turn_id: str,
        *,
        emotion: Emotion,
        action: Action,
        speech_text: str = "",
    ) -> IntentFrame:
        return IntentFrame(
            turn_id=turn_id,
            emotion=emotion,
            action=action,
            speech_text=speech_text,
            is_final=True,
            seq=0,
            source_layer=SourceLayer.L1,
            aborted=False,
        )

    async def handle_event(
        self,
        event: EventFrame,
        *,
        turn_id: str | None = None,
    ) -> ReflexResult:
        """Evaluate an incoming EventFrame against all L1 rules (protocol.md §6.2)."""
        if not is_reflex_event(event.name):
            return ReflexResult(handled=False)

        resolved_turn_id = turn_id or generate_turn_id()

        if event.name == EventName.PET_HEAD:
            return await self._handle_pet_head(event, resolved_turn_id)
        if event.name == EventName.SHAKE:
            return await self._handle_shake(event, resolved_turn_id)
        if event.name == EventName.VEHICLE_IGNITION_OFF:
            return await self._handle_vehicle_ignition_off(resolved_turn_id)
        if event.name == EventName.SYSTEM_IDLE:
            return await self._handle_system_idle(event, resolved_turn_id)
        if event.name == EventName.DND_CHANGED:
            return await self._handle_dnd_changed(event, resolved_turn_id)

        return ReflexResult(handled=False)

    async def _handle_pet_head(self, event: EventFrame, turn_id: str) -> ReflexResult:
        if self._check_and_record_cooldown("pet_head", event.name):
            return ReflexResult(handled=True, suppressed_by_cooldown=True)

        intensity = (
            DEFAULT_PET_HEAD_INTENSITY
            if event.payload.intensity is None
            else event.payload.intensity
        )
        prev_affinity = self._state_machine.affinity
        is_dnd = self._state_machine.dnd_mode

        if intensity < 0.8:
            emotion = (
                Emotion.SHY
                if (prev_affinity >= 80.0 and intensity >= 0.6)
                else Emotion.HAPPY
            )
            action = Action.WIGGLE
            energy_delta = 1.0
            affinity_delta = 1.5
            speech_text = "" if is_dnd else "呼噜噜~"
        else:
            emotion = Emotion.SHY
            action = Action.BOUNCE
            energy_delta = 1.0
            affinity_delta = 2.0
            speech_text = "" if is_dnd else "嘿嘿，轻点摸啦~"

        snap = await self._state_machine.apply_update(
            emotion=emotion,
            energy_delta=energy_delta,
            affinity_delta=affinity_delta,
            touch_active=True,
        )
        return ReflexResult(
            handled=True,
            intent=self._make_intent(
                turn_id,
                emotion=emotion,
                action=action,
                speech_text=speech_text,
            ),
            state_snapshot=snap,
        )

    async def _handle_shake(self, event: EventFrame, turn_id: str) -> ReflexResult:
        if self._check_and_record_cooldown("shake", event.name):
            return ReflexResult(handled=True, suppressed_by_cooldown=True)

        reason = event.payload.reason
        is_vehicle_alert = (
            event.source == "imu_6axis" or reason in _VEHICLE_SHAKE_REASONS
        )
        is_dnd = self._state_machine.dnd_mode

        if is_vehicle_alert:
            # Protocol §6.2 Row 4: vehicle safety alert bypasses DND silence and keeps affinity.
            energy_delta = -2.0
            affinity_delta = 0.0
            speech_text = (
                "弯道有点急，慢一点哦！"
                if reason == "sharp_turn"
                else "急刹啦，注意安全！"
            )
        else:
            # Protocol §6.2 Row 3: normal desktop shake is silenced during DND.
            energy_delta = -3.0
            affinity_delta = -0.5
            speech_text = "" if is_dnd else "呜哇，晃得有点晕！"

        snap = await self._state_machine.apply_update(
            emotion=Emotion.DIZZY,
            energy_delta=energy_delta,
            affinity_delta=affinity_delta,
            touch_active=True,
        )
        return ReflexResult(
            handled=True,
            intent=self._make_intent(
                turn_id,
                emotion=Emotion.DIZZY,
                action=Action.SHAKE_HEAD,
                speech_text=speech_text,
            ),
            state_snapshot=snap,
        )

    async def _handle_vehicle_ignition_off(self, turn_id: str) -> ReflexResult:
        if self._check_and_record_cooldown(
            "vehicle_ignition_off", EventName.VEHICLE_IGNITION_OFF
        ):
            return ReflexResult(handled=True, suppressed_by_cooldown=True)

        is_dnd = self._state_machine.dnd_mode
        speech_text = "" if is_dnd else "熄火啦，辛苦了，我也休息会儿~"

        snap = await self._state_machine.apply_update(
            emotion=Emotion.SLEEPY,
            energy_delta=-2.0,
            driving_mode=False,
            touch_active=False,
        )
        return ReflexResult(
            handled=True,
            cancel_active_l2=True,
            intent=self._make_intent(
                turn_id,
                emotion=Emotion.SLEEPY,
                action=Action.SLEEP_CURL,
                speech_text=speech_text,
            ),
            state_snapshot=snap,
        )

    async def _handle_system_idle(self, event: EventFrame, turn_id: str) -> ReflexResult:
        if event.payload.enabled is not None:
            idle_enabled = event.payload.enabled
        elif event.payload.idle_seconds is not None:
            idle_enabled = event.payload.idle_seconds >= DEFAULT_SYSTEM_IDLE_THRESHOLD_SEC
        else:
            idle_enabled = True

        if idle_enabled:
            if self._check_and_record_cooldown("system_idle:enter", event.name):
                return ReflexResult(handled=True, suppressed_by_cooldown=True)

            snap = await self._state_machine.apply_update(
                emotion=Emotion.SLEEPY,
                energy_delta=5.0,
                touch_active=False,
            )
            return ReflexResult(
                handled=True,
                intent=self._make_intent(
                    turn_id,
                    emotion=Emotion.SLEEPY,
                    action=Action.SLEEP_CURL,
                    speech_text="",
                ),
                state_snapshot=snap,
            )

        # Exiting system idle (enabled=False): protocol.md §6.2 Row 7
        if self._check_and_record_cooldown("system_idle:exit", event.name):
            return ReflexResult(handled=True, suppressed_by_cooldown=True)

        if self._state_machine.current_emotion == Emotion.SLEEPY:
            snap = await self._state_machine.apply_update(
                emotion=Emotion.IDLE,
                touch_active=True,
            )
            return ReflexResult(
                handled=True,
                intent=self._make_intent(
                    turn_id,
                    emotion=Emotion.IDLE,
                    action=Action.NOD,
                    speech_text="",
                ),
                state_snapshot=snap,
            )

        # Non-sleepy wake is a strict no-op: refresh last_active_at only (no intent).
        snap = await self._state_machine.touch_active(notify=False)
        return ReflexResult(
            handled=True,
            intent=None,
            state_snapshot=snap,
        )

    async def _handle_dnd_changed(self, event: EventFrame, turn_id: str) -> ReflexResult:
        enabled = event.payload.enabled
        if enabled is None:
            raise ValueError("dnd_changed event requires boolean payload.enabled")

        cooldown_key = "dnd_changed:enter" if enabled else "dnd_changed:exit"
        if self._check_and_record_cooldown(cooldown_key, event.name):
            return ReflexResult(handled=True, suppressed_by_cooldown=True)

        if enabled:
            target_emotion = (
                Emotion.SLEEPY
                if self._state_machine.current_emotion == Emotion.SLEEPY
                else Emotion.IDLE
            )
        else:
            target_emotion = Emotion.IDLE

        snap = await self._state_machine.set_dnd(enabled, emotion=target_emotion)
        return ReflexResult(
            handled=True,
            intent=self._make_intent(
                turn_id,
                emotion=target_emotion,
                action=Action.NONE,
                speech_text="",
            ),
            state_snapshot=snap,
        )
