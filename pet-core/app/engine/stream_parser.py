"""Streaming [emotion:<e>|action:<a>] prefix parser and asymmetric TTS sentence chunker.

Strictly aligned with docs/design/protocol.md §5.1, §5.2, and §5.3.
"""

from __future__ import annotations

import logging
import re
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from enum import StrEnum

from app.protocol.schemas import Action, Emotion

logger = logging.getLogger(__name__)

# Lenient prefix regex per protocol.md §5.1 (case-insensitive & whitespace-tolerant)
PREFIX_RE = re.compile(
    r"^\s*\[\s*emotion\s*:\s*([a-zA-Z_]+)\s*\|\s*action\s*:\s*([a-zA-Z_]+)\s*\]\s*",
    re.IGNORECASE,
)

# Detects malformed bracket tags starting with [emotion or [action so TTS never speaks raw tags
MALFORMED_META_TAG_RE = re.compile(
    r"^\s*\[\s*(?:emotion|action)\b[^\]]*\]\s*",
    re.IGNORECASE,
)

STRONG_PUNCTUATION: frozenset[str] = frozenset({"。", "！", "？", "；", "\n", "!", "?", ";"})
WEAK_PUNCTUATION: frozenset[str] = frozenset({"，", ",", "、", "：", ":"})
CLOSING_QUOTES: frozenset[str] = frozenset({"”", "’", '"', "'", "」", "』", ")", "）"})

DEFAULT_MAX_PREFIX_CHARS: int = 64
DEFAULT_PREFIX_TIMEOUT_SEC: float = 1.5
DEFAULT_FIRST_WEAK_MIN_CHARS: int = 8
DEFAULT_LATER_WEAK_MIN_CHARS: int = 16
DEFAULT_MAX_CHUNK_CHARS: int = 48


class ParserState(StrEnum):
    """Three-state streaming parser lifecycle (protocol.md §5.2)."""

    PARSING_PREFIX = "parsing_prefix"
    STREAMING_BODY = "streaming_body"
    DONE = "done"


@dataclass(slots=True)
class PrefixResult:
    """Resolved emotion and action parsed from the leading metadata prefix."""

    emotion: Emotion = Emotion.IDLE
    action: Action = Action.NONE
    fallback: bool = False
    raw_prefix: str | None = None


@dataclass(slots=True)
class ParseOutput:
    """Incremental parser output for a single feed(), check_timeout(), or flush() call."""

    prefix: PrefixResult | None = None
    text_delta: str = ""
    sentences: list[str] = field(default_factory=list)


