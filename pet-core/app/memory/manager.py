"""Tiered memory manager for pet-core (roadmap.md §1.2 & §1.3).

Handles global pet_state persistence, cross-device short-term conversation
sliding window with dual truncation (message count + char budget), and
P1-ready long-term memory recall/extraction interfaces.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from app.memory.db import Database
from app.pipeline.llm_adapter import MockLLMAdapter
from app.protocol.schemas import Emotion

logger = logging.getLogger(__name__)

_VALID_ROLES = frozenset({"user", "assistant", "system"})
VALID_MEMORY_CATEGORIES = frozenset({"preference", "fact", "schedule"})

RECALL_CANDIDATE_LIMIT: int = 200
DEDUP_JACCARD_THRESHOLD: float = 0.75
SCORE_WEIGHT_OVERLAP: float = 0.55
SCORE_WEIGHT_IMPORTANCE: float = 0.30
SCORE_WEIGHT_RECENCY: float = 0.15
RECENCY_HALF_LIFE_DAYS: float = 14.0
RECALL_HIGH_IMPORTANCE_THRESHOLD: int = 4
LLM_MAX_EXTRACTED_MEMORIES: int = 3
MAX_MEMORY_CONTENT_CHARS: int = 200

_CJK_RUN_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+")
_ASCII_WORD_RE = re.compile(r"[a-z0-9]+")
_SENTENCE_SPLIT_RE = re.compile(r"[。！？!?；;\n]+")
_CLAUSE_SPLIT_RE = re.compile(r"[，,]+")
_CODE_FENCE_RE = re.compile(r"^```(?:json)?\s*(.*?)\s*```$", re.DOTALL | re.IGNORECASE)

# Bilingual heuristic extraction rules aligned with docs/design/roadmap.md §1.3A.
_PREFERENCE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"我(?:最|很|非常|超|比较)?(?:喜欢|爱吃|爱喝|偏爱)\S+"),
    re.compile(r"我(?:(?:不|最不|讨厌)(?:喜欢|爱吃|爱喝)|讨厌)\S+"),
    re.compile(r"\bI\s+(?:really\s+|mostly\s+)?(?:like|love|prefer|dislike|hate)\s+\S+", re.I),
)

_FACT_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"我叫\S+"),
    re.compile(r"我是(?!不是|谁|哪位)\S+"),
    re.compile(r"我住在\S+"),
    re.compile(r"我的工作是\S+"),
    re.compile(r"我在.+?工作"),
    re.compile(r"\bMy\s+name\s+is\s+\S+", re.I),
    re.compile(r"\bI\s+work\s+(?:as|at)\s+\S+", re.I),
)

_SCHEDULE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"明天"),
    re.compile(r"后天"),
    re.compile(r"下周"),
    re.compile(r"每周"),
    re.compile(r"提醒我"),
    re.compile(r"点开会"),
    re.compile(r"评审会"),
    re.compile(r"\bRemind\s+me\s+\S+", re.I),
)

_LLM_EXTRACTION_SYSTEM_PROMPT: str = (
    "你是长期记忆提取器。请从单轮对话中提取 0~3 条值得长期记住的持久信息，"
    "分类仅限 preference（用户喜好/厌恶）、fact（个人身份/职业/居住地等事实）、"
    "schedule（日程/会议/提醒），重要度 importance 为 1~5 的整数。"
    "忽略一次性寒暄或无持久价值的内容。严格只输出合法 JSON 对象："
    '{"memories": [{"category": "preference|fact|schedule", '
    '"content": "简洁清晰的记忆陈述", "importance": 1..5}]}'
)


class _MalformedLLMExtractionError(ValueError):
    """Raised internally when LLM JSON extraction payload cannot be parsed safely."""


def _clamp_percent(value: float) -> float:
    return max(0.0, min(100.0, float(value)))


def _clamp_importance(value: int) -> int:
    return max(1, min(5, int(value)))


def _normalize_category(category: str) -> str:
    cleaned = category.strip().lower()
    if cleaned not in VALID_MEMORY_CATEGORIES:
        allowed = sorted(VALID_MEMORY_CATEGORIES)
        raise ValueError(f"Invalid memory category {category!r}; expected one of {allowed}")
    return cleaned


def _normalize_memory_content(content: str) -> str:
    cleaned = " ".join(content.strip().split())
    if len(cleaned) > MAX_MEMORY_CONTENT_CHARS:
        cleaned = cleaned[:MAX_MEMORY_CONTENT_CHARS].rstrip()
    return cleaned


def _normalize_for_substring(text: str) -> str:
    return " ".join(text.strip().lower().split())


def tokenize_bilingual(text: str) -> set[str]:
    """Zero-dependency bilingual tokenizer (roadmap.md §1.3B).

    Produces CJK character 2-grams (with single CJK character fallback for 1-char
    CJK segments) plus lowercase ASCII alphanumeric word tokens.
    """
    lowered = text.lower()
    tokens: set[str] = set(_ASCII_WORD_RE.findall(lowered))
    for segment in _CJK_RUN_RE.findall(lowered):
        if len(segment) == 1:
            tokens.add(segment)
        else:
            for idx in range(len(segment) - 1):
                tokens.add(segment[idx : idx + 2])
    return tokens


def jaccard_similarity(tokens_a: set[str], tokens_b: set[str]) -> float:
    """Compute Jaccard similarity |A & B| / |A | B| in [0.0, 1.0]."""
    if not tokens_a or not tokens_b:
        return 0.0
    union_size = len(tokens_a | tokens_b)
    if union_size == 0:
        return 0.0
    return len(tokens_a & tokens_b) / union_size


def compute_token_overlap(tokens_a: set[str], tokens_b: set[str]) -> float:
    """Compute overlap(m, q) = |T(m) & T(q)| / max(1, min(|T(m)|, |T(q)|))."""
    if not tokens_a or not tokens_b:
        return 0.0
    denom = max(1, min(len(tokens_a), len(tokens_b)))
    return len(tokens_a & tokens_b) / denom


def _is_duplicate_content(
    content_a: str,
    tokens_a: set[str],
    content_b: str,
    tokens_b: set[str],
) -> bool:
    """Check whether two same-category memories are duplicates (Jaccard >= 0.75 or substring)."""
    if jaccard_similarity(tokens_a, tokens_b) >= DEDUP_JACCARD_THRESHOLD:
        return True
    norm_a = _normalize_for_substring(content_a)
    norm_b = _normalize_for_substring(content_b)
    if norm_a and norm_b and (norm_a in norm_b or norm_b in norm_a):
        return True
    return False


def _format_sqlite_timestamp(dt: datetime) -> str:
    """Format a datetime as UTC 'YYYY-MM-DD HH:MM:SS' matching SQLite CURRENT_TIMESTAMP."""
    utc_dt = dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)
    return utc_dt.strftime("%Y-%m-%d %H:%M:%S")


def _parse_sqlite_timestamp(raw: str | datetime | None) -> datetime:
    """Parse SQLite DATETIME text into a UTC-aware datetime."""
    if raw is None:
        return datetime.now(UTC)
    if isinstance(raw, datetime):
        return raw.replace(tzinfo=UTC) if raw.tzinfo is None else raw.astimezone(UTC)
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        parsed = datetime.strptime(text, "%Y-%m-%d %H:%M:%S")
    return parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)


def _normalize_emotion(value: Emotion | str) -> str:
    return Emotion(value).value


@dataclass(slots=True)
class PetStateRecord:
    """Persisted singleton pet_state row (id = 1)."""

    current_emotion: Emotion
    energy: float
    affinity: float
    dnd_mode: bool
    last_active_at: datetime


@dataclass(slots=True)
class ConversationMessage:
    """Single row from the cross-device conversations table."""

    id: int
    turn_id: str
    device_id: str
    role: str
    content: str
    emotion: str | None
    created_at: datetime

    def to_llm_message(self) -> dict[str, str]:
        """Convert into OpenAI-compatible chat message dict."""
        return {"role": self.role, "content": self.content}


@dataclass(slots=True)
class MemoryRecord:
    """Long-term memory fact row (P1 recall/extraction schema)."""

    id: int
    category: str
    content: str
    importance: int
    created_at: datetime
    last_accessed_at: datetime
    score: float = 0.0


@dataclass(slots=True, frozen=True)
class ExtractedMemory:
    """Candidate long-term memory produced prior to DB deduplication/storage."""

    category: str
    content: str
    importance: int


def _match_clause_rule(clause: str) -> tuple[str, int, int] | None:
    """Match a single text clause against bilingual heuristic rules.

    Returns `(category, importance, match_start)` or None if no rule matches.
    """
    for pattern in _SCHEDULE_PATTERNS:
        m = pattern.search(clause)
        if m is not None:
            return ("schedule", 5, m.start())
    for pattern in _PREFERENCE_PATTERNS:
        m = pattern.search(clause)
        if m is not None:
            return ("preference", 4, m.start())
    for pattern in _FACT_PATTERNS:
        m = pattern.search(clause)
        if m is not None:
            return ("fact", 4, m.start())
    return None


def extract_memories_heuristic(
    user_text: str,
    assistant_text: str = "",
) -> list[ExtractedMemory]:
    """Deterministically extract bilingual memories via regex rules (roadmap.md §1.3A)."""
    _ = assistant_text
    cleaned_input = user_text.strip()
    if not cleaned_input:
        return []

    extracted: list[ExtractedMemory] = []

    for raw_sentence in _SENTENCE_SPLIT_RE.split(cleaned_input):
        sentence = _normalize_memory_content(raw_sentence)
        if not sentence:
            continue

        clauses = [
            _normalize_memory_content(c)
            for c in _CLAUSE_SPLIT_RE.split(sentence)
            if c.strip()
        ]
        if not clauses:
            continue

        clause_matches: list[tuple[str, str, int, int]] = []
        for clause in clauses:
            matched = _match_clause_rule(clause)
            if matched is not None:
                category, importance, start_idx = matched
                clause_matches.append((clause, category, importance, start_idx))

        if not clause_matches:
            continue

        # When every matched clause in a sentence belongs to `schedule`, keep the full
        # sentence so time qualifiers and reminder targets stay together.
        if all(cat == "schedule" for _, cat, _, _ in clause_matches):
            extracted.append(
                ExtractedMemory(category="schedule", content=sentence, importance=5)
            )
            continue

        for clause, category, importance, start_idx in clause_matches:
            if category == "schedule":
                snippet = clause
            else:
                # Preference/fact patterns anchor at the subject ("我...", "I...", "My name..."),
                # so slicing from match start cleanly strips leading filler like "其实" or "and ".
                snippet = _normalize_memory_content(clause[start_idx:])
            if snippet:
                extracted.append(
                    ExtractedMemory(
                        category=category,
                        content=snippet,
                        importance=importance,
                    )
                )

    return extracted


def _parse_llm_extraction_json(raw_text: Any) -> list[ExtractedMemory]:
    """Parse and validate LLM JSON completion payload into 0..3 ExtractedMemory entries."""
    if not isinstance(raw_text, str):
        raise _MalformedLLMExtractionError("LLM extraction response is not a string")

    cleaned = raw_text.strip()
    if not cleaned:
        raise _MalformedLLMExtractionError("LLM extraction response is empty")

    fence_match = _CODE_FENCE_RE.match(cleaned)
    if fence_match is not None:
        cleaned = fence_match.group(1).strip()

    try:
        payload = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise _MalformedLLMExtractionError(f"Invalid JSON from LLM: {exc.msg}") from exc

    if isinstance(payload, dict):
        if "memories" not in payload or not isinstance(payload["memories"], list):
            raise _MalformedLLMExtractionError("JSON object missing list field 'memories'")
        raw_items = payload["memories"]
    elif isinstance(payload, list):
        raw_items = payload
    else:
        raise _MalformedLLMExtractionError("JSON root must be an object or list")

    if not raw_items:
        return []

    results: list[ExtractedMemory] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        raw_cat = item.get("category")
        raw_content = item.get("content")
        raw_imp = item.get("importance", 3)
        if not isinstance(raw_cat, str) or not isinstance(raw_content, str):
            continue
        category = raw_cat.strip().lower()
        if category not in VALID_MEMORY_CATEGORIES:
            continue
        content = _normalize_memory_content(raw_content)
        if not content:
            continue
        if isinstance(raw_imp, bool):
            continue
        try:
            importance = _clamp_importance(int(raw_imp))
        except (TypeError, ValueError):
            continue

        results.append(
            ExtractedMemory(
                category=category,
                content=content,
                importance=importance,
            )
        )
        if len(results) >= LLM_MAX_EXTRACTED_MEMORIES:
            break

    if not results:
        raise _MalformedLLMExtractionError("Non-empty LLM memories list contained no valid items")
    return results


def _is_llm_extractor_capable(llm_adapter: Any) -> bool:
    """Return True when llm_adapter supports real complete_json calls (not MockLLMAdapter)."""
    if llm_adapter is None:
        return False
    if isinstance(llm_adapter, MockLLMAdapter):
        return False
    return callable(getattr(llm_adapter, "complete_json", None))


def format_memories_for_prompt(memories: Sequence[MemoryRecord]) -> str:
    """Format recalled long-term memories for System Prompt injection (roadmap.md §1.3)."""
    if not memories:
        return ""
    lines = ["[长期记忆（仅在自然相关时参考，不要生硬复述）]"]
    for item in memories:
        lines.append(f"- [{item.category}] {item.content}")
    return "\n".join(lines)


class MemoryManager:
    """Manages persistent pet state, short-term sliding window, and P1 long-term memory."""

    def __init__(
        self,
        db: Database,
        *,
        default_window_messages: int = 20,
        default_window_max_chars: int = 4000,
        default_top_k: int = 5,
        default_extractor_mode: str = "auto",
        now_fn: Callable[[], datetime] | None = None,
    ) -> None:
        self.db = db
        self.default_window_messages = default_window_messages
        self.default_window_max_chars = default_window_max_chars
        self.default_top_k = default_top_k
        self.default_extractor_mode = default_extractor_mode
        self._now_fn: Callable[[], datetime] = now_fn or (lambda: datetime.now(UTC))

    # ------------------------------------------------------------------
    # Global pet_state persistence (singleton id = 1)
    # ------------------------------------------------------------------

    async def get_pet_state(self) -> PetStateRecord:
        """Load the singleton pet_state row, ensuring it exists."""
        row = await self.db.fetchone(
            """
            SELECT current_emotion, energy, affinity, dnd_mode, last_active_at
            FROM pet_state
            WHERE id = 1
            """
        )
        if row is None:
            await self.db.execute("INSERT OR IGNORE INTO pet_state (id) VALUES (1)")
            row = await self.db.fetchone(
                """
                SELECT current_emotion, energy, affinity, dnd_mode, last_active_at
                FROM pet_state
                WHERE id = 1
                """
            )
            if row is None:
                raise RuntimeError("Failed to initialize singleton pet_state row (id=1)")

        try:
            emotion = Emotion(row["current_emotion"])
        except ValueError:
            emotion = Emotion.IDLE

        return PetStateRecord(
            current_emotion=emotion,
            energy=float(row["energy"]),
            affinity=float(row["affinity"]),
            dnd_mode=bool(row["dnd_mode"]),
            last_active_at=_parse_sqlite_timestamp(row["last_active_at"]),
        )

    async def update_pet_state(
        self,
        *,
        current_emotion: Emotion | str | None = None,
        energy: float | None = None,
        affinity: float | None = None,
        dnd_mode: bool | None = None,
        last_active_at: datetime | None = None,
    ) -> PetStateRecord:
        """Persist partial or full updates to singleton pet_state (id = 1).

        Maps Python bool dnd_mode to SQLite INTEGER 0/1 and clamps energy/affinity
        to [0.0, 100.0].
        """
        assignments: list[str] = []
        params: list[Any] = []

        if current_emotion is not None:
            assignments.append("current_emotion = ?")
            params.append(_normalize_emotion(current_emotion))
        if energy is not None:
            assignments.append("energy = ?")
            params.append(_clamp_percent(energy))
        if affinity is not None:
            assignments.append("affinity = ?")
            params.append(_clamp_percent(affinity))
        if dnd_mode is not None:
            assignments.append("dnd_mode = ?")
            params.append(1 if dnd_mode else 0)
        if last_active_at is not None:
            assignments.append("last_active_at = ?")
            params.append(_format_sqlite_timestamp(last_active_at))

        if assignments:
            sql = f"UPDATE pet_state SET {', '.join(assignments)} WHERE id = 1"
            async with self.db.transaction() as conn:
                await conn.execute("INSERT OR IGNORE INTO pet_state (id) VALUES (1)")
                await conn.execute(sql, params)

        return await self.get_pet_state()

    # ------------------------------------------------------------------
    # Short-term cross-device conversations & sliding window
    # ------------------------------------------------------------------

    async def add_message(
        self,
        *,
        turn_id: str,
        device_id: str,
        role: str,
        content: str,
        emotion: Emotion | str | None = None,
        created_at: datetime | None = None,
    ) -> int:
        """Append a single message to the global conversations table."""
        if role not in _VALID_ROLES:
            raise ValueError(f"Invalid conversation role {role!r}; expected one of {_VALID_ROLES}")

        emotion_value = _normalize_emotion(emotion) if emotion is not None else None
        if created_at is not None:
            return await self.db.execute(
                """
                INSERT INTO conversations (turn_id, device_id, role, content, emotion, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    turn_id,
                    device_id,
                    role,
                    content,
                    emotion_value,
                    _format_sqlite_timestamp(created_at),
                ),
            )

        return await self.db.execute(
            """
            INSERT INTO conversations (turn_id, device_id, role, content, emotion)
            VALUES (?, ?, ?, ?, ?)
            """,
            (turn_id, device_id, role, content, emotion_value),
        )

    async def save_conversation_turn(
        self,
        *,
        turn_id: str,
        device_id: str,
        user_text: str,
        assistant_text: str = "",
        assistant_emotion: Emotion | str | None = None,
        interrupted: bool = False,
    ) -> tuple[int, int | None]:
        """Persist a completed or interrupted L2 turn atomically (roadmap.md §1.2).

        - Always stores the user utterance.
        - Stores assistant plain spoken text (stripped of [emotion|action] prefix).
        - If interrupted and assistant_text is non-empty, appends ' [interrupted]'.
        - If assistant_text is empty/blank, skips writing an empty assistant row.
        """
        cleaned_assistant = assistant_text.strip()
        final_assistant: str | None = None
        if cleaned_assistant:
            if interrupted and not cleaned_assistant.endswith("[interrupted]"):
                final_assistant = f"{cleaned_assistant} [interrupted]"
            else:
                final_assistant = cleaned_assistant

        emotion_value = (
            _normalize_emotion(assistant_emotion)
            if assistant_emotion is not None
            else None
        )

        async with self.db.transaction() as conn:
            async with conn.execute(
                """
                INSERT INTO conversations (turn_id, device_id, role, content, emotion)
                VALUES (?, ?, 'user', ?, NULL)
                """,
                (turn_id, device_id, user_text),
            ) as user_cursor:
                user_row_id = user_cursor.lastrowid or 0

            assistant_row_id: int | None = None
            if final_assistant is not None:
                async with conn.execute(
                    """
                    INSERT INTO conversations (turn_id, device_id, role, content, emotion)
                    VALUES (?, ?, 'assistant', ?, ?)
                    """,
                    (turn_id, device_id, final_assistant, emotion_value),
                ) as assistant_cursor:
                    assistant_row_id = assistant_cursor.lastrowid or 0

        return user_row_id, assistant_row_id

    async def get_sliding_window(
        self,
        max_messages: int | None = None,
        max_chars: int | None = None,
    ) -> list[ConversationMessage]:
        """Load recent cross-device conversation history with dual threshold truncation.

        - Does NOT filter by device_id so memory continues seamlessly across devices.
        - Fetches newest messages up to `max_messages`, accumulates backwards while
          keeping total character length within `max_chars`, then reverses into
          chronological order (oldest -> newest).
        """
        msg_limit = self.default_window_messages if max_messages is None else max_messages
        char_limit = self.default_window_max_chars if max_chars is None else max_chars
        if msg_limit <= 0 or char_limit <= 0:
            return []

        rows = await self.db.fetchall(
            """
            SELECT id, turn_id, device_id, role, content, emotion, created_at
            FROM conversations
            ORDER BY created_at DESC, id DESC
            LIMIT ?
            """,
            (msg_limit,),
        )

        selected: list[ConversationMessage] = []
        total_chars = 0
        for row in rows:
            content = str(row["content"])
            if total_chars + len(content) > char_limit:
                break
            selected.append(
                ConversationMessage(
                    id=int(row["id"]),
                    turn_id=str(row["turn_id"]),
                    device_id=str(row["device_id"]),
                    role=str(row["role"]),
                    content=content,
                    emotion=row["emotion"],
                    created_at=_parse_sqlite_timestamp(row["created_at"]),
                )
            )
            total_chars += len(content)

        selected.reverse()
        return selected

    # ------------------------------------------------------------------
    # P1 Long-Term Memory Storage, Extraction, Deduplication & Top-5 Recall
    # ------------------------------------------------------------------

    @staticmethod
    def _row_to_memory_record(row: Any, *, score: float = 0.0) -> MemoryRecord:
        return MemoryRecord(
            id=int(row["id"]),
            category=str(row["category"]),
            content=str(row["content"]),
            importance=int(row["importance"]),
            created_at=_parse_sqlite_timestamp(row["created_at"]),
            last_accessed_at=_parse_sqlite_timestamp(row["last_accessed_at"]),
            score=score,
        )

    async def list_memories(
        self,
        limit: int = RECALL_CANDIDATE_LIMIT,
        *,
        category: str | None = None,
    ) -> list[MemoryRecord]:
        """List stored long-term memories ordered by importance and recency."""
        if limit <= 0:
            return []

        if category is not None:
            norm_cat = _normalize_category(category)
            rows = await self.db.fetchall(
                """
                SELECT id, category, content, importance, created_at, last_accessed_at
                FROM memories
                WHERE category = ?
                ORDER BY importance DESC, last_accessed_at DESC, id DESC
                LIMIT ?
                """,
                (norm_cat, limit),
            )
        else:
            rows = await self.db.fetchall(
                """
                SELECT id, category, content, importance, created_at, last_accessed_at
                FROM memories
                ORDER BY importance DESC, last_accessed_at DESC, id DESC
                LIMIT ?
                """,
                (limit,),
            )

        return [self._row_to_memory_record(row) for row in rows]

    async def add_memory(
        self,
        category: str,
        content: str,
        importance: int = 1,
        *,
        created_at: datetime | None = None,
        last_accessed_at: datetime | None = None,
        deduplicate: bool = True,
    ) -> MemoryRecord:
        """Insert or idempotently deduplicate a long-term memory record (roadmap.md §1.3A).

        When `deduplicate=True` (default), compares against existing rows in the same
        `category` via bilingual token Jaccard similarity (>= 0.75) or substring
        containment. On match, updates `importance = MAX(old, new)` and refreshes
        `last_accessed_at = CURRENT_TIMESTAMP` without creating a duplicate row.
        """
        norm_cat = _normalize_category(category)
        cleaned_content = _normalize_memory_content(content)
        if not cleaned_content:
            raise ValueError("Memory content must be non-empty")
        clamped_importance = _clamp_importance(importance)

        async with self.db.transaction() as conn:
            if deduplicate:
                async with conn.execute(
                    """
                    SELECT id, category, content, importance, created_at, last_accessed_at
                    FROM memories
                    WHERE category = ?
                    ORDER BY importance DESC, last_accessed_at DESC, id DESC
                    """,
                    (norm_cat,),
                ) as cursor:
                    existing_rows = list(await cursor.fetchall())

                cand_tokens = tokenize_bilingual(cleaned_content)
                best_match_id: int | None = None
                best_similarity = -1.0

                for row in existing_rows:
                    existing_content = str(row["content"])
                    existing_tokens = tokenize_bilingual(existing_content)
                    if _is_duplicate_content(
                        cleaned_content,
                        cand_tokens,
                        existing_content,
                        existing_tokens,
                    ):
                        sim = jaccard_similarity(cand_tokens, existing_tokens)
                        if sim > best_similarity:
                            best_similarity = sim
                            best_match_id = int(row["id"])

                if best_match_id is not None:
                    if last_accessed_at is not None:
                        await conn.execute(
                            """
                            UPDATE memories
                            SET importance = MAX(importance, ?),
                                last_accessed_at = ?
                            WHERE id = ?
                            """,
                            (
                                clamped_importance,
                                _format_sqlite_timestamp(last_accessed_at),
                                best_match_id,
                            ),
                        )
                    else:
                        await conn.execute(
                            """
                            UPDATE memories
                            SET importance = MAX(importance, ?),
                                last_accessed_at = CURRENT_TIMESTAMP
                            WHERE id = ?
                            """,
                            (clamped_importance, best_match_id),
                        )
                    async with conn.execute(
                        """
                        SELECT id, category, content, importance, created_at, last_accessed_at
                        FROM memories
                        WHERE id = ?
                        """,
                        (best_match_id,),
                    ) as row_cursor:
                        updated_row = await row_cursor.fetchone()
                    if updated_row is None:
                        raise RuntimeError(f"Deduplicated memory row id={best_match_id} missing")
                    return self._row_to_memory_record(updated_row)

            # Insert new row (supporting explicit timestamps for deterministic testing).
            columns = ["category", "content", "importance"]
            values: list[Any] = [norm_cat, cleaned_content, clamped_importance]
            if created_at is not None:
                columns.append("created_at")
                values.append(_format_sqlite_timestamp(created_at))
            if last_accessed_at is not None:
                columns.append("last_accessed_at")
                values.append(_format_sqlite_timestamp(last_accessed_at))

            placeholders = ", ".join("?" for _ in columns)
            col_sql = ", ".join(columns)
            async with conn.execute(
                f"INSERT INTO memories ({col_sql}) VALUES ({placeholders})",
                values,
            ) as insert_cursor:
                new_id = insert_cursor.lastrowid or 0

            async with conn.execute(
                """
                SELECT id, category, content, importance, created_at, last_accessed_at
                FROM memories
                WHERE id = ?
                """,
                (new_id,),
            ) as fetch_cursor:
                inserted_row = await fetch_cursor.fetchone()
            if inserted_row is None:
                raise RuntimeError(f"Failed to read newly inserted memory row id={new_id}")
            return self._row_to_memory_record(inserted_row)

    async def recall_memories(
        self,
        query: str,
        top_k: int | None = None,
        *,
        now: datetime | None = None,
    ) -> list[MemoryRecord]:
        """Recall top-K relevant long-term memories using bilingual composite scoring.

        Implements roadmap.md §1.3B:
        - Fetches up to 200 candidate rows ordered by `importance DESC, last_accessed_at DESC`.
        - Scores each candidate via:
          `0.55 * overlap(m, q) + 0.30 * (importance / 5.0) + 0.15 * (1 / (1 + delta_days / 14))`
        - Keeps candidates with `overlap > 0` OR `importance >= 4`, sorts descending by score,
          takes Top `top_k` (default 5), and batch-updates `last_accessed_at = CURRENT_TIMESTAMP`.
        """
        limit = self.default_top_k if top_k is None else top_k
        if limit <= 0:
            return []

        rows = await self.db.fetchall(
            """
            SELECT id, category, content, importance, created_at, last_accessed_at
            FROM memories
            ORDER BY importance DESC, last_accessed_at DESC, id DESC
            LIMIT ?
            """,
            (RECALL_CANDIDATE_LIMIT,),
        )
        if not rows:
            return []

        raw_now = self._now_fn() if now is None else now
        now_utc = raw_now.replace(tzinfo=UTC) if raw_now.tzinfo is None else raw_now.astimezone(UTC)
        query_tokens = tokenize_bilingual(query)

        scored: list[MemoryRecord] = []
        for row in rows:
            record = self._row_to_memory_record(row)
            mem_tokens = tokenize_bilingual(record.content)
            overlap = compute_token_overlap(mem_tokens, query_tokens)
            if overlap <= 0.0 and record.importance < RECALL_HIGH_IMPORTANCE_THRESHOLD:
                continue

            delta_days = max(
                0.0,
                (now_utc - record.last_accessed_at).total_seconds() / 86400.0,
            )
            recency = 1.0 / (1.0 + delta_days / RECENCY_HALF_LIFE_DAYS)
            record.score = (
                SCORE_WEIGHT_OVERLAP * overlap
                + SCORE_WEIGHT_IMPORTANCE * (record.importance / 5.0)
                + SCORE_WEIGHT_RECENCY * recency
            )
            scored.append(record)

        if not scored:
            return []

        scored.sort(
            key=lambda item: (item.score, item.importance, item.last_accessed_at, item.id),
            reverse=True,
        )
        recalled = scored[:limit]

        recalled_ids = [item.id for item in recalled]
        placeholders = ", ".join("?" for _ in recalled_ids)
        async with self.db.transaction() as conn:
            await conn.execute(
                f"UPDATE memories SET last_accessed_at = CURRENT_TIMESTAMP "
                f"WHERE id IN ({placeholders})",
                recalled_ids,
            )
            async with conn.execute(
                f"SELECT id, last_accessed_at FROM memories WHERE id IN ({placeholders})",
                recalled_ids,
            ) as cursor:
                refreshed_rows = list(await cursor.fetchall())

        ts_by_id = {
            int(row["id"]): _parse_sqlite_timestamp(row["last_accessed_at"])
            for row in refreshed_rows
        }
        for item in recalled:
            if item.id in ts_by_id:
                item.last_accessed_at = ts_by_id[item.id]

        return recalled

    async def extract_and_store_async(
        self,
        user_text: str,
        assistant_text: str = "",
        llm_adapter: Any = None,
        extractor_mode: str | None = None,
    ) -> list[MemoryRecord]:
        """Asynchronously extract and deduplicate long-term memories from a conversation turn.

        Implements dual-mode extraction per roadmap.md §1.3A:
        - LLM mode: when `llm_adapter` is a non-mock LLM supporting `complete_json` and
          `extractor_mode != "heuristic"`, extracts 0..3 structured JSON memories and
          gracefully falls back to heuristic rules on any exception or malformed JSON.
        - Heuristic mode: deterministic bilingual regex extraction (`preference`, `fact`,
          `schedule`) with idempotent Jaccard/substring deduplication.
        """
        cleaned_user = user_text.strip()
        if not cleaned_user:
            return []

        mode = (extractor_mode or self.default_extractor_mode or "auto").strip().lower()
        if mode not in {"auto", "llm", "heuristic"}:
            logger.warning("Unknown memory extractor_mode=%r; falling back to 'auto'", mode)
            mode = "auto"

        candidates: list[ExtractedMemory] | None = None
        if mode != "heuristic" and _is_llm_extractor_capable(llm_adapter):
            messages = [
                {"role": "system", "content": _LLM_EXTRACTION_SYSTEM_PROMPT},
                {
                    "role": "user",
                    "content": (
                        f"用户输入: {cleaned_user}\n"
                        f"助手回复: {assistant_text.strip()}"
                    ),
                },
            ]
            try:
                raw_json = await llm_adapter.complete_json(messages)
                candidates = _parse_llm_extraction_json(raw_json)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning(
                    "LLM long-term memory extraction failed (%s); falling back to heuristic mode",
                    exc,
                )
                candidates = None

        if candidates is None:
            candidates = extract_memories_heuristic(cleaned_user, assistant_text)

        if not candidates:
            return []

        stored_by_id: dict[int, MemoryRecord] = {}
        stored_order: list[int] = []
        for cand in candidates:
            record = await self.add_memory(
                cand.category,
                cand.content,
                cand.importance,
                deduplicate=True,
            )
            if record.id not in stored_by_id:
                stored_order.append(record.id)
            stored_by_id[record.id] = record

        return [stored_by_id[mem_id] for mem_id in stored_order]
