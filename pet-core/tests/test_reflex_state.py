"""Unit tests for StateMachine persistence, passive recovery, and L1 ReflexEngine."""

from __future__ import annotations

import ast
import asyncio
import inspect
import time
from datetime import UTC, datetime, timedelta

from app.engine import reflex as reflex_module
from app.engine import state_machine as state_machine_module
from app.engine.reflex import ReflexEngine, is_reflex_event
from app.engine.state_machine import StateMachine
from app.memory.db import Database
from app.memory.manager import MemoryManager
from app.protocol.schemas import (
    Action,
    Emotion,
    EventFrame,
    EventName,
    EventPayload,
    PetStateSnapshot,
    SourceLayer,
)


class FakeMonotonicClock:
    """Deterministic monotonic clock for cooldown tests."""

    def __init__(self, start: float = 100.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class FakeUtcClock:
    """Deterministic UTC clock for passive energy recovery tests."""

    def __init__(self, start: datetime | None = None) -> None:
        self.now = start or datetime(2026, 12, 15, 4, 0, 0, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += timedelta(seconds=seconds)


def _make_event(
    name: EventName,
    *,
    source: str = "debug_panel",
    **payload_kwargs: object,
) -> EventFrame:
    return EventFrame(
        name=name,
        source=source,
        payload=EventPayload(**payload_kwargs),  # type: ignore[arg-type]
    )


def _collect_imported_modules(source: str) -> set[str]:
    tree = ast.parse(source)
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported.add(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module)
    return imported


# ---------------------------------------------------------------------------
# Architectural Decoupling Guard
# ---------------------------------------------------------------------------


def test_state_machine_has_zero_ws_manager_imports() -> None:
    """StateMachine and ReflexEngine must never import gateway/ws_manager."""
    for mod in (state_machine_module, reflex_module):
        imported = _collect_imported_modules(inspect.getsource(mod))
        assert not any("ws_manager" in name or "gateway" in name for name in imported)


# ---------------------------------------------------------------------------
# StateMachine Persistence, Clamping, Callback, Driving Mode & Recovery
# ---------------------------------------------------------------------------


async def test_state_machine_load_persist_clamping_and_callback(db: Database) -> None:
    memory = MemoryManager(db)
    notified: list[PetStateSnapshot] = []

    async def on_change(snap: PetStateSnapshot) -> None:
        notified.append(snap)

    sm = StateMachine(
        memory,
        on_state_change=on_change,
        device_status_provider=lambda: ("pc_main_01", ["pc_main_01", "esp32_desk_01"]),
    )

    initial = await sm.load()
    assert initial.current_emotion == Emotion.IDLE
    assert initial.energy == 100.0
    assert initial.affinity == 50.0
    assert initial.dnd_mode is False
    assert initial.driving_mode is False
    assert initial.active_device_id == "pc_main_01"
    assert initial.online_devices == ["pc_main_01", "esp32_desk_01"]

    # Clamp upper & lower bounds
    snap1 = await sm.apply_update(emotion=Emotion.HAPPY, energy_delta=50.0, affinity_delta=80.0)
    assert snap1.energy == 100.0
    assert snap1.affinity == 100.0
    assert snap1.current_emotion == Emotion.HAPPY
    assert len(notified) == 1

    snap2 = await sm.apply_update(energy_delta=-250.0, affinity_delta=-250.0)
    assert snap2.energy == 0.0
    assert snap2.affinity == 0.0
    assert len(notified) == 2

    # Set DND & runtime driving_mode
    snap3 = await sm.set_dnd(True)
    assert snap3.dnd_mode is True
    snap4 = await sm.set_driving_mode(True)
    assert snap4.driving_mode is True
    assert sm.driving_mode is True

    # Reload into a brand-new StateMachine instance to prove SQLite persistence
    reloaded = StateMachine(MemoryManager(db))
    loaded_snap = await reloaded.load()
    assert loaded_snap.current_emotion == Emotion.HAPPY
    assert loaded_snap.energy == 0.0
    assert loaded_snap.affinity == 0.0
    assert loaded_snap.dnd_mode is True
    # driving_mode is runtime-only per protocol.md §6.1
    assert loaded_snap.driving_mode is False


async def test_state_machine_callback_error_does_not_corrupt_state(db: Database) -> None:
    memory = MemoryManager(db)

    async def failing_callback(_snap: PetStateSnapshot) -> None:
        raise RuntimeError("simulated ws disconnect")

    sm = StateMachine(memory, on_state_change=failing_callback)
    await sm.load()
    snap = await sm.set_emotion(Emotion.SHY)
    assert snap.current_emotion == Emotion.SHY
    persisted = await memory.get_pet_state()
    assert persisted.current_emotion == Emotion.SHY


async def test_state_machine_l2_turn_complete_and_low_energy_sleepy(db: Database) -> None:
    memory = MemoryManager(db)
    sm = StateMachine(memory)
    await sm.load()

    # Normal energy: -1.5 energy, +0.5 affinity, keep L2 emotion
    snap1 = await sm.apply_l2_turn_complete(emotion=Emotion.HAPPY)
    assert snap1.energy == 98.5
    assert snap1.affinity == 50.5
    assert snap1.current_emotion == Emotion.HAPPY

    # Drop near threshold (< 20.0 triggers persisted sleepy per protocol.md §6.3 #4)
    await sm.apply_update(energy=20.5, emotion=Emotion.HAPPY)
    snap2 = await sm.apply_l2_turn_complete(emotion=Emotion.HAPPY)
    assert snap2.energy == 19.0
    assert snap2.current_emotion == Emotion.SLEEPY
    persisted = await memory.get_pet_state()
    assert persisted.current_emotion == Emotion.SLEEPY
    assert persisted.energy == 19.0


async def test_state_machine_passive_recovery_and_background_loop(db: Database) -> None:
    utc_clock = FakeUtcClock()
    memory = MemoryManager(db)
    notified: list[PetStateSnapshot] = []

    async def on_change(snap: PetStateSnapshot) -> None:
        notified.append(snap)

    sm = StateMachine(
        memory,
        on_state_change=on_change,
        recovery_interval_sec=0.02,
        recovery_idle_sec=300.0,
        recovery_energy_step=2.0,
        now_fn=utc_clock,
    )
    await sm.load()
    await sm.apply_update(energy=97.0, touch_active=True, notify=False)

    # Idle < 300s -> no recovery
    utc_clock.advance(299.0)
    assert await sm.run_passive_recovery_once() is False
    assert sm.energy == 97.0
    assert notified == []

    # Idle >= 300s -> +2.0 recovery and broadcast
    utc_clock.advance(1.0)
    assert await sm.run_passive_recovery_once() is True
    assert sm.energy == 99.0
    assert len(notified) == 1
    assert notified[-1].energy == 99.0

    # Background loop recovers remaining +1.0 (clamped at 100.0) and stops cleanly
    await sm.start()
    assert sm.is_running is True
    await asyncio.sleep(0.06)
    await sm.stop()
    assert sm.is_running is False
    assert sm.energy == 100.0
    persisted = await memory.get_pet_state()
    assert persisted.energy == 100.0


# ---------------------------------------------------------------------------
# L1 ReflexEngine: All protocol.md §6.2 Rules, Cooldowns, DND & Latency
# ---------------------------------------------------------------------------


async def test_reflex_pet_head_light_heavy_high_affinity_dnd_and_cooldown(db: Database) -> None:
    clock = FakeMonotonicClock(0.0)  # Starts at 0.0 to guard against falsy timestamp bugs
    sm = StateMachine(MemoryManager(db))
    await sm.load()
    await sm.apply_update(energy=90.0, affinity=50.0, notify=False)
    reflex = ReflexEngine(sm, clock=clock)

    # 1. Default intensity (None -> 0.7 < 0.8), affinity=50 (<80) => happy + wiggle
    t0 = time.perf_counter()
    res1 = await reflex.handle_event(_make_event(EventName.PET_HEAD, source="mouse_click"))
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert elapsed_ms < 100.0
    assert res1.handled is True
    assert res1.suppressed_by_cooldown is False
    assert res1.cancel_active_l2 is False
    assert res1.intent is not None
    assert res1.intent.source_layer == SourceLayer.L1
    assert res1.intent.is_final is True
    assert res1.intent.seq == 0
    assert res1.intent.emotion == Emotion.HAPPY
    assert res1.intent.action == Action.WIGGLE
    assert res1.intent.speech_text == "呼噜噜~"
    assert sm.energy == 91.0
    assert sm.affinity == 51.5

    # 2. Cooldown suppression within 1.0s (no state mutation, no intent)
    clock.advance(0.5)
    suppressed = await reflex.handle_event(_make_event(EventName.PET_HEAD, intensity=0.7))
    assert suppressed.handled is True
    assert suppressed.suppressed_by_cooldown is True
    assert suppressed.intent is None
    assert sm.energy == 91.0
    assert sm.affinity == 51.5

    # 3. After 1.0s cooldown, heavy pet (intensity >= 0.8) => shy + bounce, affinity +2.0
    clock.advance(0.5)
    res2 = await reflex.handle_event(_make_event(EventName.PET_HEAD, intensity=0.85))
    assert res2.intent is not None
    assert res2.intent.emotion == Emotion.SHY
    assert res2.intent.action == Action.BOUNCE
    assert res2.intent.speech_text == "嘿嘿，轻点摸啦~"
    assert sm.energy == 92.0
    assert sm.affinity == 53.5

    # 4. High affinity (>= 80) + intensity >= 0.6 (< 0.8) => shy + wiggle
    await sm.apply_update(affinity=80.0, notify=False)
    clock.advance(1.0)
    res3 = await reflex.handle_event(_make_event(EventName.PET_HEAD, intensity=0.7))
    assert res3.intent is not None
    assert res3.intent.emotion == Emotion.SHY
    assert res3.intent.action == Action.WIGGLE

    # 5. High affinity (>= 80) + gentle intensity < 0.6 => stays happy + wiggle
    clock.advance(1.0)
    res4 = await reflex.handle_event(_make_event(EventName.PET_HEAD, intensity=0.5))
    assert res4.intent is not None
    assert res4.intent.emotion == Emotion.HAPPY
    assert res4.intent.action == Action.WIGGLE

    # 6. During DND: animation still allowed, speech_text silenced to ""
    await sm.set_dnd(True)
    clock.advance(1.0)
    res5 = await reflex.handle_event(_make_event(EventName.PET_HEAD, intensity=0.9))
    assert res5.intent is not None
    assert res5.intent.emotion == Emotion.SHY
    assert res5.intent.action == Action.BOUNCE
    assert res5.intent.speech_text == ""


async def test_reflex_shake_normal_vs_vehicle_and_dnd_bypass(db: Database) -> None:
    clock = FakeMonotonicClock(10.0)
    sm = StateMachine(MemoryManager(db))
    await sm.load()
    reflex = ReflexEngine(sm, clock=clock)

    # 1. Normal desktop shake: energy -3.0, affinity -0.5, dizzy + shake_head
    res_norm = await reflex.handle_event(
        _make_event(EventName.SHAKE, source="debug_panel", intensity=0.8, reason="desktop_shake")
    )
    assert res_norm.intent is not None
    assert res_norm.intent.emotion == Emotion.DIZZY
    assert res_norm.intent.action == Action.SHAKE_HEAD
    assert res_norm.intent.speech_text == "呜哇，晃得有点晕！"
    assert sm.energy == 97.0
    assert sm.affinity == 49.5

    # Cooldown 2.0s suppresses rapid repeat
    clock.advance(1.5)
    res_cd = await reflex.handle_event(_make_event(EventName.SHAKE, source="debug_panel"))
    assert res_cd.suppressed_by_cooldown is True
    assert sm.energy == 97.0

    # 2. Normal shake during DND -> silenced speech_text=""
    await sm.set_dnd(True)
    clock.advance(0.6)
    res_norm_dnd = await reflex.handle_event(_make_event(EventName.SHAKE, source="debug_panel"))
    assert res_norm_dnd.intent is not None
    assert res_norm_dnd.intent.emotion == Emotion.DIZZY
    assert res_norm_dnd.intent.action == Action.SHAKE_HEAD
    assert res_norm_dnd.intent.speech_text == ""
    assert sm.energy == 94.0
    assert sm.affinity == 49.0

    # 3. Vehicle hard_brake during DND -> safety reminder BYPASSES DND, affinity unchanged!
    clock.advance(2.0)
    res_brake = await reflex.handle_event(
        _make_event(EventName.SHAKE, source="debug_panel", intensity=0.9, reason="hard_brake")
    )
    assert res_brake.intent is not None
    assert res_brake.intent.emotion == Emotion.DIZZY
    assert res_brake.intent.action == Action.SHAKE_HEAD
    assert res_brake.intent.speech_text == "急刹啦，注意安全！"
    assert sm.energy == 92.0
    assert sm.affinity == 49.0  # Unchanged!

    # 4. Vehicle sharp_turn via imu_6axis during DND -> distinct safety reminder, affinity unchanged
    clock.advance(2.0)
    res_turn = await reflex.handle_event(
        _make_event(EventName.SHAKE, source="imu_6axis", intensity=0.85, reason="sharp_turn")
    )
    assert res_turn.intent is not None
    assert res_turn.intent.emotion == Emotion.DIZZY
    assert res_turn.intent.action == Action.SHAKE_HEAD
    assert res_turn.intent.speech_text == "弯道有点急，慢一点哦！"
    assert sm.energy == 90.0
    assert sm.affinity == 49.0


async def test_reflex_vehicle_ignition_off_cancels_l2_and_clears_driving_mode(db: Database) -> None:
    clock = FakeMonotonicClock(50.0)
    sm = StateMachine(MemoryManager(db))
    await sm.load()
    await sm.set_driving_mode(True)
    reflex = ReflexEngine(sm, clock=clock)

    res = await reflex.handle_event(
        _make_event(EventName.VEHICLE_IGNITION_OFF, source="can_bus", reason="engine_stop")
    )
    assert res.handled is True
    assert res.cancel_active_l2 is True
    assert res.intent is not None
    assert res.intent.emotion == Emotion.SLEEPY
    assert res.intent.action == Action.SLEEP_CURL
    assert res.intent.speech_text == "熄火啦，辛苦了，我也休息会儿~"
    assert sm.driving_mode is False
    assert sm.energy == 98.0

    # Cooldown 5.0s
    clock.advance(4.9)
    res_cd = await reflex.handle_event(_make_event(EventName.VEHICLE_IGNITION_OFF))
    assert res_cd.suppressed_by_cooldown is True

    # DND silences speech_text while still executing sleepy/sleep_curl & cancel_active_l2
    await sm.set_dnd(True)
    clock.advance(0.2)
    res_dnd = await reflex.handle_event(_make_event(EventName.VEHICLE_IGNITION_OFF))
    assert res_dnd.cancel_active_l2 is True
    assert res_dnd.intent is not None
    assert res_dnd.intent.emotion == Emotion.SLEEPY
    assert res_dnd.intent.action == Action.SLEEP_CURL
    assert res_dnd.intent.speech_text == ""


async def test_reflex_system_idle_enter_wake_and_non_sleepy_noop(db: Database) -> None:
    clock = FakeMonotonicClock(100.0)
    utc_clock = FakeUtcClock()
    sm = StateMachine(MemoryManager(db), now_fn=utc_clock)
    await sm.load()
    await sm.apply_update(energy=80.0, emotion=Emotion.HAPPY, touch_active=True, notify=False)
    reflex = ReflexEngine(sm, clock=clock)

    # 1. system_idle(enabled=False) while HAPPY -> strict no-op (only touches last_active_at)
    prev_active = sm.last_active_at
    utc_clock.advance(120.0)
    res_noop = await reflex.handle_event(
        _make_event(EventName.SYSTEM_IDLE, source="os_monitor", enabled=False, idle_seconds=0)
    )
    assert res_noop.handled is True
    assert res_noop.suppressed_by_cooldown is False
    assert res_noop.intent is None
    assert sm.current_emotion == Emotion.HAPPY  # Not overwritten!
    assert sm.last_active_at > prev_active

    # 2. system_idle enter via idle_seconds >= 900 (enabled omitted) -> sleepy + sleep_curl
    clock.advance(1.0)
    res_enter = await reflex.handle_event(
        _make_event(EventName.SYSTEM_IDLE, source="os_monitor", idle_seconds=900)
    )
    assert res_enter.intent is not None
    assert res_enter.intent.emotion == Emotion.SLEEPY
    assert res_enter.intent.action == Action.SLEEP_CURL
    assert res_enter.intent.speech_text == ""
    assert sm.energy == 85.0

    # 30s enter cooldown suppresses duplicate enter
    clock.advance(10.0)
    res_enter_cd = await reflex.handle_event(_make_event(EventName.SYSTEM_IDLE, enabled=True))
    assert res_enter_cd.suppressed_by_cooldown is True
    assert sm.energy == 85.0

    # 3. Wake from sleepy (enabled=False) succeeds even inside the 30s enter cooldown!
    res_wake = await reflex.handle_event(_make_event(EventName.SYSTEM_IDLE, enabled=False))
    assert res_wake.handled is True
    assert res_wake.suppressed_by_cooldown is False
    assert res_wake.intent is not None
    assert res_wake.intent.emotion == Emotion.IDLE
    assert res_wake.intent.action == Action.NOD
    assert res_wake.intent.speech_text == ""
    assert sm.current_emotion == Emotion.IDLE

    # 4. Omitting both enabled and idle_seconds defaults to enabled=True per protocol.md §3.4
    clock.advance(25.0)  # Total 35s since enter (> 30s)
    res_default_enter = await reflex.handle_event(_make_event(EventName.SYSTEM_IDLE))
    assert res_default_enter.intent is not None
    assert res_default_enter.intent.emotion == Emotion.SLEEPY
    assert res_default_enter.intent.action == Action.SLEEP_CURL


async def test_reflex_dnd_changed_and_non_l1_passthrough(db: Database) -> None:
    clock = FakeMonotonicClock(200.0)
    sm = StateMachine(MemoryManager(db))
    await sm.load()
    await sm.set_emotion(Emotion.HAPPY)
    reflex = ReflexEngine(sm, clock=clock)

    # Enable DND from HAPPY -> idle + none, dnd_mode=True
    res_on = await reflex.handle_event(
        _make_event(
            EventName.DND_CHANGED,
            source="os_monitor",
            enabled=True,
            reason="fullscreen_app",
        )
    )
    assert res_on.intent is not None
    assert res_on.intent.emotion == Emotion.IDLE
    assert res_on.intent.action == Action.NONE
    assert res_on.intent.speech_text == ""
    assert sm.dnd_mode is True

    # Duplicate enable within 0.5s is suppressed
    clock.advance(0.2)
    res_on_cd = await reflex.handle_event(_make_event(EventName.DND_CHANGED, enabled=True))
    assert res_on_cd.suppressed_by_cooldown is True

    # Disabling DND works immediately without being blocked by enable cooldown
    res_off = await reflex.handle_event(_make_event(EventName.DND_CHANGED, enabled=False))
    assert res_off.intent is not None
    assert res_off.intent.emotion == Emotion.IDLE
    assert res_off.intent.action == Action.NONE
    assert sm.dnd_mode is False

    # Enable DND while SLEEPY -> preserves SLEEPY per protocol.md §6.2 Row 8
    await sm.set_emotion(Emotion.SLEEPY)
    clock.advance(1.0)
    res_sleepy_dnd = await reflex.handle_event(_make_event(EventName.DND_CHANGED, enabled=True))
    assert res_sleepy_dnd.intent is not None
    assert res_sleepy_dnd.intent.emotion == Emotion.SLEEPY
    assert sm.dnd_mode is True
    assert sm.current_emotion == Emotion.SLEEPY

    # text_input is NOT handled by L1 ReflexEngine
    assert is_reflex_event(EventName.TEXT_INPUT) is False
    res_l2 = await reflex.handle_event(_make_event(EventName.TEXT_INPUT, text="今天好累"))
    assert res_l2.handled is False
    assert res_l2.intent is None
