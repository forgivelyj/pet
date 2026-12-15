"""Comprehensive unit tests for P2/P3 OpusCodec, LibOpusBackend, and dynamic codec routing.

Aligned with docs/design/protocol.md (§2.4, §3.2, §3.8, §4) and
docs/design/roadmap.md (§4.1 Wave 1 `p23-audio-opus`, §4.3).
"""

from __future__ import annotations

import ctypes
import ctypes.util
import logging
import math
import struct
import zlib

import pytest

from app.gateway.ws_manager import negotiate_audio
from app.pipeline.audio_codec import (
    MAX_BINARY_FRAME_BYTES,
    OPUS_20MS_SAMPLES,
    OPUS_60MS_SAMPLES,
    OPUS_APPLICATION_VOIP,
    OPUS_DEFAULT_BITRATE,
    OPUS_MAX_PACKET_BYTES,
    PCM_20MS_BYTES,
    PCM_60MS_BYTES,
    PCM_CHANNELS,
    PCM_SAMPLE_RATE,
    AudioCodec,
    AudioCodecEnum,
    DeviceAudioCodecs,
    LibOpusBackend,
    OpusBackend,
    OpusCodec,
    OpusCodecError,
    Pcm16kCodec,
    UnsupportedCodecError,
    clear_opus_probe_cache,
    compute_pcm16k_stats,
    get_audio_codec,
    is_codec_supported,
    is_opus_available,
    is_opus_enabled,
    libopus_version,
    opus_codec_context,
    register_opus_backend,
    resolve_device_codecs,
    set_opus_enabled,
    supported_codecs,
)
from app.protocol.schemas import DeviceCapabilities

# ---------------------------------------------------------------------------
# Helpers & Deterministic Fake OpusBackend
# ---------------------------------------------------------------------------


def _make_sine_pcm(
    duration_ms: float,
    *,
    amplitude: int = 8000,
    freq_hz: float = 440.0,
    sample_rate: int = PCM_SAMPLE_RATE,
) -> bytes:
    """Synthesize deterministic 16kHz s16le Mono PCM sine audio."""
    num_samples = int(round((duration_ms / 1000.0) * sample_rate))
    samples = [
        int(round(amplitude * math.sin(2.0 * math.pi * freq_hz * i / sample_rate)))
        for i in range(num_samples)
    ]
    return struct.pack(f"<{num_samples}h", *samples)


class FakeOpusBackend:
    """Deterministic lossless fake OpusBackend using zlib framing for unit tests."""

    _MAGIC = b"FOPU"

    def __init__(self) -> None:
        self.encode_calls: list[tuple[int, int]] = []
        self.decode_calls: list[tuple[int, int]] = []
        self.closed: bool = False

    def encode(self, pcm: bytes, frame_samples: int) -> bytes:
        if self.closed:
            raise OpusCodecError("FakeOpusBackend is closed")
        self.encode_calls.append((len(pcm), frame_samples))
        compressed = zlib.compress(pcm, level=6)
        return self._MAGIC + struct.pack("<H", frame_samples) + compressed

    def decode(self, packet: bytes, frame_samples: int) -> bytes:
        if self.closed:
            raise OpusCodecError("FakeOpusBackend is closed")
        self.decode_calls.append((len(packet), frame_samples))
        if len(packet) < 6 or not packet.startswith(self._MAGIC):
            raise OpusCodecError("Invalid fake Opus packet header")
        encoded_samples = struct.unpack("<H", packet[4:6])[0]
        if encoded_samples > frame_samples:
            raise OpusCodecError(
                f"Decoded frame ({encoded_samples} samples) exceeds buffer ({frame_samples})"
            )
        try:
            return zlib.decompress(packet[6:])
        except zlib.error as exc:
            raise OpusCodecError(f"Corrupt fake Opus payload: {exc}") from exc

    def close(self) -> None:
        self.closed = True


