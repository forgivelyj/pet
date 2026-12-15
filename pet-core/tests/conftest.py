"""Shared pytest fixtures for pet-core tests."""

from __future__ import annotations

from collections.abc import AsyncIterator
from pathlib import Path

import pytest

from app.config import Settings
from app.memory.db import Database
from app.memory.manager import MemoryManager


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    """Provide isolated offline-safe Settings backed by a temporary SQLite DB."""
    return Settings(
        _env_file=None,  # type: ignore[call-arg]
        pet_db_path=str(tmp_path / "test_pet_core.db"),
        llm_provider="mock",
        llm_api_key="",
        mock_llm_token_delay_ms=0,
    )


@pytest.fixture
async def db(tmp_path: Path) -> AsyncIterator[Database]:
    """Yield a connected file-backed SQLite Database with WAL mode enabled."""
    database = Database(tmp_path / "test_pet_core.db")
    await database.connect()
    try:
        yield database
    finally:
        await database.close()


@pytest.fixture
async def mem_db() -> AsyncIterator[Database]:
    """Yield a connected in-memory SQLite Database."""
    database = Database(":memory:")
    await database.connect()
    try:
        yield database
    finally:
        await database.close()


@pytest.fixture
def memory_manager(db: Database) -> MemoryManager:
    """Provide a MemoryManager bound to the temporary file-backed Database."""
    return MemoryManager(db)
