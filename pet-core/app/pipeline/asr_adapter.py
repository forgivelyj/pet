"""Pluggable ASR adapters (deterministic offline MockASR + OpenAI-compatible HTTP ASR).

Aligned with docs/design/roadmap.md (§3.1, §3.2) and docs/design/protocol.md (§3.8, §4.1).
"""

from __future__ import annotations

import asyncio
import io
import logging
import time
import wave
from abc import ABC, abstractmethod
from collections.abc import AsyncIterable
from dataclasses import dataclass

import httpx

from app.config import Settings
from app.pipeline.audio_codec import (
    PCM_CHANNELS,
    PCM_SAMPLE_RATE,
    PCM_SAMPLE_WIDTH,
    compute_pcm16k_stats,
    validate_pcm16k_alignment,
)

logger = logging.getLogger(__name__)

# Deterministic silence / minimum speech thresholds mandated by roadmap.md §3.1
DEFAULT_MIN_SPEECH_MS: float = 60.0  # < 60ms (< 1920 bytes at 16kHz s16le Mono) -> ""
DEFAULT_MIN_SPEECH_RMS: float = 50.0  # RMS < 50 (e.g., all-zero silence) -> ""
DEFAULT_MOCK_ASR_TEXT: str = "你好，今天天气真不错"


class ASRError(RuntimeError):
    """Raised when an upstream ASR transcription request fails or returns invalid data."""


@dataclass(frozen=True, slots=True)
class ASRResult:
    """Structured transcription result for a 16kHz s16le Mono PCM utterance."""

    text: str
    duration_ms: float
    rms: float
    latency_ms: float


def pcm16k_to_wav_bytes(pcm_bytes: bytes) -> bytes:
    """Wrap raw 16kHz / 16-bit signed LE / Mono PCM bytes in a RIFF/WAVE header."""
    raw = validate_pcm16k_alignment(pcm_bytes)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(PCM_CHANNELS)
        wf.setsampwidth(PCM_SAMPLE_WIDTH)
        wf.setframerate(PCM_SAMPLE_RATE)
        wf.writeframes(raw)
    return buf.getvalue()


class ASRAdapter(ABC):
    """Abstract base class for 16kHz PCM Automatic Speech Recognition adapters."""

    def __init__(self) -> None:
        self.call_count: int = 0

    @abstractmethod
    async def transcribe_pcm16k(self, pcm_bytes: bytes) -> ASRResult:
        """Transcribe a complete 16kHz s16le Mono PCM utterance into an ASRResult."""

    async def transcribe_stream(self, chunks: AsyncIterable[bytes]) -> ASRResult:
        """Collect an async stream of 16kHz s16le Mono PCM chunks and transcribe them."""
        buffer = bytearray()
        async for chunk in chunks:
            if chunk:
                buffer.extend(chunk)
        return await self.transcribe_pcm16k(bytes(buffer))

    async def aclose(self) -> None:  # noqa: B027
        """Release any underlying HTTP/network resources (optional override)."""


class MockASRAdapter(ASRAdapter):
    """Deterministic offline ASR adapter adhering strictly to roadmap.md §3.1.

    - Computes `duration_ms` and `rms` on 16kHz s16le Mono PCM.
    - Returns `text=""` whenever `duration_ms < 60.0` (< 1920 bytes) OR `rms < 50.0`.
    - Otherwise returns `fixed_text` (if supplied) else `default_text`.
    """

    def __init__(
        self,
        *,
        default_text: str = DEFAULT_MOCK_ASR_TEXT,
        fixed_text: str | None = None,
        min_duration_ms: float = DEFAULT_MIN_SPEECH_MS,
        min_rms: float = DEFAULT_MIN_SPEECH_RMS,
        simulated_latency_ms: int = 0,
    ) -> None:
        super().__init__()
        self.default_text = default_text
        self.fixed_text = fixed_text
        self.min_duration_ms = float(min_duration_ms)
        self.min_rms = float(min_rms)
        self.simulated_latency_ms = max(0, int(simulated_latency_ms))

    async def transcribe_pcm16k(self, pcm_bytes: bytes) -> ASRResult:
        """Deterministically evaluate speech energy/duration and return mock transcript."""
        t0 = time.monotonic()
        self.call_count += 1

        duration_ms, rms = compute_pcm16k_stats(pcm_bytes)
        if self.simulated_latency_ms > 0:
            await asyncio.sleep(self.simulated_latency_ms / 1000.0)

        if duration_ms < self.min_duration_ms or rms < self.min_rms:
            text = ""
        elif self.fixed_text is not None:
            text = self.fixed_text
        else:
            text = self.default_text

        latency_ms = (time.monotonic() - t0) * 1000.0
        return ASRResult(
            text=text,
            duration_ms=duration_ms,
            rms=rms,
            latency_ms=latency_ms,
        )


