"""FastAPI application entry point for pet-core.

Provides `create_app(settings, llm_adapter)` factory and module-level `app` for
`uvicorn app.main:app --port 8765`, exposing `GET /health` and `WS /ws/pet`.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware

from app.config import Settings
from app.engine.orchestrator import Orchestrator
from app.engine.reflex import ReflexEngine
from app.engine.state_machine import StateMachine
from app.gateway.ws_manager import ConnectionManager, HandshakeError
from app.memory.db import Database
from app.memory.manager import MemoryManager
from app.pipeline.asr_adapter import ASRAdapter, create_asr_adapter
from app.pipeline.audio_codec import is_codec_supported
from app.pipeline.llm_adapter import LLMAdapter, create_llm_adapter
from app.pipeline.tts_adapter import TTSAdapter, create_tts_adapter
from app.protocol.schemas import (
    AbortFrame,
    AudioEndFrame,
    AudioStartFrame,
    ErrorCode,
    EventFrame,
    HelloFrame,
    PingFrame,
    PongFrame,
    ProtocolParseError,
    parse_client_frame,
)
from app.tools.mcp_registry import MCPToolRegistry, create_default_mcp_registry

logger = logging.getLogger(__name__)

CORS_ALLOWED_ORIGINS: list[str] = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
]


def _ensure_app_info_logging() -> None:
    """Ensure `app.*` INFO logs (such as `[turn_metrics]`) emit clearly under uvicorn."""
    app_logger = logging.getLogger("app")
    if app_logger.level == logging.NOTSET:
        app_logger.setLevel(logging.INFO)
    if not app_logger.handlers and not logging.getLogger().handlers:
        handler = logging.StreamHandler()
        handler.setLevel(logging.INFO)
        handler.setFormatter(
            logging.Formatter("%(asctime)s %(levelname)s [%(name)s] %(message)s")
        )
        app_logger.addHandler(handler)


def create_app(
    settings: Settings | None = None,
    llm_adapter: LLMAdapter | None = None,
    asr_adapter: ASRAdapter | None = None,
    tts_adapter: TTSAdapter | None = None,
    mcp_registry: MCPToolRegistry | None = None,
    *,
    reflex_clock: Callable[[], float] | None = None,
    ws_clock: Callable[[], float] | None = None,
) -> FastAPI:
    """Create and configure a FastAPI pet-core application instance."""

    @asynccontextmanager
    async def lifespan(fastapi_app: FastAPI) -> AsyncIterator[None]:
        _ensure_app_info_logging()
        resolved_settings = settings if settings is not None else Settings()

        db = Database(resolved_settings.pet_db_path)
        await db.connect()

        memory_manager = MemoryManager(
            db,
            default_window_messages=resolved_settings.memory_window_messages,
            default_window_max_chars=resolved_settings.memory_window_max_chars,
            default_top_k=resolved_settings.memory_top_k,
            default_extractor_mode=resolved_settings.memory_extractor_mode,
        )

        opus_supported = is_codec_supported(
            "opus",
            opus_enabled=resolved_settings.opus_enabled,
        )
        ws_kwargs: dict[str, Any] = {"opus_supported": opus_supported}
        if ws_clock is not None:
            ws_kwargs["clock"] = ws_clock
        ws_manager = ConnectionManager(resolved_settings, **ws_kwargs)

        state_machine = StateMachine(
            memory_manager,
            on_state_change=ws_manager.broadcast_state,
            device_status_provider=lambda: (
                ws_manager.active_device_id,
                ws_manager.connected_device_ids,
            ),
            recovery_interval_sec=resolved_settings.passive_recovery_interval_sec,
            recovery_idle_sec=resolved_settings.passive_recovery_idle_sec,
            recovery_energy_step=resolved_settings.passive_recovery_energy_step,
        )
        await state_machine.load()
        await state_machine.start()

        reflex_kwargs: dict[str, Any] = {}
        if reflex_clock is not None:
            reflex_kwargs["clock"] = reflex_clock
        reflex_engine = ReflexEngine(state_machine, **reflex_kwargs)

        resolved_llm = (
            llm_adapter
            if llm_adapter is not None
            else create_llm_adapter(resolved_settings)
        )
        resolved_asr = (
            asr_adapter
            if asr_adapter is not None
            else create_asr_adapter(resolved_settings)
        )
        resolved_tts = (
            tts_adapter
            if tts_adapter is not None
            else create_tts_adapter(resolved_settings)
        )
        resolved_mcp_registry = (
            mcp_registry
            if mcp_registry is not None
            else create_default_mcp_registry()
        )

        orchestrator = Orchestrator(
            settings=resolved_settings,
            state_machine=state_machine,
            reflex_engine=reflex_engine,
            llm_adapter=resolved_llm,
            asr_adapter=resolved_asr,
            tts_adapter=resolved_tts,
            mcp_registry=resolved_mcp_registry,
            memory_manager=memory_manager,
            ws_manager=ws_manager,
        )

        ws_manager.start_heartbeat_monitor()

        fastapi_app.state.settings = resolved_settings
        fastapi_app.state.db = db
        fastapi_app.state.memory_manager = memory_manager
        fastapi_app.state.ws_manager = ws_manager
        fastapi_app.state.state_machine = state_machine
        fastapi_app.state.reflex_engine = reflex_engine
        fastapi_app.state.llm_adapter = resolved_llm
        fastapi_app.state.asr_adapter = resolved_asr
        fastapi_app.state.tts_adapter = resolved_tts
        fastapi_app.state.mcp_registry = resolved_mcp_registry
        fastapi_app.state.orchestrator = orchestrator

        logger.info(
            "pet-core started (db=%s, llm_provider=%s, asr_provider=%s, "
            "tts_provider=%s, opus_enabled=%s, opus_active=%s)",
            resolved_settings.pet_db_path,
            resolved_settings.effective_llm_provider,
            resolved_settings.asr_provider,
            resolved_settings.tts_provider,
            resolved_settings.opus_enabled,
            opus_supported,
        )

        try:
            yield
        finally:
            logger.info("pet-core shutting down...")
            await orchestrator.shutdown()
            await ws_manager.close_all()
            await state_machine.stop()
            await db.close()
            logger.info("pet-core shutdown complete")

    fastapi_app = FastAPI(
        title="Pet Core",
        description="Unified AI Desktop Pet brain core (WebSocket gateway + L1/L2 engine)",
        version="0.1.0",
        lifespan=lifespan,
    )

    fastapi_app.add_middleware(
        CORSMiddleware,
        allow_origins=CORS_ALLOWED_ORIGINS,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @fastapi_app.get("/health")
    async def health() -> dict[str, Any]:
        """Return authoritative HealthResponse fields plus global pet_state summary."""
        ws_manager: ConnectionManager = fastapi_app.state.ws_manager
        state_machine: StateMachine = fastapi_app.state.state_machine
        health_payload = ws_manager.build_health_response().model_dump()
        snap = state_machine.snapshot()
        health_payload["pet_state"] = {
            "current_emotion": snap.current_emotion.value,
            "energy": snap.energy,
            "affinity": snap.affinity,
            "dnd_mode": snap.dnd_mode,
            "driving_mode": snap.driving_mode,
            "updated_at": snap.updated_at,
        }
        return health_payload

    @fastapi_app.websocket("/ws/pet")
    async def websocket_pet(websocket: WebSocket) -> None:
        """Unified full-duplex WebSocket endpoint for PC, ESP32, and vehicle clients."""
        resolved_settings: Settings = fastapi_app.state.settings
        ws_manager: ConnectionManager = fastapi_app.state.ws_manager
        state_machine: StateMachine = fastapi_app.state.state_machine
        orchestrator: Orchestrator = fastapi_app.state.orchestrator

        await websocket.accept()

        try:
            hello = await ws_manager.await_hello(websocket)
        except HandshakeError as exc:
            logger.info(
                "WebSocket handshake rejected: code=%s disconnected=%s msg=%s",
                exc.code.value,
                exc.disconnected,
                exc.message,
            )
            return

        opus_supported = is_codec_supported(
            "opus",
            opus_enabled=resolved_settings.opus_enabled,
        )
        pet_state = state_machine.snapshot()
        try:
            session, _hello_ack = await ws_manager.register(
                websocket,
                hello,
                pet_state,
                opus_supported=opus_supported,
            )
        except (WebSocketDisconnect, RuntimeError, ConnectionError, OSError):
            return

        try:
            await orchestrator.on_device_connected(session)
            while True:
                message = await websocket.receive()
                msg_type = message.get("type")
                if msg_type == "websocket.disconnect":
                    break

                ws_manager.touch_heartbeat(session.device_id)

                raw_bytes = message.get("bytes")
                if raw_bytes is not None:
                    await orchestrator.handle_audio_chunk(session.device_id, raw_bytes)
                    continue

                raw_text = message.get("text")
                if raw_text is None:
                    continue

                try:
                    frame = parse_client_frame(raw_text)
                except ProtocolParseError as exc:
                    await ws_manager.send_error(
                        session.device_id,
                        exc.code,
                        exc.message,
                        turn_id=exc.turn_id,
                        recoverable=exc.recoverable,
                    )
                    continue

                if isinstance(frame, PingFrame):
                    await ws_manager.send_pong(session.device_id, ts=frame.ts)
                elif isinstance(frame, PongFrame):
                    # Heartbeat timestamp already refreshed above.
                    continue
                elif isinstance(frame, EventFrame):
                    await orchestrator.handle_event(session.device_id, frame)
                elif isinstance(frame, AbortFrame):
                    await orchestrator.handle_abort(session.device_id, frame)
                elif isinstance(frame, AudioStartFrame):
                    await orchestrator.handle_audio_start(session.device_id, frame)
                elif isinstance(frame, AudioEndFrame):
                    await orchestrator.handle_audio_end(session.device_id, frame)
                elif isinstance(frame, HelloFrame):
                    await ws_manager.send_error(
                        session.device_id,
                        ErrorCode.INVALID_FRAME,
                        "Duplicate 'hello' frame on an already authenticated session",
                        recoverable=True,
                    )
        except WebSocketDisconnect:
            pass
        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception(
                "Unhandled error in WebSocket loop for device=%s",
                session.device_id,
            )
            await ws_manager.send_error(
                session.device_id,
                ErrorCode.INTERNAL_ERROR,
                "Internal server error processing frame",
                recoverable=True,
            )
        finally:
            removed = await ws_manager.unregister(
                session.device_id,
                session_id=session.session_id,
            )
            if removed is not None:
                await orchestrator.on_device_disconnected(removed)

    return fastapi_app


app = create_app()
