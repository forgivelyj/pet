"""Comprehensive unit tests for P1 async long-term memory extraction & Top-5 recall."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from app.memory.db import Database
from app.memory.manager import (
    MemoryManager,
    compute_token_overlap,
    extract_memories_heuristic,
    format_memories_for_prompt,
    jaccard_similarity,
    tokenize_bilingual,
)
from app.pipeline.llm_adapter import LLMAdapter, LLMError, MockLLMAdapter


class _FakeJSONLLMAdapter(LLMAdapter):
    """Non-mock LLM adapter returning configurable JSON payloads or raising errors."""

    def __init__(
        self,
        *,
        response: Any = '{"memories": []}',
        error: BaseException | None = None,
    ) -> None:
        super().__init__()
        self.response = response
        self.error = error
        self.received_messages: list[list[dict[str, str]]] = []

    async def stream_chat(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> AsyncIterator[str]:
        _ = (messages, kwargs)
        yield "[emotion:idle|action:none]ok"

    async def complete_json(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> str:
        _ = kwargs
        self.call_count += 1
        self.received_messages.append([dict(m) for m in messages])
        if self.error is not None:
            raise self.error
        return self.response


# ---------------------------------------------------------------------------
# 1. Exact P1 DoD #3 Scenario
# ---------------------------------------------------------------------------


async def test_p1_dod3_oat_latte_extraction_top5_recall_and_access_refresh(
    db: Database,
    memory_manager: MemoryManager,
) -> None:
    """Verify roadmap.md §3.3 DoD #3 end-to-end across SQLite storage and recall."""
    mock_llm = MockLLMAdapter(token_delay_ms=0)

    # Turn 1: user shares drink preference -> heuristic extraction (MockLLM untouched)
    extracted = await memory_manager.extract_and_store_async(
        "我最喜欢喝燕麦拿铁",
        "记住啦，下次你想喝咖啡我第一个推荐燕麦拿铁！",
        llm_adapter=mock_llm,
    )
    assert mock_llm.call_count == 0
    assert len(extracted) == 1
    pref = extracted[0]
    assert pref.category == "preference"
    assert pref.importance == 4
    assert "燕麦拿铁" in pref.content

    # Confirm persisted directly in SQLite `memories` table
    raw_rows = await db.fetchall("SELECT id, category, content, importance FROM memories")
    assert len(raw_rows) == 1
    assert raw_rows[0]["category"] == "preference"
    assert raw_rows[0]["content"] == "我最喜欢喝燕麦拿铁"
    assert raw_rows[0]["importance"] == 4

    # Backdate last_accessed_at so recall refresh is unambiguously observable
    old_ts = "2026-01-01 00:00:00"
    await db.execute(
        "UPDATE memories SET last_accessed_at = ? WHERE id = ?",
        (old_ts, pref.id),
    )

    # Turn 2: user asks for drink recommendation -> Top-5 recalls oat latte preference
    recalled = await memory_manager.recall_memories("推荐我喝点什么", top_k=5)
    assert len(recalled) == 1
    assert recalled[0].id == pref.id
    assert recalled[0].category == "preference"
    assert recalled[0].content == "我最喜欢喝燕麦拿铁"
    assert recalled[0].score > 0.0
    assert recalled[0].last_accessed_at > datetime(2026, 1, 1, 0, 0, 0, tzinfo=UTC)

    # Confirm SQLite last_accessed_at was refreshed
    refreshed_row = await db.fetchone(
        "SELECT last_accessed_at FROM memories WHERE id = ?",
        (pref.id,),
    )
    assert refreshed_row is not None
    assert str(refreshed_row["last_accessed_at"]) > old_ts

    # Prompt injection format matches roadmap.md §1.3B verbatim
    prompt_block = format_memories_for_prompt(recalled)
    assert prompt_block == (
        "[长期记忆（仅在自然相关时参考，不要生硬复述）]\n"
        "- [preference] 我最喜欢喝燕麦拿铁"
    )


# ---------------------------------------------------------------------------
# 2. Bilingual Tokenizer, Overlap & Jaccard Helpers
# ---------------------------------------------------------------------------


