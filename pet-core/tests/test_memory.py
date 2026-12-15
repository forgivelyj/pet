"""Unit tests for SQLite Database initialization and MemoryManager."""

from __future__ import annotations

import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest

from app.memory.db import Database
from app.memory.manager import (
    MemoryManager,
    MemoryRecord,
    format_memories_for_prompt,
)
from app.protocol.schemas import Emotion

# ---------------------------------------------------------------------------
# Database Initialization, PRAGMAs, DDL, Singleton, and Indexes
# ---------------------------------------------------------------------------


async def test_database_file_init_pragmas_tables_indexes_and_singleton(tmp_path: Path) -> None:
    nested_db_path = tmp_path / "nested" / "data" / "pet_core.db"
    assert not nested_db_path.parent.exists()

    async with Database(nested_db_path) as db:
        assert nested_db_path.exists()

        # Verify required PRAGMAs
        journal_mode = await db.fetchone("PRAGMA journal_mode;")
        busy_timeout = await db.fetchone("PRAGMA busy_timeout;")
        foreign_keys = await db.fetchone("PRAGMA foreign_keys;")
        synchronous = await db.fetchone("PRAGMA synchronous;")

        assert journal_mode is not None and str(journal_mode[0]).lower() == "wal"
        assert busy_timeout is not None and int(busy_timeout[0]) == 5000
        assert foreign_keys is not None and int(foreign_keys[0]) == 1
        # SQLite PRAGMA synchronous: NORMAL == 1
        assert synchronous is not None and int(synchronous[0]) == 1

        # Verify all 3 authoritative tables exist
        tables_rows = await db.fetchall(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        )
        tables = {row["name"] for row in tables_rows}
        assert tables == {"pet_state", "conversations", "memories"}

        # Verify exact column names per roadmap.md §1.1
        pet_state_cols = [
            row["name"] for row in await db.fetchall("PRAGMA table_info(pet_state)")
        ]
        assert pet_state_cols == [
            "id",
            "current_emotion",
            "energy",
            "affinity",
            "dnd_mode",
            "last_active_at",
        ]

        conv_cols = [
            row["name"] for row in await db.fetchall("PRAGMA table_info(conversations)")
        ]
        assert conv_cols == [
            "id",
            "turn_id",
            "device_id",
            "role",
            "content",
            "emotion",
            "created_at",
        ]

        mem_cols = [row["name"] for row in await db.fetchall("PRAGMA table_info(memories)")]
        assert mem_cols == [
            "id",
            "category",
            "content",
            "importance",
            "created_at",
            "last_accessed_at",
        ]

        # Verify all 3 performance indexes exist
        idx_rows = await db.fetchall(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'"
        )
        indexes = {row["name"] for row in idx_rows}
        assert indexes == {
            "idx_conversations_recent",
            "idx_conversations_turn_id",
            "idx_memories_category_rank",
        }

        # Verify singleton pet_state row (id = 1) initialized with exact defaults
        row = await db.fetchone("SELECT * FROM pet_state WHERE id = 1")
        assert row is not None
        assert row["current_emotion"] == "idle"
        assert float(row["energy"]) == 100.0
        assert float(row["affinity"]) == 50.0
        assert int(row["dnd_mode"]) == 0
        assert row["last_active_at"] is not None

        # Verify CHECK (id = 1) singleton constraint rejects id = 2
        with pytest.raises(sqlite3.IntegrityError):
            await db.execute("INSERT INTO pet_state (id) VALUES (2)")


async def test_database_in_memory_mode(mem_db: Database) -> None:
    assert mem_db.is_memory is True
    assert mem_db.is_connected is True
    manager = MemoryManager(mem_db)
    state = await manager.get_pet_state()
    assert state.current_emotion == Emotion.IDLE
    assert state.energy == 100.0
    assert state.affinity == 50.0
    assert state.dnd_mode is False


# ---------------------------------------------------------------------------
# Pet State Persistence & bool <-> int Mapping
# ---------------------------------------------------------------------------


