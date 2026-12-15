"""Comprehensive unit tests for P1 audio codec, ASR adapters, and streaming TTS adapters."""

from __future__ import annotations

import asyncio
import io
import json
import math
import struct
import time
import wave
from collections.abc import AsyncIterator

import httpx
import pytest

from app.config import Settings
from app.pipeline.asr_adapter import (
    DEFAULT_MOCK_ASR_TEXT,
    ASRError,
    ASRResult,
    MockASRAdapter,
    OpenAICompatibleASRAdapter,
    create_asr_adapter,
    pcm16k_to_wav_bytes,
)
from app.pipeline.audio_codec import (
    PCM_20MS_BYTES,
    PCM_60MS_BYTES,
    PCM_CHANNELS,
    PCM_SAMPLE_RATE,
    PCM_SAMPLE_WIDTH,
    AudioCodec,
    AudioCodecEnum,
    Pcm16kCodec,
    UnsupportedCodecError,
    chunk_pcm16k,
    compute_pcm16k_stats,
    get_audio_codec,
    is_codec_supported,
    supported_codecs,
)
from app.pipeline.tts_adapter import (
    MockSynthTTSAdapter,
    OpenAICompatibleTTSAdapter,
    TTSError,
    create_tts_adapter,
    resample_pcm16_mono,
)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _make_sine_pcm(
    duration_ms: float,
    *,
    amplitude: int = 6000,
    freq_hz: float = 440.0,
    sample_rate: int = PCM_SAMPLE_RATE,
) -> bytes:
    """Synthesize signed 16-bit LE Mono PCM sine wave of `duration_ms`."""
    num_samples = int(round((duration_ms / 1000.0) * sample_rate))
    samples = [
        int(round(amplitude * math.sin(2.0 * math.pi * freq_hz * i / sample_rate)))
        for i in range(num_samples)
    ]
    return struct.pack(f"<{num_samples}h", *samples)


def _make_constant_pcm(num_samples: int, value: int) -> bytes:
    return struct.pack(f"<{num_samples}h", *([value] * num_samples))


async def _iter_chunks(chunks: list[bytes]) -> AsyncIterator[bytes]:
    for chunk in chunks:
        await asyncio.sleep(0)
        yield chunk


# ---------------------------------------------------------------------------
# AudioCodec & Pcm16kCodec Tests
# ---------------------------------------------------------------------------


def test_pcm16k_constants_and_codec_basics() -> None:
    assert PCM_SAMPLE_RATE == 16000
    assert PCM_CHANNELS == 1
    assert PCM_SAMPLE_WIDTH == 2
    assert PCM_20MS_BYTES == 640
    assert PCM_60MS_BYTES == 1920

    codec = Pcm16kCodec()
    assert isinstance(codec, AudioCodec)
    assert codec.codec_name == AudioCodecEnum.PCM_16K
    assert codec.frame_bytes(20) == 640
    assert codec.frame_bytes(60) == 1920

    for bad_ms in (0, -20, 10, 30, 40, True):
        with pytest.raises(ValueError, match="Unsupported frame_ms"):
            codec.frame_bytes(bad_ms)  # type: ignore[arg-type]


def test_pcm16k_alignment_validation_and_passthrough() -> None:
    codec = Pcm16kCodec()
    pcm = _make_sine_pcm(20.0)
    assert len(pcm) == PCM_20MS_BYTES
    assert codec.decode_to_pcm16k(pcm) == pcm
    assert codec.encode_from_pcm16k(pcm) == pcm
    assert codec.decode_to_pcm16k(b"") == b""
    assert codec.encode_from_pcm16k(bytearray(pcm)) == pcm

    # Odd byte length violates 16-bit s16le 2-byte sample alignment
    for odd_data in (b"\x00", b"\x01\x02\x03", pcm[:-1]):
        with pytest.raises(ValueError, match="must be even"):
            codec.decode_to_pcm16k(odd_data)
        with pytest.raises(ValueError, match="must be even"):
            codec.encode_from_pcm16k(odd_data)
        with pytest.raises(ValueError, match="must be even"):
            chunk_pcm16k(odd_data)
        with pytest.raises(ValueError, match="must be even"):
            compute_pcm16k_stats(odd_data)


