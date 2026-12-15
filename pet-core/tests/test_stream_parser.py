"""Unit tests for StreamParser (prefix + asymmetric TTS chunker) and LLM adapters."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Iterable

import httpx
import pytest

from app.config import Settings
from app.engine.stream_parser import ParserState, StreamParser
from app.pipeline.llm_adapter import (
    MOCK_RESPONSE_DEFAULT,
    MOCK_RESPONSE_HAPPY,
    MOCK_RESPONSE_TIRED,
    LLMError,
    MockLLMAdapter,
    OpenAICompatibleLLMAdapter,
    create_llm_adapter,
)
from app.protocol.schemas import Action, Emotion


class FakeClock:
    def __init__(self, start: float = 0.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _run_stream(parser: StreamParser, chunks: Iterable[str]) -> tuple[str, list[str]]:
    deltas: list[str] = []
    sentences: list[str] = []
    for chunk in chunks:
        out = parser.feed(chunk)
        if out.text_delta:
            deltas.append(out.text_delta)
        sentences.extend(out.sentences)
    final = parser.flush()
    if final.text_delta:
        deltas.append(final.text_delta)
    sentences.extend(final.sentences)
    return "".join(deltas), sentences


# ---------------------------------------------------------------------------
# StreamParser: 3-State Prefix Parsing & Fallbacks (protocol.md §5.1–§5.2)
# ---------------------------------------------------------------------------


def test_stream_parser_normal_and_split_prefix() -> None:
    parser = StreamParser()
    assert parser.state == ParserState.PARSING_PREFIX

    # Feed prefix character-by-character across multiple chunks
    chunks = [
        "  [",
        "Emotion",
        ": SHY ",
        "| action : ",
        "WIGGLE",
        "]",
        "  嘿嘿，",
        "你好呀！",
    ]
    prefix_events = []
    deltas: list[str] = []
    sentences: list[str] = []

    for ch in chunks:
        out = parser.feed(ch)
        if out.prefix is not None:
            prefix_events.append(out.prefix)
        if out.text_delta:
            deltas.append(out.text_delta)
        sentences.extend(out.sentences)

    assert len(prefix_events) == 1
    assert prefix_events[0].emotion == Emotion.SHY
    assert prefix_events[0].action == Action.WIGGLE
    assert prefix_events[0].fallback is False
    assert parser.state == ParserState.STREAMING_BODY

    end_out = parser.flush()
    assert parser.state == ParserState.DONE
    assert end_out.prefix is None
    sentences.extend(end_out.sentences)

    assert "".join(deltas) == "嘿嘿，你好呀！"
    assert parser.full_text == "嘿嘿，你好呀！"
    assert "[emotion" not in parser.full_text.lower()
    assert sentences == ["嘿嘿，你好呀！"]

    # Second flush is safely idempotent
    again = parser.flush()
    assert again.prefix is None and again.text_delta == "" and again.sentences == []


def test_stream_parser_unknown_enum_independent_fallback() -> None:
    p1 = StreamParser()
    text1, _ = _run_stream(p1, ["[emotion:excited|action:nod]太棒了！"])
    assert p1.prefix is not None
    assert p1.prefix.emotion == Emotion.IDLE
    assert p1.prefix.action == Action.NOD
    assert p1.prefix.fallback is True
    assert text1 == "太棒了！"

    p2 = StreamParser()
    text2, _ = _run_stream(p2, ["[emotion:happy|action:backflip]太棒了！"])
    assert p2.prefix is not None
    assert p2.prefix.emotion == Emotion.HAPPY
    assert p2.prefix.action == Action.NONE
    assert p2.prefix.fallback is True
    assert text2 == "太棒了！"


def test_stream_parser_non_bracket_immediate_fallback_lossless() -> None:
    parser = StreamParser()
    out1 = parser.feed("你好世界")
    assert out1.prefix is not None
    assert out1.prefix.emotion == Emotion.IDLE
    assert out1.prefix.action == Action.NONE
    assert out1.prefix.fallback is True
    assert out1.text_delta == "你好世界"
    assert parser.state == ParserState.STREAMING_BODY

    final = parser.flush()
    assert final.sentences == ["你好世界"]
    assert parser.full_text == "你好世界"


@pytest.mark.parametrize(
    ("raw_stream", "expected_body"),
    [
        (["[emotion:happy]你好呀！"], "你好呀！"),
        (["[emotion:xxx|bad] 今天", "开心吗？"], "今天开心吗？"),
        (["[action:nod] 点点头！"], "点点头！"),
    ],
)
def test_stream_parser_malformed_meta_tags_stripped_without_leaking(
    raw_stream: list[str],
    expected_body: str,
) -> None:
    parser = StreamParser()
    text, sentences = _run_stream(parser, raw_stream)
    assert parser.prefix is not None
    assert parser.prefix.emotion == Emotion.IDLE
    assert parser.prefix.action == Action.NONE
    assert parser.prefix.fallback is True
    assert text == expected_body
    assert "[emotion" not in text.lower()
    assert "[action" not in text.lower()
    assert "".join(sentences) == expected_body


def test_stream_parser_regular_bracket_prose_preserved() -> None:
    parser = StreamParser()
    text, sentences = _run_stream(parser, ["[笑]今天天气真不错！"])
    assert parser.prefix is not None
    assert parser.prefix.emotion == Emotion.IDLE
    assert parser.prefix.action == Action.NONE
    assert parser.prefix.fallback is True
    assert text == "[笑]今天天气真不错！"
    assert sentences == ["[笑]今天天气真不错！"]


def test_stream_parser_single_large_chunk_with_valid_prefix() -> None:
    body = (
        "这是一段超过六十四字符的长正文内容，"
        "确保单个大块里合法前缀不会被误判为超长前缀溢出测试。"
    ) * 2
    parser = StreamParser()
    text, _ = _run_stream(parser, [f"[emotion:happy|action:bounce]{body}"])
    assert parser.prefix is not None
    assert parser.prefix.emotion == Emotion.HAPPY
    assert parser.prefix.action == Action.BOUNCE
    assert parser.prefix.fallback is False
    assert text == body


def test_stream_parser_overlength_prefix_fallback() -> None:
    parser = StreamParser(max_prefix_chars=64)
    long_unclosed = "[" + "a" * 70
    out = parser.feed(long_unclosed)
    assert out.prefix is not None
    assert out.prefix.emotion == Emotion.IDLE
    assert out.prefix.action == Action.NONE
    assert out.prefix.fallback is True
    assert parser.state == ParserState.STREAMING_BODY
    assert out.text_delta == long_unclosed


def test_stream_parser_prefix_timeout_via_clock() -> None:
    clock = FakeClock(10.0)
    parser = StreamParser(prefix_timeout_sec=1.5, clock=clock)

    out1 = parser.feed("[emotion:happy")
    assert out1.prefix is None
    assert parser.state == ParserState.PARSING_PREFIX

    clock.advance(1.0)
    assert parser.check_timeout().prefix is None
    assert parser.state == ParserState.PARSING_PREFIX

    clock.advance(0.6)  # 1.6s >= 1.5s
    out_timeout = parser.check_timeout()
    assert out_timeout.prefix is not None
    assert out_timeout.prefix.emotion == Emotion.IDLE
    assert out_timeout.prefix.action == Action.NONE
    assert out_timeout.prefix.fallback is True
    assert parser.state == ParserState.STREAMING_BODY
    assert out_timeout.text_delta == "[emotion:happy"


# ---------------------------------------------------------------------------
# StreamParser: Asymmetric Punctuation Sentence Chunker (protocol.md §5.3)
# ---------------------------------------------------------------------------


def test_sentence_chunker_asymmetric_weak_punctuation_thresholds() -> None:
    parser = StreamParser()

    # First sentence: 4 chars before '，' (< 8) -> should NOT split yet
    out1 = parser.feed("[emotion:happy|action:nod]你好呀，")
    assert out1.sentences == []

    # Reaching 10 chars at second '，' (>= 8) -> splits 1st sentence immediately!
    out2 = parser.feed("今天心情超好，")
    assert out2.sentences == ["你好呀，今天心情超好，"]
    assert parser.sentence_count == 1

    # Second sentence: 13 chars before '，' (< 16) -> should NOT split yet!
    out3 = parser.feed("我们待会儿一起出去散散步，")
    assert out3.sentences == []

    # Adding more chars up to weak punct >= 16 -> splits 2nd sentence!
    out4 = parser.feed("顺便买杯燕麦拿铁，")
    assert out4.sentences == ["我们待会儿一起出去散散步，顺便买杯燕麦拿铁，"]
    assert parser.sentence_count == 2

    # Strong punctuation flushes immediately regardless of short length
    out5 = parser.feed("好吗？")
    assert out5.sentences == ["好吗？"]

    final = parser.flush()
    assert final.sentences == []


def test_sentence_chunker_english_periods_decimals_and_strong_punct() -> None:
    parser = StreamParser()

    # Split decimal across tokens ("3." then "14") -> must NOT split on "3."
    out1 = parser.feed("[emotion:idle|action:none]Version 3.")
    assert out1.sentences == []
    out2 = parser.feed("14 is live. Next update!")
    assert out2.sentences == ["Version 3.14 is live.", "Next update!"]

    # Consecutive strong punctuation kept together (no orphan "!")
    out3 = parser.feed(" Really?! Yes!!")
    assert out3.sentences == ["Really?!", "Yes!!"]
    assert parser.flush().sentences == []


def test_sentence_chunker_48_char_hard_cap_chinese_and_english() -> None:
    # Chinese: 100 chars without punctuation -> 48 + 48 + 4
    cjk_body = "桌" * 100
    parser_cjk = StreamParser()
    _, cjk_sentences = _run_stream(parser_cjk, [f"[emotion:happy|action:nod]{cjk_body}"])
    assert [len(s) for s in cjk_sentences] == [48, 48, 4]
    assert "".join(cjk_sentences) == cjk_body

    # English: splits cleanly on last space before char 48
    en_body = "this is a very long english stream without any punctuation marks anywhere at all"
    parser_en = StreamParser()
    _, en_sentences = _run_stream(parser_en, [f"[emotion:happy|action:nod]{en_body}"])
    assert len(en_sentences) == 2
    assert all(len(s) <= 48 for s in en_sentences)
    assert " ".join(en_sentences) == en_body


# ---------------------------------------------------------------------------
# LLM Adapters: MockLLMAdapter, OpenAICompatibleLLMAdapter & Factory
# ---------------------------------------------------------------------------


async def test_mock_llm_keyword_responses_call_count_and_stream_parser_integration() -> None:
    adapter = MockLLMAdapter(token_delay_ms=0, chunk_size=5)
    assert adapter.call_count == 0

    cases = [
        ("今天加班好累啊", MOCK_RESPONSE_TIRED, Emotion.SHY, Action.WIGGLE),
        ("项目上线了好开心", MOCK_RESPONSE_HAPPY, Emotion.HAPPY, Action.BOUNCE),
        ("你在干嘛呢", MOCK_RESPONSE_DEFAULT, Emotion.HAPPY, Action.NOD),
    ]

    for idx, (user_msg, expected_raw, expected_emotion, expected_action) in enumerate(cases, 1):
        parser = StreamParser()
        raw_parts: list[str] = []
        async for token in adapter.stream_chat([{"role": "user", "content": user_msg}]):
            raw_parts.append(token)
            parser.feed(token)
        parser.flush()

        assert adapter.call_count == idx
        assert "".join(raw_parts) == expected_raw
        assert parser.emotion == expected_emotion
        assert parser.action == expected_action
        assert "[emotion:" not in parser.full_text

    json_str = await adapter.complete_json([{"role": "user", "content": "extract"}])
    assert json.loads(json_str) == {"memories": []}
    assert adapter.call_count == 4


async def test_mock_llm_responsive_to_asyncio_cancellation() -> None:
    adapter = MockLLMAdapter(token_delay_ms=50, chunk_size=2)
    collected: list[str] = []

    async def consume() -> None:
        async for token in adapter.stream_chat([{"role": "user", "content": "今天好累"}]):
            collected.append(token)

    task = asyncio.create_task(consume())
    await asyncio.sleep(0.08)
    task.cancel()

    with pytest.raises(asyncio.CancelledError):
        await task

    assert adapter.call_count == 1
    assert 0 < len("".join(collected)) < len(MOCK_RESPONSE_TIRED)


async def test_openai_compatible_adapter_sse_streaming_and_errors() -> None:
    captured_requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_requests.append(request)
        body = json.loads(request.content.decode("utf-8"))
        if body.get("stream"):
            sse_lines = [
                ": keep-alive\n\n",
                'data: {"choices":[{"delta":{"content":"[emotion:happy|"}}]}\n\n',
                'data: {"choices":[{"delta":{"content":"action:nod]你好！"}}]}\n\n',
                "data: [DONE]\n\n",
            ]
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                content="".join(sse_lines).encode("utf-8"),
            )
        mock_json_content = json.dumps(
            {"memories": [{"category": "preference", "content": "喜欢拿铁", "importance": 4}]},
            ensure_ascii=False,
        )
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": mock_json_content,
                        }
                    }
                ]
            },
        )

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        adapter = OpenAICompatibleLLMAdapter(
            base_url="https://llm.example.test/v1/",
            api_key="sk-secret-test",
            model="gpt-4o-mini",
            timeout_sec=5.0,
            client=client,
        )

        tokens = [
            tok
            async for tok in adapter.stream_chat(
                [{"role": "user", "content": "hi"}],
                temperature=0.7,
            )
        ]
        assert "".join(tokens) == "[emotion:happy|action:nod]你好！"
        assert adapter.call_count == 1
        assert str(captured_requests[0].url) == "https://llm.example.test/v1/chat/completions"
        assert captured_requests[0].headers["authorization"] == "Bearer sk-secret-test"

        json_result = await adapter.complete_json([{"role": "user", "content": "extract"}])
        parsed = json.loads(json_result)
        assert parsed["memories"][0]["category"] == "preference"
        assert adapter.call_count == 2


async def test_openai_compatible_adapter_http_and_timeout_errors() -> None:
    def error_handler(request: httpx.Request) -> httpx.Response:
        if "timeout" in str(request.url):
            raise httpx.ReadTimeout("simulated timeout")
        return httpx.Response(503, text="upstream overloaded")

    transport = httpx.MockTransport(error_handler)
    async with httpx.AsyncClient(transport=transport) as client:
        adapter_503 = OpenAICompatibleLLMAdapter(
            base_url="https://api.example.test/v1",
            api_key="sk-test",
            client=client,
        )
        with pytest.raises(LLMError, match="HTTP 503"):
            async for _ in adapter_503.stream_chat([{"role": "user", "content": "hi"}]):
                pass

        adapter_timeout = OpenAICompatibleLLMAdapter(
            base_url="https://timeout.example.test/v1",
            api_key="sk-test",
            timeout_sec=1.5,
            client=client,
        )
        with pytest.raises(LLMError, match="timed out"):
            await adapter_timeout.complete_json([{"role": "user", "content": "hi"}])


def test_create_llm_adapter_factory() -> None:
    auto_empty = Settings(
        _env_file=None,  # type: ignore[call-arg]
        llm_provider="auto",
        llm_api_key="",
        mock_llm_token_delay_ms=15,
    )
    mock_from_auto = create_llm_adapter(auto_empty)
    assert isinstance(mock_from_auto, MockLLMAdapter)
    assert mock_from_auto.token_delay_ms == 15

    forced_mock = Settings(
        _env_file=None,  # type: ignore[call-arg]
        llm_provider="mock",
        llm_api_key="sk-ignored",
    )
    assert isinstance(create_llm_adapter(forced_mock), MockLLMAdapter)

    auto_with_key = Settings(
        _env_file=None,  # type: ignore[call-arg]
        llm_provider="auto",
        llm_base_url="https://api.deepseek.com/v1",
        llm_api_key="sk-live-key",
        llm_model="deepseek-chat",
        llm_timeout_sec=12.0,
    )
    real_adapter = create_llm_adapter(auto_with_key)
    assert isinstance(real_adapter, OpenAICompatibleLLMAdapter)
    assert real_adapter.endpoint_url == "https://api.deepseek.com/v1/chat/completions"
    assert real_adapter.model == "deepseek-chat"
    assert real_adapter.timeout_sec == 12.0