class OpenAICompatibleASRAdapter(ASRAdapter):
    """Async httpx multipart client for OpenAI-compatible `/audio/transcriptions` APIs."""

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        model: str = "whisper-1",
        language: str | None = None,
        timeout_sec: float = 15.0,
        min_duration_ms: float = DEFAULT_MIN_SPEECH_MS,
        min_rms: float = DEFAULT_MIN_SPEECH_RMS,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        super().__init__()
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.model = model
        self.language = language
        self.timeout_sec = float(timeout_sec)
        self.min_duration_ms = float(min_duration_ms)
        self.min_rms = float(min_rms)
        self._external_client = client
        self._owned_client: httpx.AsyncClient | None = None

    @property
    def endpoint_url(self) -> str:
        return f"{self.base_url}/audio/transcriptions"

    @staticmethod
    def encode_wav(pcm_bytes: bytes) -> bytes:
        """Wrap raw 16kHz s16le Mono PCM bytes into a standard in-memory WAV payload."""
        return pcm16k_to_wav_bytes(pcm_bytes)

    def _headers(self) -> dict[str, str]:
        headers: dict[str, str] = {}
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

    async def transcribe_pcm16k(self, pcm_bytes: bytes) -> ASRResult:
        """Encode 16kHz PCM as WAV and POST multipart `file` to `/audio/transcriptions`."""
        t0 = time.monotonic()
        self.call_count += 1

        duration_ms, rms = compute_pcm16k_stats(pcm_bytes)
        if duration_ms < self.min_duration_ms or rms < self.min_rms:
            latency_ms = (time.monotonic() - t0) * 1000.0
            return ASRResult(
                text="",
                duration_ms=duration_ms,
                rms=rms,
                latency_ms=latency_ms,
            )

        wav_bytes = self.encode_wav(pcm_bytes)
        form_data: dict[str, str] = {"model": self.model}
        if self.language:
            form_data["language"] = self.language

        files = {"file": ("audio.wav", wav_bytes, "audio/wav")}
        client = self._get_client()

        try:
            response = await client.post(
                self.endpoint_url,
                headers=self._headers(),
                data=form_data,
                files=files,
                timeout=self.timeout_sec,
            )
            if response.status_code >= 400:
                raise ASRError(
                    f"ASR API error HTTP {response.status_code}: {response.text[:300]}"
                )
            payload = response.json()
        except asyncio.CancelledError:
            raise
        except ASRError:
            raise
        except httpx.TimeoutException as exc:
            raise ASRError(f"ASR request timed out after {self.timeout_sec}s") from exc
        except httpx.HTTPError as exc:
            raise ASRError(f"ASR HTTP request failed: {exc}") from exc
        except ValueError as exc:
            raise ASRError(f"ASR API returned invalid JSON: {exc}") from exc

        if not isinstance(payload, dict) or not isinstance(payload.get("text"), str):
            raise ASRError("ASR response missing string 'text' field")

        latency_ms = (time.monotonic() - t0) * 1000.0
        return ASRResult(
            text=payload["text"].strip(),
            duration_ms=duration_ms,
            rms=rms,
            latency_ms=latency_ms,
        )


def create_asr_adapter(settings: Settings) -> ASRAdapter:
    """Instantiate the configured ASR adapter, safely falling back to MockASRAdapter."""
    if settings.asr_provider == "openai":
        api_key = str(getattr(settings, "asr_api_key", "") or settings.llm_api_key).strip()
        if api_key:
            base_url = str(getattr(settings, "asr_base_url", "") or settings.llm_base_url)
            model = str(getattr(settings, "asr_model", "whisper-1") or "whisper-1")
            language = getattr(settings, "asr_language", None)
            timeout_sec = float(getattr(settings, "asr_timeout_sec", settings.llm_timeout_sec))
            return OpenAICompatibleASRAdapter(
                base_url=base_url,
                api_key=api_key,
                model=model,
                language=language,
                timeout_sec=timeout_sec,
            )
        logger.warning(
            "ASR_PROVIDER=openai configured without API key; falling back to MockASRAdapter"
        )

    return MockASRAdapter(default_text=settings.mock_asr_default_text)


__all__ = [
    "ASRAdapter",
    "ASRError",
    "ASRResult",
    "DEFAULT_MIN_SPEECH_MS",
    "DEFAULT_MIN_SPEECH_RMS",
    "DEFAULT_MOCK_ASR_TEXT",
    "MockASRAdapter",
    "OpenAICompatibleASRAdapter",
    "create_asr_adapter",
    "pcm16k_to_wav_bytes",
]