def test_bilingual_tokenizer_overlap_and_jaccard() -> None:
    # Chinese 2-grams
    assert tokenize_bilingual("燕麦拿铁") == {"燕麦", "麦拿", "拿铁"}
    # Single CJK char fallback + lowercase ASCII words
    assert tokenize_bilingual("想 喝 Oat-Latte 2026!") == {"想", "喝", "oat", "latte", "2026"}
    # Empty / punctuation-only
    assert tokenize_bilingual("   ！？...") == set()

    # Overlap formula: |T(m) & T(q)| / max(1, min(|T(m)|, |T(q)|))
    mem_t = tokenize_bilingual("我最喜欢喝燕麦拿铁")
    q_t = tokenize_bilingual("燕麦拿铁")
    assert compute_token_overlap(mem_t, q_t) == pytest.approx(1.0)
    assert compute_token_overlap(mem_t, set()) == 0.0

    # Jaccard similarity
    t_a = tokenize_bilingual("I really love oat latte")
    t_b = tokenize_bilingual("I really love iced oat latte")
    assert jaccard_similarity(t_a, t_b) == pytest.approx(5 / 6)
    assert jaccard_similarity(set(), t_b) == 0.0


# ---------------------------------------------------------------------------
# 3. Heuristic Extraction Across Preference, Fact & Schedule (CN + EN)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("utterance", "expected_category", "expected_importance", "expected_substr"),
    [
        # Preferences (CN & EN)
        ("我最喜欢喝燕麦拿铁", "preference", 4, "燕麦拿铁"),
        ("我非常爱吃川味火锅", "preference", 4, "川味火锅"),
        ("我比较偏爱手冲咖啡", "preference", 4, "手冲咖啡"),
        ("我不喜欢吃香菜", "preference", 4, "香菜"),
        ("我最不爱喝甜奶茶", "preference", 4, "甜奶茶"),
        ("我讨厌熬夜加班", "preference", 4, "熬夜加班"),
        ("I really love iced matcha latte", "preference", 4, "iced matcha latte"),
        ("I mostly prefer dark roast coffee", "preference", 4, "dark roast coffee"),
        ("I hate loud alarms", "preference", 4, "loud alarms"),
        # Facts (CN & EN)
        ("我叫林晓", "fact", 4, "我叫林晓"),
        ("我是后端工程师", "fact", 4, "我是后端工程师"),
        ("我住在杭州西湖区", "fact", 4, "杭州西湖区"),
        ("我的工作是机器人算法研发", "fact", 4, "机器人算法研发"),
        ("我在上海张江工作", "fact", 4, "我在上海张江工作"),
        ("My name is Alice", "fact", 4, "My name is Alice"),
        ("I work as a firmware engineer", "fact", 4, "firmware engineer"),
        ("I work at DeepSpace Labs", "fact", 4, "DeepSpace Labs"),
        # Schedules (CN & EN)
        ("明天下午3点有项目评审会", "schedule", 5, "项目评审会"),
        ("后天早上八点飞北京出差", "schedule", 5, "飞北京出差"),
        ("下周二提交季度报告", "schedule", 5, "季度报告"),
        ("每周五下午做代码复盘", "schedule", 5, "代码复盘"),
        ("提醒我晚上九点喝水", "schedule", 5, "喝水"),
        ("下午四点开会讨论架构", "schedule", 5, "下午四点开会"),
        ("周五有产品评审会", "schedule", 5, "产品评审会"),
        ("Remind me to call mom at 7pm", "schedule", 5, "call mom at 7pm"),
    ],
)
async def test_heuristic_extraction_bilingual_rules(
    memory_manager: MemoryManager,
    utterance: str,
    expected_category: str,
    expected_importance: int,
    expected_substr: str,
) -> None:
    records = await memory_manager.extract_and_store_async(
        utterance,
        "好呀，我记下来啦！",
        llm_adapter=None,
        extractor_mode="heuristic",
    )
    assert len(records) == 1
    assert records[0].category == expected_category
    assert records[0].importance == expected_importance
    assert expected_substr in records[0].content


