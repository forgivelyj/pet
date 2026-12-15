"""Pluggable LLM adapters (OpenAI-compatible SSE + deterministic offline MockLLM).

Aligned with docs/design/architecture.md (§2.1) and docs/design/roadmap.md (§2.1, §2.3).
"""

from __future__ import annotations

import asyncio
import json
import logging
from abc import ABC, abstractmethod
from collections.abc import AsyncIterator
from typing import Any

import httpx

from app.config import Settings

logger = logging.getLogger(__name__)

# Deterministic keyword responses for MockLLMAdapter (roadmap.md §2.1)
MOCK_RESPONSE_TIRED: str = "[emotion:shy|action:wiggle]辛苦啦，先伸个懒腰喝口温水吧！"
MOCK_RESPONSE_HAPPY: str = "[emotion:happy|action:bounce]太好啦，听你这么说我也超开心！"
MOCK_RESPONSE_DEFAULT: str = "[emotion:happy|action:nod]我收到啦，随时都在桌面陪着你哦！"


class LLMError(RuntimeError):
    """Raised when an upstream LLM call fails, times out, or returns invalid payloads."""


class LLMAdapter(ABC):
    """Abstract base class for streaming chat and JSON completion LLM providers."""

    def __init__(self) -> None:
        self.call_count: int = 0

    @abstractmethod
    def stream_chat(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> AsyncIterator[str]:
        """Stream incremental text chunks from the LLM for the given chat messages."""

    @abstractmethod
    async def complete_json(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> str:
        """Perform a non-streaming JSON completion (used by P1 long-term memory extraction)."""

    async def aclose(self) -> None:  # noqa: B027
        """Release any underlying HTTP/network resources (optional override)."""


class MockLLMAdapter(LLMAdapter):
    """Deterministic zero-dependency offline LLM adapter for P0/P1 testing and local dev."""

    def __init__(
        self,
        *,
        token_delay_ms: int = 20,
        chunk_size: int = 6,
        fixed_response: str | None = None,
    ) -> None:
        super().__init__()
        self.token_delay_ms = max(0, int(token_delay_ms))
        self.chunk_size = max(1, int(chunk_size))
        self.fixed_response = fixed_response

    @staticmethod
    def _extract_last_user_text(messages: list[dict[str, str]]) -> str:
        for msg in reversed(messages):
            if msg.get("role") == "user":
                return str(msg.get("content", ""))
        if messages:
            return str(messages[-1].get("content", ""))
        return ""

    def select_response(self, messages: list[dict[str, str]]) -> str:
        """Select a deterministic response with valid [emotion|action] prefix."""
        if self.fixed_response is not None:
            return self.fixed_response
        user_text = self._extract_last_user_text(messages)
        if "累" in user_text:
            return MOCK_RESPONSE_TIRED
        if "开心" in user_text:
            return MOCK_RESPONSE_HAPPY
        return MOCK_RESPONSE_DEFAULT

    async def stream_chat(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> AsyncIterator[str]:
        """Yield deterministic response chunks cooperatively supporting asyncio cancellation."""
        _ = kwargs
        self.call_count += 1
        response_text = self.select_response(messages)
        delay_sec = self.token_delay_ms / 1000.0

        for idx in range(0, len(response_text), self.chunk_size):
            # Yield control to the event loop on every chunk so CancelledError fires promptly.
            await asyncio.sleep(delay_sec)
            yield response_text[idx : idx + self.chunk_size]

    async def complete_json(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> str:
        """Return a deterministic empty memories JSON payload for offline P1 extraction tests."""
        _ = (messages, kwargs)
        self.call_count += 1
        if self.token_delay_ms > 0:
            await asyncio.sleep(self.token_delay_ms / 1000.0)
        else:
            await asyncio.sleep(0)
        return json.dumps({"memories": []}, ensure_ascii=False)


class OpenAICompatibleLLMAdapter(LLMAdapter):
    """Async httpx streaming SSE client for OpenAI-compatible `/chat/completions` APIs."""

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        model: str = "gpt-4o-mini",
        timeout_sec: float = 10.0,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        super().__init__()
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.model = model
        self.timeout_sec = float(timeout_sec)
        self._external_client = client
        self._owned_client: httpx.AsyncClient | None = None

    @property
    def endpoint_url(self) -> str:
        return f"{self.base_url}/chat/completions"

    def _headers(self) -> dict[str, str]:
        headers = {"Content-Type": "application/json"}
        if self.api_key.strip():
            headers["Authorization"] = f"Bearer {self.api_key.strip()}"
        return headers

    def _get_client(self) -> httpx.AsyncClient:
        if self._external_client is not None:
            return self._external_client
        if self._owned_client is None or self._owned_client.is_closed:
            self._owned_client = httpx.AsyncClient(
                timeout=httpx.Timeout(self.timeout_sec),
            )
        return self._owned_client

    async def aclose(self) -> None:
        if self._owned_client is not None and not self._owned_client.is_closed:
            await self._owned_client.aclose()
            self._owned_client = None

    async def stream_chat(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> AsyncIterator[str]:
        """Stream delta content tokens from an OpenAI-compatible SSE endpoint."""
        self.call_count += 1
        payload: dict[str, Any] = {
            "model": kwargs.pop("model", self.model),
            "messages": messages,
            "stream": True,
            **kwargs,
        }
        client = self._get_client()

        try:
            async with client.stream(
                "POST",
                self.endpoint_url,
                headers=self._headers(),
                json=payload,
                timeout=self.timeout_sec,
            ) as response:
                if response.status_code >= 400:
                    body = (await response.aread()).decode("utf-8", errors="replace")
                    raise LLMError(
                        f"LLM API error HTTP {response.status_code}: {body[:300]}"
                    )

                async for raw_line in response.aiter_lines():
                    line = raw_line.strip()
                    if not line or line.startswith(":"):
                        continue
                    if not line.startswith("data:"):
                        continue

                    data_str = line[5:].strip()
                    if not data_str:
                        continue
                    if data_str == "[DONE]":
                        break

                    try:
                        event_obj = json.loads(data_str)
                    except json.JSONDecodeError as exc:
                        raise LLMError(f"Malformed SSE JSON chunk from LLM: {exc.msg}") from exc

                    choices = event_obj.get("choices")
                    if not isinstance(choices, list) or not choices:
                        continue
                    first = choices[0]
                    if not isinstance(first, dict):
                        continue
                    delta = first.get("delta")
                    if not isinstance(delta, dict):
                        continue
                    content = delta.get("content")
                    if isinstance(content, str) and content:
                        yield content

        except asyncio.CancelledError:
            raise
        except LLMError:
            raise
        except httpx.TimeoutException as exc:
            raise LLMError(f"LLM stream timed out after {self.timeout_sec}s") from exc
        except httpx.HTTPError as exc:
            raise LLMError(f"LLM HTTP request failed: {exc}") from exc

    async def complete_json(
        self,
        messages: list[dict[str, str]],
        **kwargs: Any,
    ) -> str:
        """Request a non-streaming JSON completion from `/chat/completions`."""
        self.call_count += 1
        payload: dict[str, Any] = {
            "model": kwargs.pop("model", self.model),
            "messages": messages,
            "stream": False,
            "response_format": kwargs.pop("response_format", {"type": "json_object"}),
            **kwargs,
        }
        client = self._get_client()

        try:
            response = await client.post(
                self.endpoint_url,
                headers=self._headers(),
                json=payload,
                timeout=self.timeout_sec,
            )
            if response.status_code >= 400:
                raise LLMError(
                    f"LLM JSON API error HTTP {response.status_code}: {response.text[:300]}"
                )
            data = response.json()
        except asyncio.CancelledError:
            raise
        except LLMError:
            raise
        except httpx.TimeoutException as exc:
            raise LLMError(f"LLM JSON completion timed out after {self.timeout_sec}s") from exc
        except httpx.HTTPError as exc:
            raise LLMError(f"LLM JSON HTTP request failed: {exc}") from exc
        except ValueError as exc:
            raise LLMError(f"LLM JSON API returned invalid JSON: {exc}") from exc

        try:
            choices = data["choices"]
            content = choices[0]["message"]["content"]
        except (KeyError, IndexError, TypeError) as exc:
            raise LLMError("LLM JSON response missing choices[0].message.content") from exc

        if not isinstance(content, str):
            raise LLMError("LLM JSON response content must be a string")
        return content


def create_llm_adapter(settings: Settings) -> LLMAdapter:
    """Instantiate the configured LLM adapter, falling back to MockLLMAdapter when key is empty."""
    if settings.effective_llm_provider == "mock":
        return MockLLMAdapter(token_delay_ms=settings.mock_llm_token_delay_ms)
    return OpenAICompatibleLLMAdapter(
        base_url=settings.llm_base_url,
        api_key=settings.llm_api_key,
        model=settings.llm_model,
        timeout_sec=settings.llm_timeout_sec,
    )
