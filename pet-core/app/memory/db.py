"""Async SQLite database wrapper for pet-core (roadmap.md §1.1)."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Iterable, Sequence
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import aiosqlite

PRAGMA_STATEMENTS: tuple[str, ...] = (
    "PRAGMA journal_mode = WAL;",
    "PRAGMA busy_timeout = 5000;",
    "PRAGMA foreign_keys = ON;",
    "PRAGMA synchronous = NORMAL;",
)

SCHEMA_SQL: str = """
-- 1. 宠物全局状态表（跨端同步，单例 id = 1）
CREATE TABLE IF NOT EXISTS pet_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    current_emotion TEXT NOT NULL DEFAULT 'idle',
    energy REAL NOT NULL DEFAULT 100.0,
    affinity REAL NOT NULL DEFAULT 50.0,
    dnd_mode INTEGER NOT NULL DEFAULT 0,
    last_active_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 2. 短期对话历史表（滑动窗口）
CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    turn_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    emotion TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 3. 长期记忆事实表（异步提取）
CREATE TABLE IF NOT EXISTS memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    category TEXT NOT NULL,
    content TEXT NOT NULL,
    importance INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    last_accessed_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- 单例状态行幂等初始化
INSERT OR IGNORE INTO pet_state (id) VALUES (1);

-- 查询性能索引
CREATE INDEX IF NOT EXISTS idx_conversations_recent
    ON conversations (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_turn_id
    ON conversations (turn_id);
CREATE INDEX IF NOT EXISTS idx_memories_category_rank
    ON memories (category, importance DESC, last_accessed_at DESC);
"""


class Database:
    """Async SQLite database connection manager with WAL mode and schema bootstrap."""

    def __init__(self, db_path: str | Path = "./data/pet_core.db") -> None:
        self.db_path: str = str(db_path)
        self._conn: aiosqlite.Connection | None = None
        self._write_lock = asyncio.Lock()

    @property
    def is_memory(self) -> bool:
        """Return True if the configured path is an in-memory SQLite database."""
        return (
            self.db_path == ":memory:"
            or self.db_path.startswith("file::memory:")
            or "mode=memory" in self.db_path
        )

    @property
    def is_connected(self) -> bool:
        return self._conn is not None

    @property
    def connection(self) -> aiosqlite.Connection:
        if self._conn is None:
            raise RuntimeError("Database is not connected. Call connect() first.")
        return self._conn

    async def connect(self) -> aiosqlite.Connection:
        """Open SQLite connection, apply required PRAGMAs, and initialize schema."""
        if self._conn is not None:
            return self._conn

        use_uri = self.db_path.startswith("file:")
        if not self.is_memory and not use_uri:
            Path(self.db_path).parent.mkdir(parents=True, exist_ok=True)

        conn = await aiosqlite.connect(self.db_path, uri=use_uri)
        conn.row_factory = aiosqlite.Row
        try:
            for pragma in PRAGMA_STATEMENTS:
                await conn.execute(pragma)
            await conn.executescript(SCHEMA_SQL)
            await conn.commit()
        except Exception:
            await conn.close()
            raise

        self._conn = conn
        return conn

    async def initialize(self) -> None:
        """Alias for connect() for explicit lifecycle bootstrapping."""
        await self.connect()

    async def init_schema(self) -> None:
        """Idempotently run schema DDL, singleton state insert, and index creation."""
        async with self._write_lock:
            conn = self.connection
            await conn.executescript(SCHEMA_SQL)
            await conn.commit()

    async def close(self) -> None:
        """Close the active SQLite connection cleanly."""
        if self._conn is not None:
            conn = self._conn
            self._conn = None
            await conn.close()

    async def __aenter__(self) -> Database:
        await self.connect()
        return self

    async def __aexit__(self, exc_type: object, exc: object, tb: object) -> None:
        await self.close()

    @asynccontextmanager
    async def transaction(self) -> AsyncIterator[aiosqlite.Connection]:
        """Serialize write operations and commit/rollback atomically."""
        async with self._write_lock:
            conn = self.connection
            try:
                yield conn
                await conn.commit()
            except Exception:
                await conn.rollback()
                raise

    async def execute(
        self,
        sql: str,
        params: Sequence[Any] = (),
        *,
        commit: bool = True,
    ) -> int:
        """Execute a single write statement and return lastrowid."""
        async with self._write_lock:
            conn = self.connection
            async with conn.execute(sql, params) as cursor:
                lastrowid = cursor.lastrowid or 0
            if commit:
                await conn.commit()
            return lastrowid

    async def executemany(
        self,
        sql: str,
        seq_of_params: Iterable[Sequence[Any]],
        *,
        commit: bool = True,
    ) -> None:
        """Execute a parameterized write statement for multiple parameter sets."""
        async with self._write_lock:
            conn = self.connection
            await conn.executemany(sql, seq_of_params)
            if commit:
                await conn.commit()

    async def fetchone(
        self,
        sql: str,
        params: Sequence[Any] = (),
    ) -> aiosqlite.Row | None:
        """Execute a read query and return the first matching row or None."""
        conn = self.connection
        async with conn.execute(sql, params) as cursor:
            return await cursor.fetchone()

    async def fetchall(
        self,
        sql: str,
        params: Sequence[Any] = (),
    ) -> list[aiosqlite.Row]:
        """Execute a read query and return all matching rows."""
        conn = self.connection
        async with conn.execute(sql, params) as cursor:
            rows = await cursor.fetchall()
            return list(rows)