def test_chunk_pcm16k_20ms_60ms_and_padding() -> None:
    assert chunk_pcm16k(b"") == []
    assert Pcm16kCodec.chunk_pcm16k(b"") == []

    # 50ms = 1600 bytes -> 2 full 20ms (640B) chunks + 1 trailing 320B chunk
    pcm_50ms = _make_sine_pcm(50.0)
    assert len(pcm_50ms) == 1600

    padded_20 = chunk_pcm16k(pcm_50ms, frame_ms=20, pad_last=True)
    assert len(padded_20) == 3
    assert all(len(c) == PCM_20MS_BYTES for c in padded_20)
    assert padded_20[0] == pcm_50ms[:640]
    assert padded_20[1] == pcm_50ms[640:1280]
    assert padded_20[2] == pcm_50ms[1280:] + b"\x00" * 320

    unpadded_20 = Pcm16kCodec.chunk_pcm16k(pcm_50ms, frame_ms=20, pad_last=False)
    assert [len(c) for c in unpadded_20] == [640, 640, 320]
    assert b"".join(unpadded_20) == pcm_50ms

    # 60ms chunking (1920B)
    padded_60 = chunk_pcm16k(pcm_50ms, frame_ms=60, pad_last=True)
    assert len(padded_60) == 1
    assert len(padded_60[0]) == PCM_60MS_BYTES
    assert padded_60[0][:1600] == pcm_50ms
    assert padded_60[0][1600:] == b"\x00" * 320


def test_compute_pcm16k_stats_duration_and_rms() -> None:
    assert compute_pcm16k_stats(b"") == (0.0, 0.0)

    # All-zero 60ms frame
    silence_60ms = b"\x00" * PCM_60MS_BYTES
    dur, rms = compute_pcm16k_stats(silence_60ms)
    assert dur == pytest.approx(60.0)
    assert rms == 0.0

    # Constant DC level of -1234 -> exact RMS 1234.0
    dc_pcm = _make_constant_pcm(320, -1234)
    dur_dc, rms_dc = Pcm16kCodec.compute_pcm16k_stats(dc_pcm)
    assert dur_dc == pytest.approx(20.0)
    assert rms_dc == pytest.approx(1234.0)

    # Sine wave amplitude 6000 -> RMS ~ 6000 / sqrt(2) = 4242.64
    sine_100ms = _make_sine_pcm(100.0, amplitude=6000, freq_hz=400.0)
    dur_sine, rms_sine = compute_pcm16k_stats(sine_100ms)
    assert dur_sine == pytest.approx(100.0)
    assert rms_sine == pytest.approx(6000.0 / math.sqrt(2.0), rel=0.02)


def test_audio_codec_registry_and_unsupported_opus() -> None:
    assert supported_codecs() == (AudioCodecEnum.PCM_16K,)

    assert is_codec_supported(AudioCodecEnum.PCM_16K) is True
    assert is_codec_supported("pcm_16k") is True
    assert is_codec_supported(" PCM_16K ") is True

    assert is_codec_supported(AudioCodecEnum.OPUS) is False
    assert is_codec_supported("opus") is False
    assert is_codec_supported(AudioCodecEnum.NONE) is False
    assert is_codec_supported("none") is False
    assert is_codec_supported("mp3") is False

    codec = get_audio_codec("pcm_16k")
    assert isinstance(codec, Pcm16kCodec)
    assert isinstance(get_audio_codec(AudioCodecEnum.PCM_16K), Pcm16kCodec)

    for unsupported in (AudioCodecEnum.OPUS, "opus", AudioCodecEnum.NONE, "none", "aac"):
        with pytest.raises(UnsupportedCodecError):
            get_audio_codec(unsupported)