@pytest.fixture(autouse=True)
def _restore_global_codec_state() -> None:
    """Ensure every test starts and ends with clean P1-compatible global codec state."""
    prev_enabled = is_opus_enabled()
    try:
        set_opus_enabled(False)
        register_opus_backend(None)
        clear_opus_probe_cache()
        yield
    finally:
        set_opus_enabled(prev_enabled)
        register_opus_backend(None)
        clear_opus_probe_cache()


# ---------------------------------------------------------------------------
# 1. Dynamic Routing: Pcm16kCodec vs OpusCodec Registry & Capability Resolution
# ---------------------------------------------------------------------------


def test_default_registry_preserves_p1_pcm_only_behavior() -> None:
    assert is_opus_enabled() is False
    assert supported_codecs() == (AudioCodecEnum.PCM_16K,)
    assert is_codec_supported("pcm_16k") is True
    assert is_codec_supported(AudioCodecEnum.PCM_16K) is True
    assert is_codec_supported("opus") is False
    assert is_codec_supported(AudioCodecEnum.OPUS) is False
    assert is_codec_supported("none") is False
    assert is_codec_supported("mp3") is False

    assert isinstance(get_audio_codec("pcm_16k"), Pcm16kCodec)
    with pytest.raises(UnsupportedCodecError):
        get_audio_codec("opus")
    with pytest.raises(UnsupportedCodecError):
        get_audio_codec("none")
    with pytest.raises(UnsupportedCodecError):
        get_audio_codec("aac")


def test_dynamic_routing_with_injected_backend_and_context_manager() -> None:
    fake = FakeOpusBackend()
    assert isinstance(fake, OpusBackend)

    # Per-call injection activates Opus without mutating global P1 defaults
    assert supported_codecs(opus_backend=fake) == (AudioCodecEnum.PCM_16K, AudioCodecEnum.OPUS)
    assert is_codec_supported("opus", opus_backend=fake) is True
    assert is_codec_supported(" OPUS ", opus_backend=fake) is True
    assert is_codec_supported("opus", opus_enabled=False, opus_backend=fake) is False

    opus_20 = get_audio_codec("opus", frame_ms=20, opus_backend=fake)
    assert isinstance(opus_20, OpusCodec)
    assert opus_20.codec_name == AudioCodecEnum.OPUS
    assert opus_20.frame_ms == 20
    assert opus_20.frame_samples == OPUS_20MS_SAMPLES
    assert opus_20.expected_frame_bytes == PCM_20MS_BYTES
    assert opus_20.backend is fake

    opus_60 = get_audio_codec(AudioCodecEnum.OPUS, frame_ms=60, opus_backend=fake)
    assert isinstance(opus_60, OpusCodec)
    assert opus_60.frame_ms == 60
    assert opus_60.frame_samples == OPUS_60MS_SAMPLES
    assert opus_60.expected_frame_bytes == PCM_60MS_BYTES

    # Explicit opus_enabled=False overrides even an injected backend
    with pytest.raises(UnsupportedCodecError, match="supported: pcm_16k"):
        get_audio_codec("opus", opus_enabled=False, opus_backend=fake)

    # Scoped context manager activates Opus globally and restores cleanly on exit
    created_backends: list[FakeOpusBackend] = []

    def factory() -> FakeOpusBackend:
        inst = FakeOpusBackend()
        created_backends.append(inst)
        return inst

    with opus_codec_context(enabled=True, backend_factory=factory):
        assert is_opus_enabled() is True
        assert supported_codecs() == (AudioCodecEnum.PCM_16K, AudioCodecEnum.OPUS)
        assert is_codec_supported("opus") is True
        codec = get_audio_codec("opus", frame_ms=60)
        assert isinstance(codec, OpusCodec)
        assert codec.frame_ms == 60
        assert len(created_backends) == 1
        assert codec.backend is created_backends[0]

    # Restored to P1 defaults after exiting context
    assert is_opus_enabled() is False
    assert supported_codecs() == (AudioCodecEnum.PCM_16K,)
    assert is_codec_supported("opus") is False