async def test_pet_state_persistence_dnd_mapping_and_clamping(tmp_path: Path) -> None:
    db_path = tmp_path / "state_persist.db"
    ts = datetime(2026, 12, 15, 4, 30, 0, tzinfo=UTC)

    async with Database(db_path) as db:
        manager = MemoryManager(db)
        initial = await manager.get_pet_state()
        assert initial.dnd_mode is False

        updated = await manager.update_pet_state(
            current_emotion=Emotion.SHY,
            energy=120.5,
            affinity=-5.0,
            dnd_mode=True,
            last_active_at=ts,
        )
        assert updated.current_emotion == Emotion.SHY
        assert updated.energy == 100.0
        assert updated.affinity == 0.0
        assert updated.dnd_mode is True
        assert updated.last_active_at == ts

        # Confirm SQLite stores dnd_mode as integer 1
        raw_row = await db.fetchone("SELECT dnd_mode FROM pet_state WHERE id = 1")
        assert raw_row is not None
        assert raw_row["dnd_mode"] == 1

        # Partial update should keep untouched columns and toggle dnd_mode back to 0
        partial = await manager.update_pet_state(dnd_mode=False, energy=82.5)
        assert partial.current_emotion == Emotion.SHY
        assert partial.energy == 82.5
        assert partial.affinity == 0.0
        assert partial.dnd_mode is False
        assert partial.last_active_at == ts

        raw_row_after = await db.fetchone("SELECT dnd_mode FROM pet_state WHERE id = 1")
        assert raw_row_after is not None
        assert raw_row_after["dnd_mode"] == 0

    # Re-open DB and confirm state survived restart (idempotent INSERT OR IGNORE)
    async with Database(db_path) as db_reopened:
        manager_reopened = MemoryManager(db_reopened)
        restored = await manager_reopened.get_pet_state()
        assert restored.current_emotion == Emotion.SHY
        assert restored.energy == 82.5
        assert restored.affinity == 0.0
        assert restored.dnd_mode is False
        assert restored.last_active_at == ts


# ---------------------------------------------------------------------------
# Conversation Persistence, Interrupts, Cross-Device Continuity & Dual Window
# ---------------------------------------------------------------------------


async def test_save_conversation_turn_normal_and_interrupted(
    memory_manager: MemoryManager,
) -> None:
    u1, a1 = await memory_manager.save_conversation_turn(
        turn_id="t_20261215_001",
        device_id="pc_main_01",
        user_text="今天好累啊",
        assistant_text="辛苦啦，先喝口水休息一下吧！",
        assistant_emotion=Emotion.SHY,
    )
    assert u1 > 0 and a1 is not None and a1 > u1

    # Interrupted with partial spoken text -> appends ' [interrupted]'
    u2, a2 = await memory_manager.save_conversation_turn(
        turn_id="t_20261215_002",
        device_id="pc_main_01",
        user_text="帮我讲个长故事",
        assistant_text="从前有座山",
        assistant_emotion=Emotion.HAPPY,
        interrupted=True,
    )
    assert u2 > 0 and a2 is not None

    # Interrupted before any spoken text -> skips empty assistant row
    u3, a3 = await memory_manager.save_conversation_turn(
        turn_id="t_20261215_003",
        device_id="pc_main_01",
        user_text="等一下",
        assistant_text="   ",
        assistant_emotion=Emotion.THINKING,
        interrupted=True,
    )
    assert u3 > 0 and a3 is None

    window = await memory_manager.get_sliding_window()
    assert len(window) == 5
    assert [m.role for m in window] == ["user", "assistant", "user", "assistant", "user"]
    assert window[1].emotion == "shy"
    assert window[3].content == "从前有座山 [interrupted]"
    assert window[4].content == "等一下"
    assert window[0].to_llm_message() == {"role": "user", "content": "今天好累啊"}


async def test_add_message_rejects_invalid_role(memory_manager: MemoryManager) -> None:
    with pytest.raises(ValueError, match="Invalid conversation role"):
        await memory_manager.add_message(
            turn_id="t_bad",
            device_id="pc_main_01",
            role="tool",
            content="invalid",
        )