class StreamParser:
    """Incremental LLM stream parser with prefix stripping and TTS sentence chunking.

    Transitions cleanly through `PARSING_PREFIX` -> `STREAMING_BODY` -> `DONE`.
    Produces both incremental `text_delta` chunks for real-time UI speech bubbles and
    punctuation-sliced `sentences` for low-latency streaming TTS.
    """

    def __init__(
        self,
        *,
        max_prefix_chars: int = DEFAULT_MAX_PREFIX_CHARS,
        prefix_timeout_sec: float = DEFAULT_PREFIX_TIMEOUT_SEC,
        first_weak_min_chars: int = DEFAULT_FIRST_WEAK_MIN_CHARS,
        later_weak_min_chars: int = DEFAULT_LATER_WEAK_MIN_CHARS,
        max_chunk_chars: int = DEFAULT_MAX_CHUNK_CHARS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._max_prefix_chars = max_prefix_chars
        self._prefix_timeout_sec = prefix_timeout_sec
        self._first_weak_min_chars = first_weak_min_chars
        self._later_weak_min_chars = later_weak_min_chars
        self._max_chunk_chars = max_chunk_chars
        self._clock = clock

        self._state: ParserState = ParserState.PARSING_PREFIX
        self._prefix: PrefixResult | None = None
        self._prefix_buf: str = ""
        self._first_token_at: float | None = None
        self._strip_leading_body_ws: bool = False

        self._tts_buf: str = ""
        self._full_text_parts: list[str] = []
        self._emitted_sentences: int = 0

    # ------------------------------------------------------------------
    # Inspection properties
    # ------------------------------------------------------------------

    @property
    def state(self) -> ParserState:
        return self._state

    @property
    def prefix(self) -> PrefixResult | None:
        return self._prefix

    @property
    def emotion(self) -> Emotion:
        return self._prefix.emotion if self._prefix is not None else Emotion.IDLE

    @property
    def action(self) -> Action:
        return self._prefix.action if self._prefix is not None else Action.NONE

    @property
    def full_text(self) -> str:
        return "".join(self._full_text_parts)

    @property
    def sentence_count(self) -> int:
        return self._emitted_sentences

    # ------------------------------------------------------------------
    # Public streaming API
    # ------------------------------------------------------------------

    def feed(self, token: str) -> ParseOutput:
        """Consume the next LLM token chunk and emit any resolved prefix, delta, and sentences."""
        if self._state == ParserState.DONE or not token:
            return ParseOutput()

        if self._state == ParserState.STREAMING_BODY:
            return self._consume_body(token, newly_resolved_prefix=None)

        # State == PARSING_PREFIX
        now = self._clock()
        if self._first_token_at is None:
            self._first_token_at = now

        self._prefix_buf += token
        return self._try_resolve_prefix(now=now)

    def check_timeout(self) -> ParseOutput:
        """Fallback if prefix parsing exceeds `prefix_timeout_sec` without closing `]`."""
        if self._state != ParserState.PARSING_PREFIX or self._first_token_at is None:
            return ParseOutput()

        elapsed = self._clock() - self._first_token_at
        if elapsed < self._prefix_timeout_sec:
            return ParseOutput()

        logger.warning(
            "StreamParser prefix timed out after %.3fs without closing ']'; falling back",
            elapsed,
        )
        return self._fallback_flush_prefix_buf()

    def flush(self) -> ParseOutput:
        """Finalize stream parsing and emit any remaining buffered text and TTS sentence."""
        if self._state == ParserState.DONE:
            return ParseOutput()

        resolved_prefix: PrefixResult | None = None
        text_delta = ""
        sentences: list[str] = []

        if self._state == ParserState.PARSING_PREFIX:
            out = self._fallback_flush_prefix_buf()
            resolved_prefix = out.prefix
            text_delta = out.text_delta
            sentences.extend(out.sentences)

        remaining = self._tts_buf.strip()
        self._tts_buf = ""
        if remaining:
            sentences.append(remaining)
            self._emitted_sentences += 1

        self._state = ParserState.DONE
        return ParseOutput(
            prefix=resolved_prefix,
            text_delta=text_delta,
            sentences=sentences,
        )

    # ------------------------------------------------------------------
    # Internal prefix state machine (protocol.md §5.1 & §5.2)
    # ------------------------------------------------------------------

    def _try_resolve_prefix(self, *, now: float) -> ParseOutput:
        stripped = self._prefix_buf.lstrip()

        # Only whitespace received so far: keep buffering unless length or timeout exceeded.
        if not stripped:
            if len(self._prefix_buf) > self._max_prefix_chars:
                logger.warning(
                    "StreamParser prefix buffer exceeded %d whitespace chars",
                    self._max_prefix_chars,
                )
                return self._fallback_flush_prefix_buf()
            if (
                self._first_token_at is not None
                and (now - self._first_token_at) >= self._prefix_timeout_sec
            ):
                return self._fallback_flush_prefix_buf()
            return ParseOutput()

        # Fast-path exit when first non-whitespace character is not '[' (zero wait delay).
        if not stripped.startswith("["):
            return self._fallback_flush_prefix_buf()

        close_idx = self._prefix_buf.find("]")

        # Case A: Closing ']' found within allowed prefix length.
        if close_idx != -1 and close_idx < self._max_prefix_chars:
            match = PREFIX_RE.match(self._prefix_buf)
            if match is not None:
                raw_emotion = match.group(1).lower()
                raw_action = match.group(2).lower()
                emotion, emotion_fallback = self._parse_emotion(raw_emotion)
                action, action_fallback = self._parse_action(raw_action)
                raw_tag = self._prefix_buf[: close_idx + 1].strip()
                prefix_res = PrefixResult(
                    emotion=emotion,
                    action=action,
                    fallback=emotion_fallback or action_fallback,
                    raw_prefix=raw_tag,
                )
                remainder = self._prefix_buf[match.end() :]
                self._prefix_buf = ""
                self._prefix = prefix_res
                self._state = ParserState.STREAMING_BODY
                self._strip_leading_body_ws = not bool(remainder)
                return self._consume_body(remainder, newly_resolved_prefix=prefix_res)

            # Malformed bracket starting with [emotion or [action: drop tag so TTS never reads it.
            malformed = MALFORMED_META_TAG_RE.match(self._prefix_buf)
            if malformed is not None:
                raw_tag = self._prefix_buf[: close_idx + 1].strip()
                logger.warning("Discarding malformed LLM metadata prefix: %r", raw_tag)
                prefix_res = PrefixResult(
                    emotion=Emotion.IDLE,
                    action=Action.NONE,
                    fallback=True,
                    raw_prefix=raw_tag,
                )
                remainder = self._prefix_buf[malformed.end() :]
                self._prefix_buf = ""
                self._prefix = prefix_res
                self._state = ParserState.STREAMING_BODY
                self._strip_leading_body_ws = not bool(remainder)
                return self._consume_body(remainder, newly_resolved_prefix=prefix_res)

            # Regular bracketed prose (e.g. "[笑]今天开心"): pass through intact as spoken body.
            return self._fallback_flush_prefix_buf()

        # Case B: No ']' within max_prefix_chars -> over-length fallback.
        if len(self._prefix_buf) > self._max_prefix_chars or close_idx >= self._max_prefix_chars:
            logger.warning(
                "StreamParser prefix exceeded %d chars without closing ']'; falling back",
                self._max_prefix_chars,
            )
            return self._fallback_flush_prefix_buf()

        # Case C: Prefix streaming timeout exceeded before ']' arrived.
        if (
            self._first_token_at is not None
            and (now - self._first_token_at) >= self._prefix_timeout_sec
        ):
            logger.warning(
                "StreamParser prefix timed out after %.3fs; falling back",
                now - self._first_token_at,
            )
            return self._fallback_flush_prefix_buf()

        return ParseOutput()

    def _fallback_flush_prefix_buf(self) -> ParseOutput:
        buffered = self._prefix_buf
        self._prefix_buf = ""
        prefix_res = PrefixResult(
            emotion=Emotion.IDLE,
            action=Action.NONE,
            fallback=True,
            raw_prefix=None,
        )
        self._prefix = prefix_res
        self._state = ParserState.STREAMING_BODY
        self._strip_leading_body_ws = False
        return self._consume_body(buffered, newly_resolved_prefix=prefix_res)

    @staticmethod
    def _parse_emotion(raw_value: str) -> tuple[Emotion, bool]:
        try:
            return Emotion(raw_value), False
        except ValueError:
            logger.warning("Unknown LLM prefix emotion %r; falling back to 'idle'", raw_value)
            return Emotion.IDLE, True

    @staticmethod
    def _parse_action(raw_value: str) -> tuple[Action, bool]:
        try:
            return Action(raw_value), False
        except ValueError:
            logger.warning("Unknown LLM prefix action %r; falling back to 'none'", raw_value)
            return Action.NONE, True

    # ------------------------------------------------------------------
    # Body accumulation & asymmetric punctuation chunker (protocol.md §5.3)
    # ------------------------------------------------------------------

    def _consume_body(
        self,
        text: str,
        *,
        newly_resolved_prefix: PrefixResult | None,
    ) -> ParseOutput:
        if not text:
            return ParseOutput(prefix=newly_resolved_prefix)

        if self._strip_leading_body_ws:
            stripped = text.lstrip()
            if not stripped:
                return ParseOutput(prefix=newly_resolved_prefix)
            text = stripped
            self._strip_leading_body_ws = False

        self._full_text_parts.append(text)
        self._tts_buf += text
        sentences = self._extract_sentences()
        return ParseOutput(
            prefix=newly_resolved_prefix,
            text_delta=text,
            sentences=sentences,
        )

    def _extract_sentences(self) -> list[str]:
        emitted: list[str] = []
        while True:
            self._tts_buf = self._tts_buf.lstrip()
            if not self._tts_buf:
                break

            split_idx = self._find_next_split_index(self._tts_buf)
            if split_idx is None:
                break

            chunk = self._tts_buf[:split_idx].strip()
            self._tts_buf = self._tts_buf[split_idx:].lstrip()
            if chunk:
                emitted.append(chunk)
                self._emitted_sentences += 1

        return emitted

    def _find_next_split_index(self, buf: str) -> int | None:
        weak_min = (
            self._first_weak_min_chars
            if self._emitted_sentences == 0
            else self._later_weak_min_chars
        )
        n = len(buf)
        scan_limit = min(n, self._max_chunk_chars)

        for idx in range(scan_limit):
            ch = buf[idx]

            # 1. Strong punctuation: split immediately (consuming adjacent closing punct/quotes)
            if ch in STRONG_PUNCTUATION:
                end = self._consume_trailing_strong(buf, idx + 1)
                if buf[:end].strip():
                    return end
                continue

            # 1b. English period '.' followed by whitespace, end-of-chunk, or non-digit
            if ch == ".":
                if self._is_english_sentence_period(buf, idx):
                    end = self._consume_trailing_strong(buf, idx + 1)
                    if buf[:end].strip():
                        return end
                continue

            # 2. Weak punctuation with asymmetric length threshold (8 chars first, 16 chars later)
            if ch in WEAK_PUNCTUATION:
                candidate_len = len(buf[: idx + 1].strip())
                if candidate_len >= weak_min:
                    return idx + 1

        # 3. Hard character ceiling (48 chars) without punctuation
        if n >= self._max_chunk_chars:
            window = buf[: self._max_chunk_chars]
            last_space = window.rfind(" ")
            if last_space > 0 and window[:last_space].strip():
                return last_space + 1
            return self._max_chunk_chars

        return None

    @staticmethod
    def _is_english_sentence_period(buf: str, idx: int) -> bool:
        n = len(buf)
        if idx + 1 < n:
            nxt = buf[idx + 1]
            # Decimal numbers (3.14) or consecutive ellipsis dots (...) wait for the final dot
            if nxt.isdigit() or nxt == ".":
                return False
            return True
        # At the very end of the current streaming buffer:
        # defer if preceded by a digit (could be '3.' before '14'); otherwise split immediately.
        if idx > 0 and buf[idx - 1].isdigit():
            return False
        return True

    @staticmethod
    def _consume_trailing_strong(buf: str, start: int) -> int:
        end = start
        n = len(buf)
        while end < n and (buf[end] in STRONG_PUNCTUATION or buf[end] in CLOSING_QUOTES):
            end += 1
        return end