def test_resolve_device_codecs_matrix_and_isolation(caplog: pytest.LogCaptureFixture) -> None:
    created: list[FakeOpusBackend] = []

    def factory() -> FakeOpusBackend:
        backend = FakeOpusBackend()
        created.append(backend)
        return backend

    # 1. Both opus with opus_enabled=True -> two distinct stateful OpusCodec instances
    with resolve_device_codecs(
        AudioCodecEnum.OPUS,
        AudioCodecEnum.OPUS,
        opus_enabled=True,
        frame_ms=60,
        opus_backend_factory=factory,
        device_id="esp32_desk_01",
    ) as resolved:
        assert isinstance(resolved, DeviceAudioCodecs)
        assert resolved.audio_in == AudioCodecEnum.OPUS
        assert resolved.audio_out == AudioCodecEnum.OPUS
        assert resolved.frame_ms == 60
        assert resolved.downgraded_in is False
        assert resolved.downgraded_out is False
        assert isinstance(resolved.audio_in_codec, OpusCodec)
        assert isinstance(resolved.audio_out_codec, OpusCodec)
        assert resolved.audio_in_codec is not resolved.audio_out_codec
        assert resolved.audio_in_codec.backend is not resolved.audio_out_codec.backend
        assert resolved.audio_in_codec.frame_ms == 60
        assert resolved.audio_out_codec.frame_ms == 60
        assert len(created) == 2

    # Exiting context closes both backends cleanly
    assert all(b.closed for b in created)

    # 2. Asymmetric capabilities: pcm_16k in / opus out and opus in / none out
    asym_1 = resolve_device_codecs(
        "pcm_16k",
        "opus",
        opus_enabled=True,
        opus_backend_factory=FakeOpusBackend,
    )
    assert asym_1.audio_in == AudioCodecEnum.PCM_16K
    assert isinstance(asym_1.audio_in_codec, Pcm16kCodec)
    assert asym_1.audio_out == AudioCodecEnum.OPUS
    assert isinstance(asym_1.audio_out_codec, OpusCodec)
    assert asym_1.downgraded_in is False and asym_1.downgraded_out is False

    asym_2 = resolve_device_codecs(
        "opus",
        "none",
        opus_enabled=True,
        opus_backend_factory=FakeOpusBackend,
    )
    assert asym_2.audio_in == AudioCodecEnum.OPUS
    assert isinstance(asym_2.audio_in_codec, OpusCodec)
    assert asym_2.audio_out == AudioCodecEnum.NONE
    assert asym_2.audio_out_codec is None

    # 3. opus_enabled=False -> graceful downgrade opus -> pcm_16k while preserving none
    with caplog.at_level(logging.WARNING, logger="app.pipeline.audio_codec"):
        downgraded = resolve_device_codecs(
            "opus",
            "none",
            opus_enabled=False,
            opus_backend_factory=FakeOpusBackend,
            device_id="vehicle_01",
        )
    assert downgraded.audio_in == AudioCodecEnum.PCM_16K
    assert isinstance(downgraded.audio_in_codec, Pcm16kCodec)
    assert downgraded.downgraded_in is True
    assert downgraded.audio_out == AudioCodecEnum.NONE
    assert downgraded.audio_out_codec is None
    assert downgraded.downgraded_out is False
    assert "requested=opus -> resolved=pcm_16k" in caplog.text

    # 4. Both none -> (None, None)
    silent = resolve_device_codecs("none", "none", opus_enabled=False)
    assert silent.audio_in == AudioCodecEnum.NONE
    assert silent.audio_out == AudioCodecEnum.NONE
    assert silent.audio_in_codec is None
    assert silent.audio_out_codec is None

    # 5. Invalid codec names or invalid frame_ms rejected
    with pytest.raises(UnsupportedCodecError):
        resolve_device_codecs("mp3", "pcm_16k")
    with pytest.raises(UnsupportedCodecError):
        resolve_device_codecs("pcm_16k", "flac")
    with pytest.raises(ValueError, match="Unsupported frame_ms"):
        resolve_device_codecs("pcm_16k", "pcm_16k", frame_ms=30)