async def test_heuristic_multi_clause_and_non_memorable_filtering(
    memory_manager: MemoryManager,
) -> None:
    # Non-memorable chitchat & self-questions produce zero memories
    for chitchat in (
        "",
        "   ",
        "今天好累啊",
        "今天特别开心",
        "你好，今天天气真不错",
        "推荐我喝点什么",
        "我是谁？",
        "我是不是忘了带钥匙？",
    ):
        assert extract_memories_heuristic(chitchat) == []

    # Combined multi-sentence utterance extracts all 3 categories cleanly
    records = await memory_manager.extract_and_store_async(
        "对了，我叫小明，我最喜欢喝燕麦拿铁。明天下午3点，提醒我参加项目评审会！",
        "都帮你记好啦！",
        llm_adapter=None,
    )
    by_cat = {r.category: r for r in records}
    assert set(by_cat) == {"fact", "preference", "schedule"}
    assert by_cat["fact"].content == "我叫小明"
    assert by_cat["preference"].content == "我最喜欢喝燕麦拿铁"
    assert "明天下午3点" in by_cat["schedule"].content
    assert "项目评审会" in by_cat["schedule"].content
    assert by_cat["schedule"].importance == 5


# ---------------------------------------------------------------------------
# 4. Idempotent Deduplication (Jaccard >= 0.75 & Exact Substring Containment)
# ---------------------------------------------------------------------------


async def test_deduplication_jaccard_and_substring_updates_importance_and_timestamp(
    db: Database,
    memory_manager: MemoryManager,
) -> None:
    old_ts = datetime(2026, 2, 1, 10, 0, 0, tzinfo=UTC)

    # 1. Punctuation / exact duplicate updates MAX(importance) and last_accessed_at without bloat
    first = await memory_manager.add_memory(
        "preference",
        "我最喜欢喝燕麦拿铁",
        importance=3,
        created_at=old_ts,
        last_accessed_at=old_ts,
    )
    merged_higher = await memory_manager.add_memory(
        "preference",
        "我最喜欢喝燕麦拿铁！",
        importance=5,
    )
    assert merged_higher.id == first.id
    assert merged_higher.importance == 5
    assert merged_higher.last_accessed_at > old_ts

    # Lower new importance must NOT downgrade existing importance (MAX(5, 2) == 5)
    merged_lower = await memory_manager.add_memory(
        "preference",
        "我最喜欢喝燕麦拿铁",
        importance=2,
    )
    assert merged_lower.id == first.id
    assert merged_lower.importance == 5

    # 2. Jaccard >= 0.75 near-duplicate (5/6 = 0.833 >= 0.75) merges cleanly
    en_first = await memory_manager.add_memory(
        "preference",
        "I really love oat latte",
        importance=3,
        created_at=old_ts,
        last_accessed_at=old_ts,
    )
    en_dup = await memory_manager.add_memory(
        "preference",
        "I really love iced oat latte",
        importance=4,
    )
    assert en_dup.id == en_first.id
    assert en_dup.importance == 4
    assert en_dup.last_accessed_at > old_ts

    # 3. Exact substring containment merges even when Jaccard < 0.75
    sub_first = await memory_manager.add_memory(
        "preference",
        "我喜欢喝冰美式",
        importance=2,
        created_at=old_ts,
        last_accessed_at=old_ts,
    )
    sub_dup = await memory_manager.add_memory(
        "preference",
        "每天早上开工前我喜欢喝冰美式提神醒脑",
        importance=4,
    )
    assert sub_dup.id == sub_first.id
    assert sub_dup.importance == 4
    assert sub_dup.last_accessed_at > old_ts

    # 4. Distinct content in same category is preserved as a separate row
    distinct = await memory_manager.add_memory("preference", "我喜欢喝乌龙茶", importance=4)
    assert distinct.id not in {first.id, en_first.id, sub_first.id}

    # 5. Cross-category same content is NOT deduplicated
    same_text_fact = await memory_manager.add_memory("fact", "我喜欢喝乌龙茶", importance=3)
    assert same_text_fact.id != distinct.id

    all_rows = await memory_manager.list_memories(limit=50)
    assert len(all_rows) == 5

    # Verify total SQLite row count directly
    count_row = await db.fetchone("SELECT COUNT(*) AS cnt FROM memories")
    assert count_row is not None and int(count_row["cnt"]) == 5


# ---------------------------------------------------------------------------
# 5. Composite Scoring Order, Admission Filter, Top-5 Cap & Selective Refresh
# ---------------------------------------------------------------------------


