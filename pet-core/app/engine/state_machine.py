"""Global pet state machine with SQLite persistence and passive energy recovery.

Aligned with docs/design/protocol.md (§6.1, §6.3) and docs/design/architecture.md (§2.1).
Strictly decoupled from gateway/ws_manager.py via the injected `on_state_change` callback.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Sequence
from datetime import UTC, datetime

from app.memory.manager import MemoryManager
from app.protocol.schemas import Emotion, PetStateSnapshot

logger = logging.getLogger(__name__)

OnStateChangeCallback = Callable[[PetStateSnapshot], Awaitable[None]]
DeviceStatusProvider = Callable[[], tuple[str | None, list[str]]]

LOW_ENERGY_SLEEPY_THRESHOLD: float = 20.0
L2_TURN_ENERGY_DELTA: float = -1.5
L2_TURN_AFFINITY_DELTA: float = 0.5


def _clamp_percent(value: float) -> float:
    return round(max(0.0, min(100.0, float(value))), 6)


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=UTC)
    return dt.astimezone(UTC)


class StateMachine:
    """In-memory + SQLite-backed global pet state machine.

    All state mutations are serialized with an `asyncio.Lock`, persisted via
    `MemoryManager`, and propagated outward solely through the injected
    `on_state_change` async callback (zero dependency on `ws_manager`).
    """

    def __init__(
        self,
        memory: MemoryManager,
        *,
        on_state_change: OnStateChangeCallback | None = None,
        device_status_provider: DeviceStatusProvider | None = None,
        recovery_interval_sec: float = 60.0,
        recovery_idle_sec: float = 300.0,
        recovery_energy_step: float = 2.0,
        now_fn: Callable[[], datetime] | None = None,
    ) -> None:
        self._memory = memory
        self._on_state_change = on_state_change
        self._device_status_provider = device_status_provider
        self._recovery_interval_sec = recovery_interval_sec
        self._recovery_idle_sec = recovery_idle_sec
        self._recovery_energy_step = recovery_energy_step
        self._now_fn: Callable[[], datetime] = now_fn or (lambda: datetime.now(UTC))

        self._lock = asyncio.Lock()
        self._recovery_task: asyncio.Task[None] | None = None
        self._loaded = False

        now = self._now()
        self._current_emotion: Emotion = Emotion.IDLE
        self._energy: float = 100.0
        self._affinity: float = 50.0
        self._dnd_mode: bool = False
        self._driving_mode: bool = False
        self._last_active_at: datetime = now
        self._updated_at: int = int(now.timestamp())

    # ------------------------------------------------------------------
    # Read-only state properties
    # ------------------------------------------------------------------

    @property
    def current_emotion(self) -> Emotion:
        return self._current_emotion

    @property
    def energy(self) -> float:
        return self._energy

    @property
    def affinity(self) -> float:
        return self._affinity

    @property
    def dnd_mode(self) -> bool:
        return self._dnd_mode

    @property
    def driving_mode(self) -> bool:
        """Runtime-only driving mode flag (P2/P3 vehicle_esp32 hook)."""
        return self._driving_mode

    @property
    def last_active_at(self) -> datetime:
        return self._last_active_at

    @property
    def is_running(self) -> bool:
        return self._recovery_task is not None and not self._recovery_task.done()

    def set_on_state_change(self, callback: OnStateChangeCallback | None) -> None:
        """Attach or replace the external state-change broadcast callback."""
        self._on_state_change = callback

    def set_device_status_provider(self, provider: DeviceStatusProvider | None) -> None:
        """Attach or replace an optional provider returning (active_device_id, online_devices)."""
        self._device_status_provider = provider

    # ------------------------------------------------------------------
    # Lifecycle: load / start / stop / passive recovery
    # ------------------------------------------------------------------

    def _now(self) -> datetime:
        return _ensure_utc(self._now_fn())

    async def load(self) -> PetStateSnapshot:
        """Hydrate in-memory state from the singleton SQLite pet_state row."""
        async with self._lock:
            record = await self._memory.get_pet_state()
            self._current_emotion = record.current_emotion
            self._energy = _clamp_percent(record.energy)
            self._affinity = _clamp_percent(record.affinity)
            self._dnd_mode = bool(record.dnd_mode)
            self._last_active_at = _ensure_utc(record.last_active_at)
            self._updated_at = int(self._now().timestamp())
            self._loaded = True
            return self._build_snapshot()

    async def start(self) -> None:
        """Load state if not yet loaded and start the passive energy recovery loop."""
        if not self._loaded:
            await self.load()
        if self._recovery_task is None or self._recovery_task.done():
            self._recovery_task = asyncio.create_task(
                self._recovery_loop(),
                name="pet-state-passive-recovery",
            )

    async def stop(self) -> None:
        """Stop the passive energy recovery background task cleanly."""
        task = self._recovery_task
        self._recovery_task = None
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass

    async def run_passive_recovery_once(self) -> bool:
        """Execute one passive energy recovery check (protocol.md §6.3 #3).

        Recovers `recovery_energy_step` (default +2.0) up to 100.0 when
        `now - last_active_at >= recovery_idle_sec` (default 300s) and `energy < 100.0`.
        Returns True if energy increased and state was persisted + notified.
        """
        snapshot_to_notify: PetStateSnapshot | None = None
        async with self._lock:
            now = self._now()
            idle_elapsed = (now - self._last_active_at).total_seconds()
            if idle_elapsed < self._recovery_idle_sec or self._energy >= 100.0:
                return False

            new_energy = _clamp_percent(self._energy + self._recovery_energy_step)
            if new_energy == self._energy:
                return False

            self._energy = new_energy
            self._updated_at = int(now.timestamp())
            await self._memory.update_pet_state(energy=self._energy)
            snapshot_to_notify = self._build_snapshot()

        if snapshot_to_notify is not None:
            await self._notify(snapshot_to_notify)
            return True
        return False

    async def _recovery_loop(self) -> None:
        while True:
            await asyncio.sleep(self._recovery_interval_sec)
            try:
                await self.run_passive_recovery_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("Passive energy recovery tick failed")

    # ------------------------------------------------------------------
    # Snapshot & state mutations
    # ------------------------------------------------------------------

    def _build_snapshot(
        self,
        *,
        active_device_id: str | None = None,
        online_devices: Sequence[str] | None = None,
    ) -> PetStateSnapshot:
        resolved_active = active_device_id
        resolved_online: list[str]
        if (
            resolved_active is None
            and online_devices is None
            and self._device_status_provider is not None
        ):
            resolved_active, provided_online = self._device_status_provider()
            resolved_online = list(provided_online)
        else:
            resolved_online = list(online_devices) if online_devices is not None else []

        return PetStateSnapshot(
            current_emotion=self._current_emotion,
            energy=self._energy,
            affinity=self._affinity,
            dnd_mode=self._dnd_mode,
            driving_mode=self._driving_mode,
            active_device_id=resolved_active,
            online_devices=resolved_online,
            updated_at=self._updated_at,
        )

    def snapshot(
        self,
        *,
        active_device_id: str | None = None,
        online_devices: Sequence[str] | None = None,
    ) -> PetStateSnapshot:
        """Return an immutable snapshot of the current global pet state."""
        return self._build_snapshot(
            active_device_id=active_device_id,
            online_devices=online_devices,
        )

    async def _notify(self, snap: PetStateSnapshot) -> None:
        callback = self._on_state_change
        if callback is None:
            return
        try:
            await callback(snap)
        except Exception:
            logger.exception("StateMachine on_state_change callback raised an error")

    async def apply_update(
        self,
        *,
        emotion: Emotion | str | None = None,
        energy_delta: float = 0.0,
        affinity_delta: float = 0.0,
        energy: float | None = None,
        affinity: float | None = None,
        dnd_mode: bool | None = None,
        driving_mode: bool | None = None,
        touch_active: bool = False,
        notify: bool = True,
    ) -> PetStateSnapshot:
        """Atomically update memory + SQLite state and notify listeners."""
        async with self._lock:
            now = self._now()
            persist_emotion: Emotion | None = None
            persist_energy: float | None = None
            persist_affinity: float | None = None
            persist_dnd: bool | None = None
            persist_last_active: datetime | None = None

            if emotion is not None:
                self._current_emotion = Emotion(emotion)
                persist_emotion = self._current_emotion

            if energy is not None:
                self._energy = _clamp_percent(energy)
                persist_energy = self._energy
            elif energy_delta != 0.0:
                self._energy = _clamp_percent(self._energy + energy_delta)
                persist_energy = self._energy

            if affinity is not None:
                self._affinity = _clamp_percent(affinity)
                persist_affinity = self._affinity
            elif affinity_delta != 0.0:
                self._affinity = _clamp_percent(self._affinity + affinity_delta)
                persist_affinity = self._affinity

            if dnd_mode is not None:
                self._dnd_mode = bool(dnd_mode)
                persist_dnd = self._dnd_mode

            if driving_mode is not None:
                self._driving_mode = bool(driving_mode)

            if touch_active:
                self._last_active_at = now
                persist_last_active = now

            self._updated_at = int(now.timestamp())

            if any(
                val is not None
                for val in (
                    persist_emotion,
                    persist_energy,
                    persist_affinity,
                    persist_dnd,
                    persist_last_active,
                )
            ):
                await self._memory.update_pet_state(
                    current_emotion=persist_emotion,
                    energy=persist_energy,
                    affinity=persist_affinity,
                    dnd_mode=persist_dnd,
                    last_active_at=persist_last_active,
                )

            snap = self._build_snapshot()

        if notify:
            await self._notify(snap)
        return snap

    async def set_emotion(
        self,
        emotion: Emotion | str,
        *,
        touch_active: bool = False,
        notify: bool = True,
    ) -> PetStateSnapshot:
        """Set current pet emotion, persist to SQLite, and optionally notify."""
        return await self.apply_update(
            emotion=emotion,
            touch_active=touch_active,
            notify=notify,
        )

    async def set_dnd(
        self,
        enabled: bool,
        *,
        emotion: Emotion | str | None = None,
        notify: bool = True,
    ) -> PetStateSnapshot:
        """Update DND mode (and optionally current emotion), persist, and notify."""
        return await self.apply_update(
            emotion=emotion,
            dnd_mode=enabled,
            notify=notify,
        )

    async def set_driving_mode(
        self,
        enabled: bool,
        *,
        notify: bool = True,
        only_if_changed: bool = False,
    ) -> PetStateSnapshot:
        """Update runtime-only driving_mode flag and optionally notify connected devices.

        Never persists `driving_mode` to SQLite (runtime-only per protocol.md §6.1).
        When `only_if_changed=True` and the flag already equals `enabled`, skips
        broadcasting a redundant `state_sync` frame.
        """
        target = bool(enabled)
        async with self._lock:
            changed = self._driving_mode != target
            if not changed and only_if_changed:
                return self._build_snapshot()
            self._driving_mode = target
            self._updated_at = int(self._now().timestamp())
            snap = self._build_snapshot()

        if notify:
            await self._notify(snap)
        return snap

    async def touch_active(self, *, notify: bool = False) -> PetStateSnapshot:
        """Refresh `last_active_at` in memory and SQLite without altering emotion."""
        return await self.apply_update(touch_active=True, notify=notify)

    async def apply_l2_turn_complete(
        self,
        *,
        emotion: Emotion | str | None = None,
        notify: bool = True,
    ) -> PetStateSnapshot:
        """Apply post-L2 conversation state deltas (protocol.md §6.2 Row 10 & §6.3 #4).

        Applies `energy -1.5`, `affinity +0.5`, refreshes `last_active_at`, and
        transitions persisted emotion to `sleepy` when resulting `energy < 20.0`.
        """
        async with self._lock:
            now = self._now()
            self._energy = _clamp_percent(self._energy + L2_TURN_ENERGY_DELTA)
            self._affinity = _clamp_percent(self._affinity + L2_TURN_AFFINITY_DELTA)
            self._last_active_at = now
            self._updated_at = int(now.timestamp())

            if self._energy < LOW_ENERGY_SLEEPY_THRESHOLD:
                self._current_emotion = Emotion.SLEEPY
            elif emotion is not None:
                self._current_emotion = Emotion(emotion)

            await self._memory.update_pet_state(
                current_emotion=self._current_emotion,
                energy=self._energy,
                affinity=self._affinity,
                last_active_at=self._last_active_at,
            )
            snap = self._build_snapshot()

        if notify:
            await self._notify(snap)
        return snap