def test_resolve_device_codecs_cleans_up_in_codec_if_out_creation_fails() -> None:
    created: list[FakeOpusBackend] = []

    def flaky_factory() -> FakeOpusBackend:
        if len(created) == 0:
            inst = FakeOpusBackend()
            created.append(inst)
            return inst
        raise RuntimeError("Simulated downlink encoder allocation failure")

    with pytest.raises(RuntimeError, match="downlink encoder allocation failure"):
        resolve_device_codecs(
            "opus",
            "opus",
            opus_enabled=True,
            opus_backend_factory=flaky_factory,
        )

    assert len(created) == 1
    assert created[0].closed is True


# ---------------------------------------------------------------------------
# 2. OpusCodec 20ms (640B) & 60ms (1920B) Round-Trip, Stream & Validation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("frame_ms", "expected_bytes", "expected_samples"),
    [
        (20, PCM_20MS_BYTES, OPUS_20MS_SAMPLES),
        (60, PCM_60MS_BYTES, OPUS_60MS_SAMPLES),
    ],
)
def test_opus_codec_roundtrip_20ms_and_60ms_with_fake_backend(
    frame_ms: int,
    expected_bytes: int,
    expected_samples: int,
) -> None:
    fake = FakeOpusBackend()
    codec = OpusCodec(
        sample_rate=PCM_SAMPLE_RATE,
        channels=PCM_CHANNELS,
        frame_ms=frame_ms,
        backend=fake,
    )
    assert isinstance(codec, AudioCodec)
    assert codec.codec_name == AudioCodecEnum.OPUS
    assert codec.sample_rate == 16000
    assert codec.channels == 1
    assert codec.frame_ms == frame_ms
    assert codec.frame_samples == expected_samples
    assert codec.expected_frame_bytes == expected_bytes
    assert codec.frame_bytes() == expected_bytes
    assert codec.frame_bytes(20) == PCM_20MS_BYTES
    assert codec.frame_bytes(60) == PCM_60MS_BYTES

    pcm = _make_sine_pcm(float(frame_ms))
    assert len(pcm) == expected_bytes

    # Supports bytes, bytearray, memoryview
    packet = codec.encode_from_pcm16k(pcm)
    assert isinstance(packet, bytes)
    assert 0 < len(packet) <= codec.max_packet_bytes
    assert codec.encode_from_pcm16k(bytearray(pcm)) == packet
    assert codec.encode_from_pcm16k(memoryview(pcm)) == packet

    decoded = codec.decode_to_pcm16k(packet)
    assert decoded == pcm
    assert codec.decode_to_pcm16k(bytearray(packet)) == pcm
    assert codec.decode_to_pcm16k(memoryview(packet)) == pcm

    assert fake.encode_calls[0] == (expected_bytes, expected_samples)
    assert fake.decode_calls[0] == (len(packet), expected_samples)

    codec.close()
    assert fake.closed is True


def test_opus_codec_encode_pcm_stream_and_decode_packets() -> None:
    fake = FakeOpusBackend()
    codec_20 = OpusCodec(frame_ms=20, backend=fake)

    # Empty PCM -> empty packets; empty packets -> empty PCM
    assert codec_20.encode_pcm_stream(b"") == []
    assert codec_20.decode_packets([]) == b""

    # 50ms PCM = 1600 bytes -> 2 full 20ms frames + 1 zero-padded 20ms frame (total 60ms = 1920B)
    pcm_50ms = _make_sine_pcm(50.0)
    assert len(pcm_50ms) == 1600

    packets_20 = codec_20.encode_pcm_stream(pcm_50ms, frame_ms=20)
    assert len(packets_20) == 3
    decoded_20 = codec_20.decode_packets(iter(packets_20))
    assert len(decoded_20) == 3 * PCM_20MS_BYTES
    assert decoded_20[:1600] == pcm_50ms
    assert decoded_20[1600:] == b"\x00" * 320

    # pad_last=False rejects unaligned trailing PCM
    with pytest.raises(ValueError, match="requires exact 640-byte PCM frames"):
        codec_20.encode_pcm_stream(pcm_50ms, frame_ms=20, pad_last=False)

    # Exact multiple with pad_last=False succeeds
    pcm_120ms = _make_sine_pcm(120.0)
    assert len(pcm_120ms) == 2 * PCM_60MS_BYTES
    packets_60 = codec_20.encode_pcm_stream(pcm_120ms, frame_ms=60, pad_last=False)
    assert len(packets_60) == 2
    assert codec_20.decode_packets(packets_60, frame_ms=60) == pcm_120ms

    # Default frame_ms on a 60ms OpusCodec uses 60ms framing automatically
    codec_60 = OpusCodec(frame_ms=60, backend=FakeOpusBackend())
    pkts_default_60 = codec_60.encode_pcm_stream(pcm_120ms)
    assert len(pkts_default_60) == 2
    assert codec_60.decode_packets(pkts_default_60) == pcm_120ms

    # Odd-length PCM or invalid frame_ms rejected
    with pytest.raises(ValueError, match="must be even"):
        codec_20.encode_pcm_stream(b"\x01\x02\x03")
    with pytest.raises(ValueError, match="Unsupported frame_ms"):
        codec_20.encode_pcm_stream(pcm_50ms, frame_ms=30)
    with pytest.raises(ValueError, match="Unsupported frame_ms"):
        codec_20.decode_packets(packets_20, frame_ms=40)