async def test_composite_scoring_formula_order_and_recency_tiebreaker(
    db: Database,
) -> None:
    now = datetime(2026, 12, 15, 12, 0, 0, tzinfo=UTC)
    manager = MemoryManager(db, now_fn=lambda: now)

    # High overlap (1.0), low importance (2), recent (delta=0):
    # score = 0.55*1.0 + 0.30*(2/5) + 0.15*1.0 = 0.82
    high_overlap = await manager.add_memory(
        "preference",
        "我喜欢喝手冲耶加雪菲咖啡",
        importance=2,
        created_at=now,
        last_accessed_at=now,
    )

    # Zero overlap, max importance (5), recent (delta=0):
    # score = 0.55*0.0 + 0.30*(5/5) + 0.15*1.0 = 0.45
    high_imp_recent = await manager.add_memory(
        "schedule",
        "明天下午三点参加季度总结会",
        importance=5,
        created_at=now,
        last_accessed_at=now,
    )

    # Zero overlap, max importance (5), 14 days old (recency = 0.5):
    # score = 0.55*0.0 + 0.30*(5/5) + 0.15*0.5 = 0.375
    high_imp_older = await manager.add_memory(
        "schedule",
        "每周一提交研发周报",
        importance=5,
        created_at=now - timedelta(days=14),
        last_accessed_at=now - timedelta(days=14),
    )

    # Zero overlap, low importance (3 < 4) -> MUST be filtered out by admission rule
    await manager.add_memory(
        "fact",
        "家里养了一只橘猫",
        importance=3,
        created_at=now,
        last_accessed_at=now,
    )

    recalled = await manager.recall_memories("手冲耶加雪菲", top_k=5, now=now)
    assert [r.id for r in recalled] == [
        high_overlap.id,
        high_imp_recent.id,
        high_imp_older.id,
    ]
    assert recalled[0].score == pytest.approx(0.82, abs=1e-4)
    assert recalled[1].score == pytest.approx(0.45, abs=1e-4)
    assert recalled[2].score == pytest.approx(0.375, abs=1e-4)


async def test_recall_top_k_cap_and_selective_last_accessed_refresh(
    db: Database,
) -> None:
    now = datetime(2026, 12, 15, 12, 0, 0, tzinfo=UTC)
    manager = MemoryManager(db, now_fn=lambda: now)

    # Insert 7 distinct high-importance memories with staggered ages (0..6 days old)
    seeded = []
    topics = [
        "我喜欢喝冰美式咖啡",
        "我喜欢吃日式拉面",
        "我住在上海静安区",
        "我叫周明轩",
        "明天上午十点代码评审",
        "下周三去深圳出差",
        "每周日晚上跑步锻炼",
    ]
    for idx, text in enumerate(topics):
        ts = now - timedelta(days=idx + 1)
        rec = await manager.add_memory(
            "fact",
            text,
            importance=4,
            created_at=ts,
            last_accessed_at=ts,
            deduplicate=False,
        )
        seeded.append((rec, ts))

    # Recall Top 5 with an unrelated query -> newest 5 win by recency; oldest 2 stay unrefreshed
    recalled = await manager.recall_memories("毫无关系的词", top_k=5, now=now)
    assert len(recalled) == 5
    recalled_ids = {r.id for r in recalled}
    expected_top5_ids = {seeded[i][0].id for i in range(5)}
    assert recalled_ids == expected_top5_ids

    # Recalled rows have refreshed last_accessed_at; non-recalled rows keep their old timestamp
    for rec, old_ts in seeded:
        row = await db.fetchone("SELECT last_accessed_at FROM memories WHERE id = ?", (rec.id,))
        assert row is not None
        stored_ts = str(row["last_accessed_at"])
        old_ts_str = old_ts.strftime("%Y-%m-%d %H:%M:%S")
        if rec.id in recalled_ids:
            assert stored_ts != old_ts_str
        else:
            assert stored_ts == old_ts_str

    # top_k=0 safely returns []
    assert await manager.recall_memories("咖啡", top_k=0) == []


# ---------------------------------------------------------------------------
# 6. LLM Extraction Mode, Fenced JSON, Cap=3 & Graceful Heuristic Fallback
# ---------------------------------------------------------------------------