# ---------------------------------------------------------------------------
# MockASRAdapter & OpenAICompatibleASRAdapter Tests
# ---------------------------------------------------------------------------


async def test_mock_asr_silence_short_and_low_rms_return_empty() -> None:
    asr = MockASRAdapter()

    # 1. Empty audio (0 bytes) -> ""
    res_empty = await asr.transcribe_pcm16k(b"")
    assert isinstance(res_empty, ASRResult)
    assert res_empty.text == ""
    assert res_empty.duration_ms == 0.0
    assert res_empty.rms == 0.0
    assert res_empty.latency_ms >= 0.0

    # 2. Loud but < 60ms (20ms = 640B and just-under-60ms = 1918B) -> ""
    loud_20ms = _make_sine_pcm(20.0, amplitude=8000)
    res_20ms = await asr.transcribe_pcm16k(loud_20ms)
    assert res_20ms.text == ""
    assert res_20ms.duration_ms == pytest.approx(20.0)
    assert res_20ms.rms > 50.0

    loud_under_60ms = _make_constant_pcm(959, 5000)  # 1918 bytes = 59.9375ms
    res_under_60 = await asr.transcribe_pcm16k(loud_under_60ms)
    assert res_under_60.text == ""
    assert res_under_60.duration_ms < 60.0

    # 3. >= 60ms all-zero silence (1920B and 3200B) -> ""
    res_zero_60 = await asr.transcribe_pcm16k(b"\x00" * PCM_60MS_BYTES)
    assert res_zero_60.text == ""
    assert res_zero_60.duration_ms == pytest.approx(60.0)
    assert res_zero_60.rms == 0.0

    res_zero_100 = await asr.transcribe_pcm16k(b"\x00" * 3200)
    assert res_zero_100.text == ""

    # 4. >= 60ms low-RMS noise (amplitude 25 -> RMS=25 < 50) -> ""
    low_rms_100ms = _make_constant_pcm(1600, 25)
    res_low_rms = await asr.transcribe_pcm16k(low_rms_100ms)
    assert res_low_rms.text == ""
    assert res_low_rms.duration_ms == pytest.approx(100.0)
    assert res_low_rms.rms == pytest.approx(25.0)
    assert asr.call_count == 6


async def test_mock_asr_loud_pcm_default_fixed_and_stream() -> None:
    # Exact 60ms threshold (1920 bytes) with RMS >= 50 triggers default text
    loud_60ms = _make_constant_pcm(960, 100)
    asr_default = MockASRAdapter()
    res = await asr_default.transcribe_pcm16k(loud_60ms)
    assert res.text == DEFAULT_MOCK_ASR_TEXT
    assert res.duration_ms == pytest.approx(60.0)
    assert res.rms == pytest.approx(100.0)

    # Custom default_text & fixed_text precedence
    asr_custom = MockASRAdapter(default_text="自定义默认词")
    assert (await asr_custom.transcribe_pcm16k(loud_60ms)).text == "自定义默认词"

    asr_fixed = MockASRAdapter(default_text="不会被用到", fixed_text="今天好累啊")
    res_fixed = await asr_fixed.transcribe_pcm16k(_make_sine_pcm(120.0, amplitude=4000))
    assert res_fixed.text == "今天好累啊"
    assert res_fixed.duration_ms == pytest.approx(120.0)
    assert res_fixed.rms > 2000.0

    # Streaming helper across multiple 20ms chunks
    chunks = chunk_pcm16k(_make_sine_pcm(100.0, amplitude=5000), frame_ms=20)
    res_stream = await asr_fixed.transcribe_stream(_iter_chunks(chunks))
    assert res_stream.text == "今天好累啊"
    assert res_stream.duration_ms == pytest.approx(100.0)