def test_opus_codec_validation_errors_and_faulty_backend_guards() -> None:
    fake = FakeOpusBackend()

    # Constructor validation
    for bad_ms in (0, -20, 10, 30, 40, 120, True):
        with pytest.raises(ValueError, match="Unsupported frame_ms"):
            OpusCodec(frame_ms=bad_ms, backend=fake)  # type: ignore[arg-type]

    for bad_sr in (8000, 24000, 48000, True):
        with pytest.raises(ValueError, match="sample_rate"):
            OpusCodec(sample_rate=bad_sr, backend=fake)  # type: ignore[arg-type]

    for bad_ch in (0, 2, True):
        with pytest.raises(ValueError, match="channels"):
            OpusCodec(channels=bad_ch, backend=fake)  # type: ignore[arg-type]

    for bad_br in (1000, 600000, True):
        with pytest.raises(ValueError, match="bitrate"):
            OpusCodec(bitrate=bad_br, backend=fake)  # type: ignore[arg-type]

    for bad_max in (0, -1, MAX_BINARY_FRAME_BYTES + 1, True):
        with pytest.raises(ValueError, match="max_packet_bytes"):
            OpusCodec(max_packet_bytes=bad_max, backend=fake)  # type: ignore[arg-type]

    with pytest.raises(TypeError, match="OpusBackend"):
        OpusCodec(backend=object())  # type: ignore[arg-type]

    # Runtime encode/decode input guards
    codec_20 = OpusCodec(frame_ms=20, max_packet_bytes=512, backend=fake)
    codec_60 = OpusCodec(frame_ms=60, backend=fake)

    # Empty, odd-aligned, short, and mismatched-duration PCM rejected
    for bad_pcm in (b"", b"\x00\x00" * 10, b"\x00" * PCM_60MS_BYTES):
        with pytest.raises(ValueError, match="requires exactly 640 bytes"):
            codec_20.encode_from_pcm16k(bad_pcm)

    with pytest.raises(ValueError, match="requires exactly 1920 bytes"):
        codec_60.encode_from_pcm16k(b"\x00" * PCM_20MS_BYTES)

    for odd_pcm in (b"\x01", b"\x01\x02\x03", b"\x00" * (PCM_20MS_BYTES - 1)):
        with pytest.raises(ValueError, match="must be even"):
            codec_20.encode_from_pcm16k(odd_pcm)

    with pytest.raises(TypeError, match="bytes-like"):
        codec_20.encode_from_pcm16k("not bytes")  # type: ignore[arg-type]

    # Empty, oversized, and non-bytes Opus packets rejected
    with pytest.raises(ValueError, match="must not be empty"):
        codec_20.decode_to_pcm16k(b"")
    with pytest.raises(ValueError, match="exceeds max 512 bytes"):
        codec_20.decode_to_pcm16k(b"\xaa" * 513)
    with pytest.raises(TypeError, match="bytes-like"):
        codec_20.decode_to_pcm16k("not bytes")  # type: ignore[arg-type]

    # Faulty backend outputs caught cleanly as OpusCodecError (subclass of ValueError)
    class _EmptyEncodeBackend:
        def encode(self, pcm: bytes, frame_samples: int) -> bytes:
            return b""

        def decode(self, packet: bytes, frame_samples: int) -> bytes:
            return b""

    class _OversizedEncodeBackend:
        def encode(self, pcm: bytes, frame_samples: int) -> bytes:
            return b"\x01" * (OPUS_MAX_PACKET_BYTES + 1)

        def decode(self, packet: bytes, frame_samples: int) -> bytes:
            return b"\x01\x02\x03"

    c_empty = OpusCodec(frame_ms=20, backend=_EmptyEncodeBackend())
    with pytest.raises(OpusCodecError, match="empty packet"):
        c_empty.encode_from_pcm16k(b"\x00" * PCM_20MS_BYTES)
    with pytest.raises(OpusCodecError, match="empty PCM"):
        c_empty.decode_to_pcm16k(b"\x01\x02")

    c_over = OpusCodec(frame_ms=20, backend=_OversizedEncodeBackend())
    with pytest.raises(OpusCodecError, match="exceeds max"):
        c_over.encode_from_pcm16k(b"\x00" * PCM_20MS_BYTES)
    with pytest.raises(ValueError, match="must be even"):
        c_over.decode_to_pcm16k(b"\x01\x02")


