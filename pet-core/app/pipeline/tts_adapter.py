"""Pluggable streaming TTS adapters (MockSynthTTS + OpenAI-compatible streaming PCM TTS).

Aligned with docs/design/roadmap.md (§3.1, §3.2, §3.3), docs/design/protocol.md (§3.8, §4.1),
and docs/design/architecture.md (§3.2, §4).
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import math
import re
import sys
from abc import ABC, abstractmethod
from array import array
from collections.abc import AsyncIterator
from typing import Any

import httpx

from app.config import Settings
from app.pipeline.audio_codec import (
    PCM_SAMPLE_RATE,
    PCM_SAMPLE_WIDTH,
    pcm16k_frame_bytes,
    validate_pcm16k_alignment,
)

logger = logging.getLogger(__name__)

# Deterministic MockSynthTTS pacing & waveform parameters
# Default 5ms delay per 20ms frame keeps first audio << 500ms while preserving a
# clean multi-frame streaming window for mid-stream barge-in cancellation tests.
DEFAULT_MOCK_TTS_CHUNK_DELAY_MS: int = 5
DEFAULT_MOCK_TTS_MIN_DURATION_MS: int = 200
DEFAULT_MOCK_TTS_MAX_DURATION_MS: int = 2400
DEFAULT_MOCK_TTS_MS_PER_CHAR: int = 40
DEFAULT_MOCK_TTS_AMPLITUDE: int = 5000

# OpenAI `/audio/speech` with `response_format="pcm"` outputs 24kHz 16-bit s16le Mono PCM.
OPENAI_TTS_PCM_SAMPLE_RATE: int = 24000

# Pleasant C-major pentatonic scale (Hz) for soft deterministic synthetic chimes/hums
_PENTATONIC_HZ: tuple[float, ...] = (261.63, 293.66, 329.63, 392.00, 440.00, 523.25)
_INT16_MIN: int = -32768
_INT16_MAX: int = 32767

_SPEECH_EMOJI_RE = re.compile(
    r"[\U0001F000-\U0001FAFF"
    r"\u2300-\u23FF"
    r"\u2600-\u27BF"
    r"\u2B00-\u2BFF"
    r"\uFE00-\uFE0F"
    r"\u200D\u20E3"
    r"♥♡❤❥✦✧★☆♪♫♬🐾🔔🐟]+"
)
_SPEECH_MARKDOWN_RE = re.compile(r"[*_`#>]+")
_SPEECH_WHITESPACE_RE = re.compile(r"\s+")


def sanitize_text_for_speech(text: str) -> str:
    """Strip emojis, pictographs, decorative symbols, and markdown noise before TTS."""
    no_emoji = _SPEECH_EMOJI_RE.sub("", text)
    no_md = _SPEECH_MARKDOWN_RE.sub("", no_emoji)
    return _SPEECH_WHITESPACE_RE.sub(" ", no_md).strip()


class TTSError(RuntimeError):
    """Raised when an upstream TTS synthesis request fails or times out."""


def _clamp_int16(value: float) -> int:
    rounded = int(round(value))
    if rounded < _INT16_MIN:
        return _INT16_MIN
    if rounded > _INT16_MAX:
        return _INT16_MAX
    return rounded


def _pcm16_bytes_to_samples(pcm_bytes: bytes) -> array:
    samples = array("h")
    samples.frombytes(pcm_bytes)
    if sys.byteorder != "little":
        samples.byteswap()
    return samples


def _samples_to_pcm16_bytes(samples: array) -> bytes:
    if sys.byteorder != "little":
        out = array("h", samples)
        out.byteswap()
        return out.tobytes()
    return samples.tobytes()


class _StreamingPcmResampler:
    """Zero-dependency stateful linear-interpolation resampler for s16le Mono PCM.

    Produces bit-identical output regardless of how input bytes are chunked across
    HTTP streaming boundaries.
    """

    def __init__(self, src_sample_rate: int, dst_sample_rate: int = PCM_SAMPLE_RATE) -> None:
        if src_sample_rate <= 0 or dst_sample_rate <= 0:
            raise ValueError(
                f"Sample rates must be positive, got src={src_sample_rate}, dst={dst_sample_rate}"
            )
        self.src_sample_rate = int(src_sample_rate)
        self.dst_sample_rate = int(dst_sample_rate)
        self._ratio: float = self.src_sample_rate / self.dst_sample_rate
        self._buf = array("h")
        self._pos: float = 0.0

    def process(self, pcm_bytes: bytes) -> bytes:
        """Resample an even-aligned chunk of s16le Mono PCM bytes."""
        if not pcm_bytes:
            return b""
        if self.src_sample_rate == self.dst_sample_rate:
            return pcm_bytes

        incoming = _pcm16_bytes_to_samples(pcm_bytes)
        if not incoming:
            return b""

        self._buf.extend(incoming)
        buf = self._buf
        buf_len = len(buf)
        ratio = self._ratio
        pos = self._pos
        out = array("h")

        while int(pos) + 1 < buf_len:
            idx = int(pos)
            frac = pos - idx
            s0 = buf[idx]
            s1 = buf[idx + 1]
            out.append(_clamp_int16(s0 + (s1 - s0) * frac))
            pos += ratio

        drop = int(pos)
        if drop > 0:
            del buf[:drop]
            pos -= drop
        self._pos = pos

        return _samples_to_pcm16_bytes(out) if out else b""

    def flush(self) -> bytes:
        """Emit any remaining tail samples at end-of-stream and reset internal state."""
        if self.src_sample_rate == self.dst_sample_rate:
            return b""

        buf = self._buf
        buf_len = len(buf)
        if buf_len == 0:
            return b""

        out = array("h")
        pos = self._pos
        ratio = self._ratio
        while int(pos) < buf_len:
            idx = int(pos)
            if idx + 1 < buf_len:
                frac = pos - idx
                s0 = buf[idx]
                s1 = buf[idx + 1]
                out.append(_clamp_int16(s0 + (s1 - s0) * frac))
            else:
                out.append(buf[idx])
            pos += ratio

        self._buf = array("h")
        self._pos = 0.0
        return _samples_to_pcm16_bytes(out) if out else b""


def resample_pcm16_mono(
    pcm_bytes: bytes,
    src_sample_rate: int,
    dst_sample_rate: int = PCM_SAMPLE_RATE,
) -> bytes:
    """Resample raw 16-bit signed LE Mono PCM from `src_sample_rate` to `dst_sample_rate`."""
    raw = validate_pcm16k_alignment(pcm_bytes)
    resampler = _StreamingPcmResampler(src_sample_rate, dst_sample_rate)
    if not raw:
        return b""
    head = resampler.process(raw)
    tail = resampler.flush()
    return head + tail if tail else head


class TTSAdapter(ABC):
    """Abstract base class for streaming 16kHz s16le Mono PCM Text-to-Speech adapters."""

    def __init__(self) -> None:
        self.call_count: int = 0

    @abstractmethod
    def synthesize_stream(
        self,
        text: str,
        frame_ms: int = 20,
    ) -> AsyncIterator[bytes]:
        """Yield exact `frame_ms` (20ms=640B or 60ms=1920B) 16kHz s16le Mono PCM frames."""

    async def aclose(self) -> None:  # noqa: B027
        """Release any underlying HTTP/network resources (optional override)."""


class MockSynthTTSAdapter(TTSAdapter):
    """Deterministic zero-dependency offline TTS synthesizing soft sine-envelope PCM.

    Produces valid 16kHz / 16-bit signed LE / Mono PCM chunks of exact `640B` (20ms)
    or `1920B` (60ms) length with smooth fade-in/fade-out envelopes and immediate
    `asyncio.CancelledError` propagation for barge-in tests.
    """

    def __init__(
        self,
        *,
        chunk_delay_ms: int = DEFAULT_MOCK_TTS_CHUNK_DELAY_MS,
        min_duration_ms: int = DEFAULT_MOCK_TTS_MIN_DURATION_MS,
        max_duration_ms: int = DEFAULT_MOCK_TTS_MAX_DURATION_MS,
        ms_per_char: int = DEFAULT_MOCK_TTS_MS_PER_CHAR,
        amplitude: int = DEFAULT_MOCK_TTS_AMPLITUDE,
    ) -> None:
        super().__init__()
        self.chunk_delay_ms = max(0, int(chunk_delay_ms))
        self.min_duration_ms = max(20, int(min_duration_ms))
        self.max_duration_ms = max(self.min_duration_ms, int(max_duration_ms))
        self.ms_per_char = max(1, int(ms_per_char))
        self.amplitude = max(1, min(_INT16_MAX, int(amplitude)))

    @staticmethod
    def _select_notes(cleaned_text: str) -> tuple[float, float, float]:
        digest = hashlib.sha256(cleaned_text.encode("utf-8")).digest()
        n = len(_PENTATONIC_HZ)
        return (
            _PENTATONIC_HZ[digest[0] % n],
            _PENTATONIC_HZ[digest[1] % n],
            _PENTATONIC_HZ[digest[2] % n],
        )

    async def synthesize_stream(
        self,
        text: str,
        frame_ms: int = 20,
    ) -> AsyncIterator[bytes]:
        """Deterministically stream soft sine-envelope 16kHz PCM frames for `text`."""
        frame_bytes = pcm16k_frame_bytes(frame_ms)
        cleaned = sanitize_text_for_speech(text)
        if not cleaned:
            return

        self.call_count += 1
        frame_samples = frame_bytes // PCM_SAMPLE_WIDTH

        target_ms = min(
            self.max_duration_ms,
            max(self.min_duration_ms, len(cleaned) * self.ms_per_char),
        )
        total_frames = max(1, math.ceil(target_ms / frame_ms))
        total_samples = total_frames * frame_samples

        notes = self._select_notes(cleaned)
        fade_samples = min(total_samples // 4, int(PCM_SAMPLE_RATE * 0.025))
        syllable_period = max(frame_samples * 2, int(PCM_SAMPLE_RATE * 0.12))
        delay_sec = self.chunk_delay_ms / 1000.0
        amp = float(self.amplitude)

        phase1 = 0.0
        phase2 = 0.0
        two_pi = 2.0 * math.pi
        sample_idx = 0

        for _ in range(total_frames):
            # Yield cooperatively on every frame so asyncio.CancelledError fires immediately.
            if delay_sec > 0.0:
                await asyncio.sleep(delay_sec)
            else:
                await asyncio.sleep(0)

            frame_buf = array("h")
            for _s in range(frame_samples):
                # Smoothly step through deterministic pentatonic notes per syllable segment
                note_freq = notes[(sample_idx // syllable_period) % len(notes)]
                phase_inc = two_pi * note_freq / PCM_SAMPLE_RATE
                phase1 = (phase1 + phase_inc) % two_pi
                phase2 = (phase2 + 2.0 * phase_inc) % two_pi

                # Utterance fade-in / fade-out raised-cosine envelope (zero clicks)
                if fade_samples > 0 and sample_idx < fade_samples:
                    edge_env = 0.5 * (1.0 - math.cos(math.pi * sample_idx / fade_samples))
                elif fade_samples > 0 and sample_idx >= total_samples - fade_samples:
                    rem = total_samples - 1 - sample_idx
                    edge_env = 0.5 * (1.0 - math.cos(math.pi * rem / fade_samples))
                else:
                    edge_env = 1.0

                # Gentle speech-like syllable amplitude modulation (stays in [0.65, 1.0])
                syl_pos = (sample_idx % syllable_period) / syllable_period
                syl_env = 0.65 + 0.35 * math.sin(math.pi * syl_pos)

                wave_val = (0.85 * math.sin(phase1) + 0.15 * math.sin(phase2)) * edge_env * syl_env
                frame_buf.append(_clamp_int16(amp * wave_val))
                sample_idx += 1

            yield _samples_to_pcm16_bytes(frame_buf)


class OpenAICompatibleTTSAdapter(TTSAdapter):
    """Async httpx streaming client for OpenAI-compatible `/audio/speech` PCM APIs."""

    def __init__(
        self,
        *,
        base_url: str,
        api_key: str,
        model: str = "tts-1",
        voice: str = "alloy",
        upstream_sample_rate: int = OPENAI_TTS_PCM_SAMPLE_RATE,
        speed: float = 1.0,
        timeout_sec: float = 15.0,
        client: httpx.AsyncClient | None = None,
    ) -> None:
        super().__init__()
        if upstream_sample_rate <= 0:
            raise ValueError(f"upstream_sample_rate must be positive, got {upstream_sample_rate}")
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.model = model
        self.voice = voice
        self.upstream_sample_rate = int(upstream_sample_rate)
        self.speed = float(speed)
        self.timeout_sec = float(timeout_sec)
        self._external_client = client
        self._owned_client: httpx.AsyncClient | None = None

    @property
    def endpoint_url(self) -> str:
        return f"{self.base_url}/audio/speech"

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

    async def synthesize_stream(
        self,
        text: str,
        frame_ms: int = 20,
    ) -> AsyncIterator[bytes]:
        """Stream `/audio/speech` (`response_format='pcm'`), resampled & framed to 16kHz PCM."""
        frame_bytes = pcm16k_frame_bytes(frame_ms)
        cleaned = sanitize_text_for_speech(text)
        if not cleaned:
            return

        self.call_count += 1
        payload: dict[str, Any] = {
            "model": self.model,
            "input": cleaned,
            "voice": self.voice,
            "response_format": "pcm",
            "speed": self.speed,
        }
        client = self._get_client()
        resampler = _StreamingPcmResampler(self.upstream_sample_rate, PCM_SAMPLE_RATE)
        pending_in = bytearray()
        pending_out = bytearray()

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
                    raise TTSError(
                        f"TTS API error HTTP {response.status_code}: {body[:300]}"
                    )

                async for raw_chunk in response.aiter_bytes():
                    if not raw_chunk:
                        continue
                    pending_in.extend(raw_chunk)
                    even_len = (len(pending_in) // PCM_SAMPLE_WIDTH) * PCM_SAMPLE_WIDTH
                    if even_len == 0:
                        continue

                    aligned_in = bytes(pending_in[:even_len])
                    del pending_in[:even_len]

                    pcm16k_part = resampler.process(aligned_in)
                    if pcm16k_part:
                        pending_out.extend(pcm16k_part)
                        while len(pending_out) >= frame_bytes:
                            yield bytes(pending_out[:frame_bytes])
                            del pending_out[:frame_bytes]

            # Flush resampler tail & emit final zero-padded exact-size frame if needed
            flushed = resampler.flush()
            if flushed:
                pending_out.extend(flushed)

            while len(pending_out) >= frame_bytes:
                yield bytes(pending_out[:frame_bytes])
                del pending_out[:frame_bytes]

            if pending_out:
                pad_len = frame_bytes - len(pending_out)
                yield bytes(pending_out) + b"\x00" * pad_len

        except asyncio.CancelledError:
            raise
        except TTSError:
            raise
        except httpx.TimeoutException as exc:
            raise TTSError(f"TTS stream timed out after {self.timeout_sec}s") from exc
        except httpx.HTTPError as exc:
            raise TTSError(f"TTS HTTP request failed: {exc}") from exc


def create_tts_adapter(settings: Settings) -> TTSAdapter:
    """Instantiate the configured TTS adapter, safely falling back to MockSynthTTSAdapter."""
    if settings.tts_provider == "openai":
        api_key = str(getattr(settings, "tts_api_key", "") or settings.llm_api_key).strip()
        if api_key:
            base_url = str(getattr(settings, "tts_base_url", "") or settings.llm_base_url)
            model = str(getattr(settings, "tts_model", "tts-1") or "tts-1")
            voice = str(getattr(settings, "tts_voice", "alloy") or "alloy")
            upstream_rate = int(
                getattr(settings, "tts_upstream_sample_rate", OPENAI_TTS_PCM_SAMPLE_RATE)
            )
            timeout_sec = float(getattr(settings, "tts_timeout_sec", settings.llm_timeout_sec))
            return OpenAICompatibleTTSAdapter(
                base_url=base_url,
                api_key=api_key,
                model=model,
                voice=voice,
                upstream_sample_rate=upstream_rate,
                timeout_sec=timeout_sec,
            )
        logger.warning(
            "TTS_PROVIDER=openai configured without API key; falling back to MockSynthTTSAdapter"
        )
    elif settings.tts_provider == "edge":
        logger.warning(
            "TTS_PROVIDER=edge is not installed in P1 baseline; falling back to MockSynthTTSAdapter"
        )

    chunk_delay_ms = int(
        getattr(settings, "mock_tts_chunk_delay_ms", DEFAULT_MOCK_TTS_CHUNK_DELAY_MS)
    )
    return MockSynthTTSAdapter(chunk_delay_ms=chunk_delay_ms)


__all__ = [
    "DEFAULT_MOCK_TTS_AMPLITUDE",
    "DEFAULT_MOCK_TTS_CHUNK_DELAY_MS",
    "DEFAULT_MOCK_TTS_MAX_DURATION_MS",
    "DEFAULT_MOCK_TTS_MIN_DURATION_MS",
    "DEFAULT_MOCK_TTS_MS_PER_CHAR",
    "OPENAI_TTS_PCM_SAMPLE_RATE",
    "MockSynthTTSAdapter",
    "OpenAICompatibleTTSAdapter",
    "TTSAdapter",
    "TTSError",
    "create_tts_adapter",
    "resample_pcm16_mono",
]