def test_pcm16k_to_wav_bytes_header_and_roundtrip() -> None:
    pcm = _make_sine_pcm(80.0, amplitude=5000)
    wav_bytes = pcm16k_to_wav_bytes(pcm)
    assert wav_bytes[:4] == b"RIFF"
    assert wav_bytes[8:12] == b"WAVE"
    assert OpenAICompatibleASRAdapter.encode_wav(pcm) == wav_bytes

    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        assert wf.getnchannels() == PCM_CHANNELS
        assert wf.getsampwidth() == PCM_SAMPLE_WIDTH
        assert wf.getframerate() == PCM_SAMPLE_RATE
        assert wf.getnframes() == len(pcm) // PCM_SAMPLE_WIDTH
        assert wf.readframes(wf.getnframes()) == pcm

    with pytest.raises(ValueError, match="must be even"):
        pcm16k_to_wav_bytes(b"\x01\x02\x03")


async def test_openai_asr_adapter_multipart_post_and_errors() -> None:
    captured_requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured_requests.append(request)
        if request.url.path.endswith("/fail/audio/transcriptions"):
            return httpx.Response(500, text="upstream boom")
        if request.url.path.endswith("/badjson/audio/transcriptions"):
            return httpx.Response(200, json={"unexpected": 123})
        return httpx.Response(200, json={"text": "  帮我定个闹钟  "})

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        adapter = OpenAICompatibleASRAdapter(
            base_url="https://api.example.test/v1/",
            api_key="sk-asr-secret",
            model="whisper-1",
            language="zh",
            client=client,
        )
        assert adapter.endpoint_url == "https://api.example.test/v1/audio/transcriptions"

        # Silence short-circuits without hitting upstream HTTP
        silent_res = await adapter.transcribe_pcm16k(b"\x00" * PCM_60MS_BYTES)
        assert silent_res.text == ""
        assert len(captured_requests) == 0

        # Loud speech posts valid RIFF/WAVE multipart form
        pcm = _make_sine_pcm(100.0, amplitude=5000)
        res = await adapter.transcribe_pcm16k(pcm)
        assert res.text == "帮我定个闹钟"
        assert res.duration_ms == pytest.approx(100.0)
        assert len(captured_requests) == 1

        req = captured_requests[0]
        assert req.method == "POST"
        assert str(req.url) == "https://api.example.test/v1/audio/transcriptions"
        assert req.headers["authorization"] == "Bearer sk-asr-secret"
        assert "multipart/form-data" in req.headers["content-type"]
        body = req.content
        assert b'name="file"; filename="audio.wav"' in body
        assert b"RIFF" in body and b"WAVE" in body
        assert b"whisper-1" in body

        # HTTP 500 -> ASRError
        failing = OpenAICompatibleASRAdapter(
            base_url="https://api.example.test/fail",
            api_key="sk-test",
            client=client,
        )
        with pytest.raises(ASRError, match="HTTP 500"):
            await failing.transcribe_pcm16k(pcm)

        # Missing 'text' field -> ASRError
        bad_json = OpenAICompatibleASRAdapter(
            base_url="https://api.example.test/badjson",
            api_key="sk-test",
            client=client,
        )
        with pytest.raises(ASRError, match="missing string 'text'"):
            await bad_json.transcribe_pcm16k(pcm)


def test_create_asr_adapter_factory() -> None:
    s_mock = Settings(
        _env_file=None,  # type: ignore[call-arg]
        asr_provider="mock",
        mock_asr_default_text="测试语音默认词",
    )
    a_mock = create_asr_adapter(s_mock)
    assert isinstance(a_mock, MockASRAdapter)
    assert a_mock.default_text == "测试语音默认词"

    # openai requested without API key -> safe offline fallback to MockASRAdapter
    s_no_key = Settings(
        _env_file=None,  # type: ignore[call-arg]
        asr_provider="openai",
        llm_api_key="",
    )
    assert isinstance(create_asr_adapter(s_no_key), MockASRAdapter)

    # openai configured with API key -> OpenAICompatibleASRAdapter
    s_openai = Settings(
        _env_file=None,  # type: ignore[call-arg]
        asr_provider="openai",
        llm_base_url="https://custom.llm.local/v1",
        llm_api_key="sk-live-key",
    )
    a_openai = create_asr_adapter(s_openai)
    assert isinstance(a_openai, OpenAICompatibleASRAdapter)
    assert a_openai.endpoint_url == "https://custom.llm.local/v1/audio/transcriptions"