# ---------------------------------------------------------------------------
# 3. Graceful Fallback When Native libopus Is Unavailable
# ---------------------------------------------------------------------------


def test_graceful_fallback_when_libopus_unavailable(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(ctypes.util, "find_library", lambda _name: None)

    assert is_opus_available() is False
    assert libopus_version() is None

    # Even with opus_enabled=True, missing libopus keeps Opus unsupported
    assert is_codec_supported("opus", opus_enabled=True) is False
    assert supported_codecs(opus_enabled=True) == (AudioCodecEnum.PCM_16K,)

    with pytest.raises(UnsupportedCodecError, match="libopus"):
        get_audio_codec("opus", opus_enabled=True)

    with pytest.raises(UnsupportedCodecError, match="libopus"):
        OpusCodec()

    with pytest.raises(UnsupportedCodecError, match="libopus"):
        LibOpusBackend()

    # Global enablement still respects unavailable libopus
    with opus_codec_context(enabled=True, backend_factory=None):
        assert is_codec_supported("opus") is False
        assert supported_codecs() == (AudioCodecEnum.PCM_16K,)
        with pytest.raises(UnsupportedCodecError):
            get_audio_codec("opus")

    # resolve_device_codecs transparently falls back opus -> pcm_16k while preserving none
    with caplog.at_level(logging.WARNING, logger="app.pipeline.audio_codec"):
        resolved = resolve_device_codecs(
            AudioCodecEnum.OPUS,
            AudioCodecEnum.NONE,
            opus_enabled=True,
            device_id="esp32_no_libopus",
        )
    assert resolved.audio_in == AudioCodecEnum.PCM_16K
    assert isinstance(resolved.audio_in_codec, Pcm16kCodec)
    assert resolved.downgraded_in is True
    assert resolved.audio_out == AudioCodecEnum.NONE
    assert resolved.audio_out_codec is None
    assert resolved.downgraded_out is False

    # Handshake negotiate_audio driven by is_codec_supported falls back opus -> pcm_16k & keeps none
    caps = DeviceCapabilities(
        audio_in=AudioCodecEnum.OPUS,
        audio_out=AudioCodecEnum.NONE,
    )
    negotiated = negotiate_audio(
        caps,
        opus_supported=is_codec_supported("opus", opus_enabled=True),
        device_id="esp32_no_libopus",
    )
    assert negotiated.audio_in == AudioCodecEnum.PCM_16K
    assert negotiated.audio_out == AudioCodecEnum.NONE
    assert negotiated.sample_rate == PCM_SAMPLE_RATE
    assert negotiated.channels == PCM_CHANNELS

    caps_both = DeviceCapabilities(
        audio_in=AudioCodecEnum.OPUS,
        audio_out=AudioCodecEnum.OPUS,
    )
    negotiated_both = negotiate_audio(
        caps_both,
        opus_supported=is_codec_supported("opus", opus_enabled=True),
        device_id="vehicle_no_libopus",
    )
    assert negotiated_both.audio_in == AudioCodecEnum.PCM_16K
    assert negotiated_both.audio_out == AudioCodecEnum.PCM_16K


def test_is_opus_available_handles_cdll_oserror_and_missing_symbols(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(ctypes.util, "find_library", lambda _name: "libopus_broken.so")

    def _raise_oserror(_path: str) -> ctypes.CDLL:
        raise OSError("cannot open shared object")

    monkeypatch.setattr(ctypes, "CDLL", _raise_oserror)
    assert is_opus_available() is False

    # Missing required symbols also treated as unavailable
    monkeypatch.setattr(ctypes, "CDLL", lambda _path: object())
    assert is_opus_available() is False


# ---------------------------------------------------------------------------
# 4. Real Native ctypes LibOpusBackend Round-Trip (when libopus is installed)
# ---------------------------------------------------------------------------


@pytest.mark.skipif(not is_opus_available(), reason="Native libopus is not installed on host")
@pytest.mark.parametrize(
    ("frame_ms", "expected_bytes"),
    [
        (20, PCM_20MS_BYTES),
        (60, PCM_60MS_BYTES),
    ],
)
def test_real_libopus_backend_20ms_and_60ms_roundtrip(
    frame_ms: int,
    expected_bytes: int,
) -> None:
    ver = libopus_version()
    assert ver is not None and "opus" in ver.lower()

    # Dynamic registry & handshake negotiation activate Opus when opus_enabled=True
    assert is_codec_supported("opus", opus_enabled=True) is True
    assert supported_codecs(opus_enabled=True) == (AudioCodecEnum.PCM_16K, AudioCodecEnum.OPUS)

    caps = DeviceCapabilities(audio_in=AudioCodecEnum.OPUS, audio_out=AudioCodecEnum.OPUS)
    negotiated = negotiate_audio(
        caps,
        opus_supported=is_codec_supported("opus", opus_enabled=True),
        device_id="esp32_live_opus",
        frame_ms=frame_ms,  # type: ignore[arg-type]
    )
    assert negotiated.audio_in == AudioCodecEnum.OPUS
    assert negotiated.audio_out == AudioCodecEnum.OPUS
    assert negotiated.frame_ms == frame_ms

    # Encode 10 consecutive frames of 440Hz sine speech-band PCM via real libopus
    total_ms = frame_ms * 10
    pcm_stream = _make_sine_pcm(float(total_ms), amplitude=9000, freq_hz=440.0)

    with get_audio_codec("opus", frame_ms=frame_ms, opus_enabled=True) as codec:
        assert isinstance(codec, OpusCodec)
        assert isinstance(codec.backend, LibOpusBackend)
        assert codec.backend.application == OPUS_APPLICATION_VOIP
        assert codec.backend.bitrate == OPUS_DEFAULT_BITRATE

        packets = codec.encode_pcm_stream(pcm_stream, frame_ms=frame_ms, pad_last=False)
        assert len(packets) == 10
        # Genuine Opus compression shrinks 640B/1920B PCM dramatically
        assert all(0 < len(pkt) < expected_bytes for pkt in packets)

        decoded_pcm = codec.decode_packets(packets)
        assert len(decoded_pcm) == len(pcm_stream)
        dur_ms, rms = compute_pcm16k_stats(decoded_pcm)
        assert dur_ms == pytest.approx(float(total_ms))
        assert rms > 1000.0  # Preserves strong signal energy after lossy Opus round-trip

        # Single-frame encode/decode API matches exact expected_bytes
        one_frame = pcm_stream[:expected_bytes]
        pkt = codec.encode_from_pcm16k(one_frame)
        assert 0 < len(pkt) < expected_bytes
        dec_one = codec.decode_to_pcm16k(pkt)
        assert len(dec_one) == expected_bytes

        # Corrupted raw packet raises OpusCodecError (which is a ValueError)
        with pytest.raises(OpusCodecError, match="opus_decode failed"):
            codec.decode_to_pcm16k(b"\xff\xff\xff")


@pytest.mark.skipif(not is_opus_available(), reason="Native libopus is not installed on host")
def test_real_libopus_backend_lifecycle_and_device_resolution() -> None:
    backend = LibOpusBackend(bitrate=16000)
    assert backend.closed is False
    assert backend.bitrate == 16000
    assert "opus" in backend.version.lower()

    pkt = backend.encode(_make_sine_pcm(20.0), OPUS_20MS_SAMPLES)
    assert 0 < len(pkt) < PCM_20MS_BYTES
    assert len(backend.decode(pkt, OPUS_20MS_SAMPLES)) == PCM_20MS_BYTES

    # Close is idempotent; subsequent encode/decode raises OpusCodecError
    backend.close()
    backend.close()
    assert backend.closed is True
    with pytest.raises(OpusCodecError, match="closed"):
        backend.encode(b"\x00" * PCM_20MS_BYTES, OPUS_20MS_SAMPLES)
    with pytest.raises(OpusCodecError, match="closed"):
        backend.decode(pkt, OPUS_20MS_SAMPLES)

    # resolve_device_codecs instantiates real LibOpusBackend instances when opus_enabled=True
    with resolve_device_codecs(
        AudioCodecEnum.OPUS,
        AudioCodecEnum.OPUS,
        opus_enabled=True,
        frame_ms=20,
        device_id="vehicle_live_01",
    ) as resolved:
        assert resolved.audio_in == AudioCodecEnum.OPUS
        assert resolved.audio_out == AudioCodecEnum.OPUS
        assert isinstance(resolved.audio_in_codec, OpusCodec)
        assert isinstance(resolved.audio_out_codec, OpusCodec)
        assert isinstance(resolved.audio_in_codec.backend, LibOpusBackend)
        assert isinstance(resolved.audio_out_codec.backend, LibOpusBackend)
        assert resolved.audio_in_codec.backend is not resolved.audio_out_codec.backend


def test_polymorphic_stream_roundtrip_pcm16k_and_opus() -> None:
    pcm = _make_sine_pcm(120.0)
    codecs: list[AudioCodec] = [
        Pcm16kCodec(),
        OpusCodec(frame_ms=20, backend=FakeOpusBackend()),
        OpusCodec(frame_ms=60, backend=FakeOpusBackend()),
    ]
    for codec in codecs:
        with codec as active:
            frame_ms = active.frame_ms if isinstance(active, OpusCodec) else 20
            packets = active.encode_pcm_stream(pcm, frame_ms=frame_ms, pad_last=False)
            assert len(packets) == (120 // frame_ms)
            restored = active.decode_packets(packets)
            assert restored == pcm


def test_libopus_backend_parameter_guards() -> None:
    with pytest.raises(ValueError, match="sample_rate"):
        LibOpusBackend(sample_rate=44100)
    with pytest.raises(ValueError, match="channels"):
        LibOpusBackend(channels=3)
    with pytest.raises(ValueError, match="bitrate"):
        LibOpusBackend(bitrate=100)
    with pytest.raises(ValueError, match="max_packet_bytes"):
        LibOpusBackend(max_packet_bytes=0)

    if is_opus_available():
        with LibOpusBackend(max_packet_bytes=256) as backend:
            with pytest.raises(ValueError, match="frame_samples"):
                backend.encode(b"\x00" * PCM_20MS_BYTES, 0)
            with pytest.raises(ValueError, match="Expected 640 bytes"):
                backend.encode(b"\x00" * 100, OPUS_20MS_SAMPLES)
            with pytest.raises(ValueError, match="must not be empty"):
                backend.decode(b"", OPUS_20MS_SAMPLES)
            with pytest.raises(ValueError, match="exceeds max 256 bytes"):
                backend.decode(b"\x01" * 257, OPUS_20MS_SAMPLES)