async def test_llm_extraction_mode_valid_json_fenced_and_max_three_cap(
    memory_manager: MemoryManager,
) -> None:
    payload = {
        "memories": [
            {"category": "preference", "content": "用户喜欢喝燕麦拿铁", "importance": 4},
            {"category": "fact", "content": "用户在杭州从事嵌入式开发", "importance": 5},
            {"category": "schedule", "content": "明天下午三点项目评审会", "importance": 9},
            {"category": "fact", "content": "第四条应被截断忽略", "importance": 4},
        ]
    }
    fenced = f"```json\n{json.dumps(payload, ensure_ascii=False)}\n```"
    fake_llm = _FakeJSONLLMAdapter(response=fenced)

    stored = await memory_manager.extract_and_store_async(
        "随便聊聊",
        "好的",
        llm_adapter=fake_llm,
        extractor_mode="auto",
    )
    assert fake_llm.call_count == 1
    assert len(stored) == 3
    assert [r.category for r in stored] == ["preference", "fact", "schedule"]
    # Importance clamped to [1, 5]
    assert stored[2].importance == 5

    # Explicit empty JSON list {"memories": []} is respected (no false heuristic fallback)
    empty_llm = _FakeJSONLLMAdapter(response='{"memories": []}')
    empty_res = await memory_manager.extract_and_store_async(
        "我最喜欢喝燕麦拿铁",
        "好呀",
        llm_adapter=empty_llm,
        extractor_mode="auto",
    )
    assert empty_llm.call_count == 1
    assert empty_res == []

    # extractor_mode="heuristic" bypasses even a real LLM adapter
    skipped_llm = _FakeJSONLLMAdapter(response='{"memories": []}')
    heur_res = await memory_manager.extract_and_store_async(
        "我叫林晓",
        "你好林晓",
        llm_adapter=skipped_llm,
        extractor_mode="heuristic",
    )
    assert skipped_llm.call_count == 0
    assert len(heur_res) == 1
    assert heur_res[0].category == "fact"


@pytest.mark.parametrize(
    "bad_llm",
    [
        _FakeJSONLLMAdapter(error=LLMError("HTTP 503 upstream error")),
        _FakeJSONLLMAdapter(error=RuntimeError("network reset")),
        _FakeJSONLLMAdapter(response="{not valid json"),
        _FakeJSONLLMAdapter(response=""),
        _FakeJSONLLMAdapter(response='{"wrong_key": []}'),
        _FakeJSONLLMAdapter(response='{"memories": [{"category": "unknown", "content": ""}]}'),
    ],
)
async def test_llm_extraction_gracefully_falls_back_to_heuristic(
    memory_manager: MemoryManager,
    bad_llm: _FakeJSONLLMAdapter,
) -> None:
    records = await memory_manager.extract_and_store_async(
        "我最喜欢喝燕麦拿铁",
        "记下来啦！",
        llm_adapter=bad_llm,
        extractor_mode="auto",
    )
    assert bad_llm.call_count == 1
    assert len(records) == 1
    assert records[0].category == "preference"
    assert records[0].content == "我最喜欢喝燕麦拿铁"
    assert records[0].importance == 4


async def test_llm_extraction_propagates_cancelled_error(
    memory_manager: MemoryManager,
) -> None:
    cancelling_llm = _FakeJSONLLMAdapter(error=asyncio.CancelledError())
    with pytest.raises(asyncio.CancelledError):
        await memory_manager.extract_and_store_async(
            "我最喜欢喝燕麦拿铁",
            "好的",
            llm_adapter=cancelling_llm,
            extractor_mode="auto",
        )


async def test_add_memory_and_list_memories_validation(
    memory_manager: MemoryManager,
) -> None:
    with pytest.raises(ValueError, match="Invalid memory category"):
        await memory_manager.add_memory("unknown", "hello", importance=3)

    with pytest.raises(ValueError, match="non-empty"):
        await memory_manager.add_memory("fact", "   ", importance=3)

    await memory_manager.add_memory("preference", "我喜欢喝拿铁", importance=4)
    await memory_manager.add_memory("schedule", "明天开会", importance=5)

    prefs = await memory_manager.list_memories(limit=10, category="preference")
    assert len(prefs) == 1
    assert prefs[0].category == "preference"
    assert await memory_manager.list_memories(limit=0) == []