# ---------------------------------------------------------------------------
# MockSynthTTSAdapter & OpenAICompatibleTTSAdapter Tests
# ---------------------------------------------------------------------------


async def test_mock_synth_tts_empty_and_valid_640b_1920b_pcm() -> None:
    tts = MockSynthTTSAdapter(chunk_delay_ms=0)
    codec = Pcm16kCodec()

    # Empty & whitespace-only text yields 0 chunks
    assert [c async for c in tts.synthesize_stream("")] == []
    assert [c async for c in tts.synthesize_stream("   \t\n  ")] == []
    assert tts.call_count == 0

    # Non-empty text -> deterministic exact 640B (20ms) PCM frames with non-zero RMS
    text = "辛苦啦，先伸个懒腰喝口温水吧！"
    chunks_a = [c async for c in tts.synthesize_stream(text, frame_ms=20)]
    chunks_b = [c async for c in tts.synthesize_stream(text, frame_ms=20)]

    assert len(chunks_a) >= 10
    assert chunks_a == chunks_b  # 100% deterministic across calls
    assert all(len(c) == PCM_20MS_BYTES for c in chunks_a)
    for c in chunks_a:
        assert codec.decode_to_pcm16k(c) == c

    full_pcm = b"".join(chunks_a)
    duration_ms, rms = compute_pcm16k_stats(full_pcm)
    assert duration_ms == pytest.approx(len(chunks_a) * 20.0)
    assert rms > 100.0

    # 60ms framing produces exact 1920B chunks
    chunks_60 = [c async for c in tts.synthesize_stream("你好呀", frame_ms=60)]
    assert len(chunks_60) >= 3
    assert all(len(c) == PCM_60MS_BYTES for c in chunks_60)

    # Invalid frame_ms raises ValueError
    with pytest.raises(ValueError, match="Unsupported frame_ms"):
        async for _ in tts.synthesize_stream("hello", frame_ms=30):
            pass


async def test_mock_synth_tts_first_chunk_fast_and_immediate_cancellation() -> None:
    # Default chunk_delay_ms (~5ms) ensures fast first audio AND clean mid-stream barge-in cancel
    tts = MockSynthTTSAdapter(chunk_delay_ms=10)
    received: list[bytes] = []
    first_chunk_event = asyncio.Event()
    cancelled_seen = False

    t_start = time.monotonic()
    first_chunk_ms: float | None = None

    long_text = "这是一段足够长用于打断测试的流式合成语音内容！"
    baseline_tasks = set(asyncio.all_tasks())

    async def consumer() -> None:
        nonlocal cancelled_seen, first_chunk_ms
        try:
            async for chunk in tts.synthesize_stream(long_text):
                if first_chunk_ms is None:
                    first_chunk_ms = (time.monotonic() - t_start) * 1000.0
                received.append(chunk)
                first_chunk_event.set()
        except asyncio.CancelledError:
            cancelled_seen = True
            raise

    task = asyncio.create_task(consumer())
    await asyncio.wait_for(first_chunk_event.wait(), timeout=0.5)
    assert first_chunk_ms is not None and first_chunk_ms < 500.0

    # Cancel immediately after first chunk (barge-in simulation)
    t_cancel = time.monotonic()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    cancel_elapsed_ms = (time.monotonic() - t_cancel) * 1000.0

    assert cancelled_seen is True
    assert cancel_elapsed_ms < 100.0
    assert 1 <= len(received) < 5  # Stopped promptly mid-stream
    # Zero leaked background tasks after cancellation
    assert set(asyncio.all_tasks()) == baseline_tasks