async def test_sliding_window_cross_device_continuity_and_chronological_order(
    memory_manager: MemoryManager,
) -> None:
    base_time = datetime(2026, 12, 15, 8, 0, 0, tzinfo=UTC)
    entries = [
        ("t_1", "pc_main_01", "user", "PC 上问的问题", None),
        ("t_1", "pc_main_01", "assistant", "PC 上的回复", Emotion.HAPPY),
        ("t_2", "esp32_desk_01", "user", "桌面机器人继续聊", None),
        ("t_2", "esp32_desk_01", "assistant", "我在桌面接着陪你", Emotion.IDLE),
        ("t_3", "vehicle_esp32_01", "user", "上车出发啦", None),
        ("t_3", "vehicle_esp32_01", "assistant", "系好安全带哦", Emotion.HAPPY),
    ]
    for idx, (turn_id, device_id, role, content, emotion) in enumerate(entries):
        await memory_manager.add_message(
            turn_id=turn_id,
            device_id=device_id,
            role=role,
            content=content,
            emotion=emotion,
            created_at=base_time + timedelta(seconds=idx),
        )

    window = await memory_manager.get_sliding_window(max_messages=20, max_chars=4000)
    assert len(window) == 6
    assert [m.device_id for m in window] == [
        "pc_main_01",
        "pc_main_01",
        "esp32_desk_01",
        "esp32_desk_01",
        "vehicle_esp32_01",
        "vehicle_esp32_01",
    ]
    assert [m.content for m in window] == [entry[3] for entry in entries]


async def test_sliding_window_dual_threshold_truncation(
    memory_manager: MemoryManager,
) -> None:
    base_time = datetime(2026, 12, 15, 9, 0, 0, tzinfo=UTC)
    # Insert 6 messages, each 10 chars long ("msg_000001" .. "msg_000006")
    for idx in range(1, 7):
        await memory_manager.add_message(
            turn_id=f"t_{idx}",
            device_id="pc_main_01",
            role="user" if idx % 2 == 1 else "assistant",
            content=f"msg_{idx:06d}",
            created_at=base_time + timedelta(seconds=idx),
        )

    # 1. Message count cap (3 messages, plenty of char budget)
    by_count = await memory_manager.get_sliding_window(max_messages=3, max_chars=1000)
    assert [m.content for m in by_count] == ["msg_000004", "msg_000005", "msg_000006"]

    # 2. Character budget cap (25 chars fits only the newest 2 x 10-char messages)
    by_chars = await memory_manager.get_sliding_window(max_messages=10, max_chars=25)
    assert [m.content for m in by_chars] == ["msg_000005", "msg_000006"]
    assert sum(len(m.content) for m in by_chars) <= 25

    # 3. Exact boundary (30 chars fits newest 3 x 10-char messages)
    exact = await memory_manager.get_sliding_window(max_messages=10, max_chars=30)
    assert [m.content for m in exact] == ["msg_000004", "msg_000005", "msg_000006"]

    # 4. Zero limits safely return empty list
    assert await memory_manager.get_sliding_window(max_messages=0, max_chars=100) == []
    assert await memory_manager.get_sliding_window(max_messages=10, max_chars=0) == []


# ---------------------------------------------------------------------------
# P1 Long-Term Memory Hooks (Extraction, Recall & Prompt Formatting)
# ---------------------------------------------------------------------------


async def test_p1_memory_hooks_extraction_recall_and_formatting(
    memory_manager: MemoryManager,
) -> None:
    # Empty database recall safely returns an empty list
    recalled_empty = await memory_manager.recall_memories("推荐我喝点什么", top_k=5)
    assert recalled_empty == []

    # Empty or non-memorable small talk safely extracts nothing
    assert await memory_manager.extract_and_store_async("", "", llm_adapter=None) == []
    assert (
        await memory_manager.extract_and_store_async(
            "今天天气真不错",
            "是呀，阳光好好！",
            llm_adapter=None,
        )
        == []
    )

    # Memorable preference extracts into SQLite and is recalled on the next query
    extracted = await memory_manager.extract_and_store_async(
        "我最喜欢喝燕麦拿铁",
        "记住啦，燕麦拿铁很香呢！",
        llm_adapter=None,
    )
    assert len(extracted) == 1
    assert extracted[0].category == "preference"
    assert "燕麦拿铁" in extracted[0].content

    recalled = await memory_manager.recall_memories("推荐我喝点什么", top_k=5)
    assert len(recalled) == 1
    assert recalled[0].id == extracted[0].id

    assert format_memories_for_prompt([]) == ""

    now = datetime.now(UTC)
    formatted = format_memories_for_prompt(
        [
            MemoryRecord(
                id=1,
                category="preference",
                content="用户喜欢喝冰美式",
                importance=4,
                created_at=now,
                last_accessed_at=now,
                score=0.9,
            )
        ]
    )
    assert "[长期记忆" in formatted
    assert "- [preference] 用户喜欢喝冰美式" in formatted