async def test_mock_tts_to_mock_asr_roundtrip() -> None:
    """Verify MockSynthTTS PCM output satisfies MockASR energy & duration contract."""
    tts = MockSynthTTSAdapter(chunk_delay_ms=0)
    asr = MockASRAdapter(fixed_text="闭环语音测试通过")
    result = await asr.transcribe_stream(tts.synthesize_stream("你好"))
    assert result.text == "闭环语音测试通过"
    assert result.duration_ms >= 200.0
    assert result.rms > 100.0


def test_resample_pcm16_mono_24k_to_16k_and_passthrough() -> None:
    # 16kHz -> 16kHz is lossless passthrough
    pcm_16k = _make_sine_pcm(40.0, sample_rate=16000)
    assert resample_pcm16_mono(pcm_16k, 16000, 16000) == pcm_16k
    assert resample_pcm16_mono(b"", 24000, 16000) == b""

    # 100ms @ 24kHz (2400 samples = 4800B) -> 100ms @ 16kHz (1600 samples = 3200B)
    pcm_24k = _make_sine_pcm(100.0, amplitude=6000, freq_hz=440.0, sample_rate=24000)
    assert len(pcm_24k) == 4800
    resampled = resample_pcm16_mono(pcm_24k, 24000, 16000)
    assert len(resampled) == 3200
    dur_ms, rms = compute_pcm16k_stats(resampled)
    assert dur_ms == pytest.approx(100.0)
    assert rms == pytest.approx(6000.0 / math.sqrt(2.0), rel=0.05)

    with pytest.raises(ValueError, match="Sample rates must be positive"):
        resample_pcm16_mono(pcm_16k, 0, 16000)


async def test_openai_tts_adapter_streaming_resample_framing_and_errors() -> None:
    # Build 50ms of 24kHz PCM (1200 samples = 2400B -> 800 samples = 1600B at 16kHz
    # -> 2 full 640B frames + 1 tail frame zero-padded from 320B to 640B).
    pcm_24k = _make_sine_pcm(50.0, amplitude=5000, freq_hz=330.0, sample_rate=24000)
    captured_payloads: list[dict[str, object]] = []

    class UnevenByteStream(httpx.AsyncByteStream):
        def __init__(self, data: bytes) -> None:
            self._data = data

        async def __aiter__(self) -> AsyncIterator[bytes]:
            # Deliberately split on odd byte boundaries to verify stream alignment handling
            cuts = [137, 501, 1111, len(self._data)]
            prev = 0
            for cut in cuts:
                await asyncio.sleep(0)
                yield self._data[prev:cut]
                prev = cut

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/fail/audio/speech"):
            return httpx.Response(503, text="tts unavailable")
        captured_payloads.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(200, stream=UnevenByteStream(pcm_24k))

    transport = httpx.MockTransport(handler)
    async with httpx.AsyncClient(transport=transport) as client:
        adapter = OpenAICompatibleTTSAdapter(
            base_url="https://tts.example.test/v1",
            api_key="sk-tts-secret",
            model="tts-1",
            voice="nova",
            upstream_sample_rate=24000,
            client=client,
        )
        assert adapter.endpoint_url == "https://tts.example.test/v1/audio/speech"

        # Whitespace text -> 0 chunks and 0 HTTP requests
        assert [c async for c in adapter.synthesize_stream("   ")] == []
        assert len(captured_payloads) == 0

        # Streamed 24kHz PCM -> resampled & framed into exact 640B 16kHz frames
        frames = [c async for c in adapter.synthesize_stream("你好世界", frame_ms=20)]
        assert len(frames) == 3
        assert all(len(f) == PCM_20MS_BYTES for f in frames)
        assert captured_payloads == [
            {
                "model": "tts-1",
                "input": "你好世界",
                "voice": "nova",
                "response_format": "pcm",
                "speed": 1.0,
            }
        ]
        # Verify streaming resampler output matches single-shot resample bit-for-bit
        expected_16k = resample_pcm16_mono(pcm_24k, 24000, 16000)
        assert b"".join(frames)[: len(expected_16k)] == expected_16k
        assert b"".join(frames)[len(expected_16k) :] == b"\x00" * (
            PCM_20MS_BYTES - (len(expected_16k) % PCM_20MS_BYTES)
        )

        # HTTP 503 -> TTSError
        failing = OpenAICompatibleTTSAdapter(
            base_url="https://tts.example.test/fail",
            api_key="sk-test",
            client=client,
        )
        with pytest.raises(TTSError, match="HTTP 503"):
            async for _ in failing.synthesize_stream("测试失败"):
                pass


def test_create_tts_adapter_factory() -> None:
    s_mock = Settings(
        _env_file=None,  # type: ignore[call-arg]
        tts_provider="mock",
    )
    assert isinstance(create_tts_adapter(s_mock), MockSynthTTSAdapter)

    s_edge = Settings(
        _env_file=None,  # type: ignore[call-arg]
        tts_provider="edge",
    )
    assert isinstance(create_tts_adapter(s_edge), MockSynthTTSAdapter)

    s_openai_no_key = Settings(
        _env_file=None,  # type: ignore[call-arg]
        tts_provider="openai",
        llm_api_key="",
    )
    assert isinstance(create_tts_adapter(s_openai_no_key), MockSynthTTSAdapter)

    s_openai = Settings(
        _env_file=None,  # type: ignore[call-arg]
        tts_provider="openai",
        llm_base_url="https://tts.local/v1",
        llm_api_key="sk-tts-live",
    )
    adapter = create_tts_adapter(s_openai)
    assert isinstance(adapter, OpenAICompatibleTTSAdapter)
    assert adapter.endpoint_url == "https://tts.local/v1/audio/speech"


async def test_openai_tts_adapter_60ms_and_cancellation() -> None:
    chunk_16k = _make_sine_pcm(60.0, amplitude=4000, sample_rate=16000)
    stream_closed = False

    class SlowByteStream(httpx.AsyncByteStream):
        async def __aiter__(self) -> AsyncIterator[bytes]:
            nonlocal stream_closed
            try:
                for _ in range(20):
                    yield chunk_16k
                    await asyncio.sleep(0.02)
            finally:
                stream_closed = True

    transport = httpx.MockTransport(
        lambda _req: httpx.Response(200, stream=SlowByteStream())
    )
    async with httpx.AsyncClient(transport=transport) as client:
        adapter = OpenAICompatibleTTSAdapter(
            base_url="https://tts.example.test/v1",
            api_key="sk-test",
            upstream_sample_rate=16000,
            client=client,
        )
        got_first = asyncio.Event()
        received: list[bytes] = []

        async def _consume() -> None:
            async for frame in adapter.synthesize_stream("测试60毫秒和打断", frame_ms=60):
                received.append(frame)
                got_first.set()

        task = asyncio.create_task(_consume())
        await asyncio.wait_for(got_first.wait(), timeout=0.5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

        assert len(received) >= 1
        assert all(len(f) == PCM_60MS_BYTES for f in received)
        assert stream_closed is True


async def test_openai_adapters_aclose_lifecycle() -> None:
    # External client must remain open after adapter.aclose()
    async with httpx.AsyncClient() as ext_client:
        asr = OpenAICompatibleASRAdapter(
            base_url="https://example.test/v1",
            api_key="sk-test",
            client=ext_client,
        )
        tts = OpenAICompatibleTTSAdapter(
            base_url="https://example.test/v1",
            api_key="sk-test",
            client=ext_client,
        )
        await asr.aclose()
        await tts.aclose()
        assert not ext_client.is_closed

    # Owned clients close cleanly and idempotently
    asr_owned = OpenAICompatibleASRAdapter(
        base_url="https://example.test/v1",
        api_key="sk-test",
    )
    tts_owned = OpenAICompatibleTTSAdapter(
        base_url="https://example.test/v1",
        api_key="sk-test",
    )
    _ = asr_owned._get_client()
    _ = tts_owned._get_client()
    await asr_owned.aclose()
    await asr_owned.aclose()
    await tts_owned.aclose()
    await tts_owned.aclose()

