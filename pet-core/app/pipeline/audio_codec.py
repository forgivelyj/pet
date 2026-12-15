"""Audio codec abstraction, 16kHz s16le Mono PCM baseline, and P2/P3 Opus codec.

Aligned with docs/design/protocol.md (§2.4, §3.2, §3.8, §4) and
docs/design/architecture.md (§1.2 C3, §2.1, §6.1).

- `pcm_16k` (16kHz / 16-bit signed little-endian / Mono) is always enabled as the
  baseline codec.
- `opus` (16kHz / Mono raw Opus packets, 20ms=320 samples / 60ms=960 samples,
  `OPUS_APPLICATION_VOIP`) is implemented via `OpusCodec` with an injectable
  `OpusBackend` protocol and a zero-dependency stdlib `ctypes` `LibOpusBackend`.
- To preserve P1 default behavior and graceful negotiation downgrade when Opus is
  disabled or native `libopus` is absent, `opus` is inactive in the default registry
  unless explicitly enabled (`opus_enabled=True`, `set_opus_enabled(True)`,
  `opus_codec_context(...)`, or an injected `opus_backend`).
"""

from __future__ import annotations

import ctypes
import ctypes.util
import logging
import math
import sys
import threading
from abc import ABC, abstractmethod
from array import array
from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Literal, Protocol, Self, runtime_checkable

from app.protocol.schemas import (
    AUDIO_CHANNELS,
    AUDIO_SAMPLE_RATE,
    AUDIO_SAMPLE_WIDTH_BYTES,
    MAX_BINARY_FRAME_BYTES,
)
from app.protocol.schemas import (
    PCM_20MS_BYTES as _SCHEMA_PCM_20MS_BYTES,
)
from app.protocol.schemas import (
    PCM_60MS_BYTES as _SCHEMA_PCM_60MS_BYTES,
)
from app.protocol.schemas import (
    AudioCodec as AudioCodecEnum,
)

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Baseline 16kHz s16le Mono PCM Constants (protocol.md §4.1)
# ---------------------------------------------------------------------------

PCM_SAMPLE_RATE: int = AUDIO_SAMPLE_RATE  # 16,000 Hz
PCM_CHANNELS: int = AUDIO_CHANNELS  # 1 (Mono)
PCM_SAMPLE_WIDTH: int = AUDIO_SAMPLE_WIDTH_BYTES  # 2 bytes (16-bit signed LE)
PCM_BYTES_PER_SECOND: int = PCM_SAMPLE_RATE * PCM_CHANNELS * PCM_SAMPLE_WIDTH  # 32,000 B/s
PCM_20MS_BYTES: int = _SCHEMA_PCM_20MS_BYTES  # 320 samples * 2 B = 640 bytes
PCM_60MS_BYTES: int = _SCHEMA_PCM_60MS_BYTES  # 960 samples * 2 B = 1,920 bytes
SUPPORTED_FRAME_MS: tuple[int, ...] = (20, 60)


class UnsupportedCodecError(Exception):
    """Raised when requesting an audio codec not enabled on this server."""

    def __init__(self, codec: AudioCodecEnum | str, message: str | None = None) -> None:
        self.codec = codec.value if isinstance(codec, AudioCodecEnum) else str(codec)
        super().__init__(
            message or f"Unsupported audio codec: '{self.codec}' (supported: pcm_16k)"
        )


def pcm16k_frame_bytes(frame_ms: int = 20) -> int:
    """Return exact byte count for one 16kHz s16le Mono PCM frame (20ms=640B, 60ms=1920B)."""
    if isinstance(frame_ms, bool) or frame_ms not in SUPPORTED_FRAME_MS:
        raise ValueError(
            f"Unsupported frame_ms={frame_ms!r}; expected one of {SUPPORTED_FRAME_MS}"
        )
    if frame_ms == 20:
        return PCM_20MS_BYTES
    return PCM_60MS_BYTES


def validate_pcm16k_alignment(data: bytes | bytearray | memoryview) -> bytes:
    """Validate that raw PCM16k audio data is bytes-like and 2-byte (s16le) aligned."""
    if not isinstance(data, (bytes, bytearray, memoryview)):
        raise TypeError(f"Expected bytes-like PCM audio, got {type(data).__name__}")
    raw = bytes(data)
    if len(raw) % PCM_SAMPLE_WIDTH != 0:
        raise ValueError(
            f"PCM16k audio length must be even ({PCM_SAMPLE_WIDTH}-byte s16le sample "
            f"alignment), got {len(raw)} bytes"
        )
    return raw


def chunk_pcm16k(
    pcm: bytes,
    frame_ms: int = 20,
    pad_last: bool = True,
) -> list[bytes]:
    """Split 16kHz s16le Mono PCM bytes into exact 20ms (640B) or 60ms (1920B) frames.

    Args:
        pcm: Raw 16kHz s16le Mono PCM bytes (must have even length).
        frame_ms: Target frame duration in milliseconds (`20` or `60`).
        pad_last: When True, zero-pad a short trailing chunk to exact `frame_bytes`.

    Returns:
        List of PCM frame byte chunks (empty list for empty input).
    """
    raw = validate_pcm16k_alignment(pcm)
    chunk_size = pcm16k_frame_bytes(frame_ms)
    if not raw:
        return []

    chunks: list[bytes] = []
    for offset in range(0, len(raw), chunk_size):
        piece = raw[offset : offset + chunk_size]
        if len(piece) < chunk_size and pad_last:
            piece = piece + b"\x00" * (chunk_size - len(piece))
        chunks.append(piece)
    return chunks


def compute_pcm16k_stats(pcm: bytes) -> tuple[float, float]:
    """Compute `(duration_ms, rms_energy)` on 16kHz s16le Mono PCM bytes.

    Args:
        pcm: Raw 16kHz s16le Mono PCM bytes (must have even length).

    Returns:
        Tuple `(duration_ms, rms_energy)` where `rms_energy` is in 16-bit PCM
        amplitude units (`0.0` .. `32768.0`). Returns `(0.0, 0.0)` for empty input.
    """
    raw = validate_pcm16k_alignment(pcm)
    if not raw:
        return 0.0, 0.0

    num_samples = len(raw) // PCM_SAMPLE_WIDTH
    duration_ms = (num_samples * 1000.0) / PCM_SAMPLE_RATE

    samples = array("h")
    samples.frombytes(raw)
    if sys.byteorder != "little":
        samples.byteswap()

    sum_sq = sum(sample * sample for sample in samples)
    rms_energy = math.sqrt(sum_sq / num_samples)
    return duration_ms, rms_energy


class AudioCodec(ABC):
    """Abstract transport codec converting wire audio frames <-> 16kHz s16le Mono PCM."""

    @property
    @abstractmethod
    def codec_name(self) -> AudioCodecEnum:
        """Canonical protocol AudioCodec enum identifier."""

    @abstractmethod
    def decode_to_pcm16k(self, frame: bytes) -> bytes:
        """Decode one transport audio frame into 16kHz s16le Mono PCM bytes."""

    @abstractmethod
    def encode_from_pcm16k(self, pcm: bytes) -> bytes:
        """Encode 16kHz s16le Mono PCM bytes into transport wire format."""

    @abstractmethod
    def frame_bytes(self, frame_ms: int = 20) -> int:
        """Return nominal byte count for one PCM frame of duration `frame_ms`."""

    def encode_pcm_stream(
        self,
        pcm: bytes,
        frame_ms: int = 20,
        *,
        pad_last: bool = True,
    ) -> list[bytes]:
        """Slice 16kHz s16le Mono PCM into framed transport packets."""
        chunks = chunk_pcm16k(pcm, frame_ms=frame_ms, pad_last=pad_last)
        return [self.encode_from_pcm16k(chunk) for chunk in chunks]

    def decode_packets(self, packets: Iterable[bytes]) -> bytes:
        """Decode an iterable of transport packets into contiguous 16kHz PCM."""
        return b"".join(self.decode_to_pcm16k(packet) for packet in packets)

    def close(self) -> None:
        """Release underlying native resources if any (no-op for stateless codecs)."""
        return

    def __enter__(self) -> Self:
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.close()


class Pcm16kCodec(AudioCodec):
    """Passthrough codec for baseline 16kHz / 16-bit signed LE / Mono PCM."""

    @property
    def codec_name(self) -> AudioCodecEnum:
        return AudioCodecEnum.PCM_16K

    def decode_to_pcm16k(self, frame: bytes) -> bytes:
        """Validate 2-byte s16le sample alignment and return raw PCM bytes."""
        return validate_pcm16k_alignment(frame)

    def encode_from_pcm16k(self, pcm: bytes) -> bytes:
        """Validate 2-byte s16le sample alignment and return raw PCM bytes."""
        return validate_pcm16k_alignment(pcm)

    def frame_bytes(self, frame_ms: int = 20) -> int:
        """Return exact PCM byte count for `frame_ms` (20ms -> 640B, 60ms -> 1920B)."""
        return pcm16k_frame_bytes(frame_ms)

    def encode_pcm_stream(
        self,
        pcm: bytes,
        frame_ms: int = 20,
        *,
        pad_last: bool = True,
    ) -> list[bytes]:
        """Split 16kHz PCM into 20ms (640B) or 60ms (1920B) wire PCM frames."""
        return chunk_pcm16k(pcm, frame_ms=frame_ms, pad_last=pad_last)

    @staticmethod
    def chunk_pcm16k(
        pcm: bytes,
        frame_ms: int = 20,
        pad_last: bool = True,
    ) -> list[bytes]:
        """Split 16kHz PCM into exact 20ms (640B) or 60ms (1920B) chunks."""
        return chunk_pcm16k(pcm, frame_ms=frame_ms, pad_last=pad_last)

    @staticmethod
    def compute_pcm16k_stats(pcm: bytes) -> tuple[float, float]:
        """Compute `(duration_ms, rms_energy)` for 16kHz s16le Mono PCM."""
        return compute_pcm16k_stats(pcm)


# ---------------------------------------------------------------------------
# P2/P3 Opus Constants, Backend Protocol & ctypes libopus Backend
# ---------------------------------------------------------------------------

OPUS_OK: int = 0
OPUS_APPLICATION_VOIP: int = 2048
OPUS_SET_BITRATE_REQUEST: int = 4002
OPUS_GET_BITRATE_REQUEST: int = 4003

OPUS_DEFAULT_BITRATE: int = 24000  # protocol.md §4.2 target: 16 ~ 24 kbps
OPUS_MIN_BITRATE: int = 6000
OPUS_MAX_BITRATE: int = 510000
OPUS_MAX_PACKET_BYTES: int = 4000  # Standard RFC 6716 single-packet ceiling (<= 16384B)
OPUS_20MS_SAMPLES: int = (PCM_SAMPLE_RATE * 20) // 1000  # 320 samples (640B PCM)
OPUS_60MS_SAMPLES: int = (PCM_SAMPLE_RATE * 60) // 1000  # 960 samples (1920B PCM)

_VALID_OPUS_SAMPLE_RATES: tuple[int, ...] = (8000, 12000, 16000, 24000, 48000)
_REQUIRED_LIBOPUS_SYMBOLS: tuple[str, ...] = (
    "opus_get_version_string",
    "opus_strerror",
    "opus_encoder_create",
    "opus_encoder_destroy",
    "opus_encoder_ctl",
    "opus_encode",
    "opus_decoder_create",
    "opus_decoder_destroy",
    "opus_decode",
)


class OpusCodecError(ValueError):
    """Raised when Opus encoding, decoding, or backend initialization fails.

    Subclasses `ValueError` so WebSocket uplink error handlers catching
    `(ValueError, TypeError, UnsupportedCodecError)` map corrupt Opus packets
    cleanly to recoverable `ErrorCode.INVALID_FRAME`.
    """


@runtime_checkable
class OpusBackend(Protocol):
    """Injectable low-level Opus encoder/decoder backend protocol."""

    def encode(self, pcm: bytes, frame_samples: int) -> bytes:
        """Encode one 16kHz s16le Mono PCM frame into a single raw Opus packet."""

    def decode(self, packet: bytes, frame_samples: int) -> bytes:
        """Decode one raw Opus packet into 16kHz s16le Mono PCM bytes."""


OpusBackendFactory = Callable[[], OpusBackend]

_ORIGINAL_FIND_LIBRARY = ctypes.util.find_library
_ORIGINAL_CDLL = ctypes.CDLL
_LIBOPUS_PROBE_LOCK = threading.Lock()
_LIBOPUS_PROBE_DONE: bool = False
_LIBOPUS_CACHED_LIB: ctypes.CDLL | None = None


def _is_ctypes_unpatched() -> bool:
    return (
        ctypes.util.find_library is _ORIGINAL_FIND_LIBRARY
        and ctypes.CDLL is _ORIGINAL_CDLL
    )


def clear_opus_probe_cache() -> None:
    """Clear the cached native `libopus` probe result."""
    global _LIBOPUS_PROBE_DONE, _LIBOPUS_CACHED_LIB
    with _LIBOPUS_PROBE_LOCK:
        _LIBOPUS_PROBE_DONE = False
        _LIBOPUS_CACHED_LIB = None


def _bind_libopus_api(lib: ctypes.CDLL) -> None:
    """Configure ctypes argument/result types for libopus C API symbols."""
    lib.opus_get_version_string.argtypes = []
    lib.opus_get_version_string.restype = ctypes.c_char_p

    lib.opus_strerror.argtypes = [ctypes.c_int]
    lib.opus_strerror.restype = ctypes.c_char_p

    lib.opus_encoder_create.argtypes = [
        ctypes.c_int32,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.POINTER(ctypes.c_int),
    ]
    lib.opus_encoder_create.restype = ctypes.c_void_p

    lib.opus_encoder_destroy.argtypes = [ctypes.c_void_p]
    lib.opus_encoder_destroy.restype = None

    # opus_encoder_ctl is variadic (...): keep argtypes unset and pass explicit ctypes args.
    lib.opus_encoder_ctl.restype = ctypes.c_int

    lib.opus_encode.argtypes = [
        ctypes.c_void_p,
        ctypes.c_char_p,
        ctypes.c_int,
        ctypes.c_void_p,
        ctypes.c_int32,
    ]
    lib.opus_encode.restype = ctypes.c_int32

    lib.opus_decoder_create.argtypes = [
        ctypes.c_int32,
        ctypes.c_int,
        ctypes.POINTER(ctypes.c_int),
    ]
    lib.opus_decoder_create.restype = ctypes.c_void_p

    lib.opus_decoder_destroy.argtypes = [ctypes.c_void_p]
    lib.opus_decoder_destroy.restype = None

    lib.opus_decode.argtypes = [
        ctypes.c_void_p,
        ctypes.c_char_p,
        ctypes.c_int32,
        ctypes.c_void_p,
        ctypes.c_int,
        ctypes.c_int,
    ]
    lib.opus_decode.restype = ctypes.c_int


def _opus_strerror(lib: ctypes.CDLL, code: int) -> str:
    try:
        raw = lib.opus_strerror(int(code))
        if isinstance(raw, bytes):
            return raw.decode("utf-8", errors="replace")
    except Exception:
        pass
    return f"opus error {code}"


def _load_libopus(library_path: str | None = None) -> ctypes.CDLL | None:
    """Locate, load, and bind native `libopus` via stdlib `ctypes`."""
    global _LIBOPUS_PROBE_DONE, _LIBOPUS_CACHED_LIB

    unpatched = library_path is None and _is_ctypes_unpatched()
    if unpatched:
        with _LIBOPUS_PROBE_LOCK:
            if _LIBOPUS_PROBE_DONE:
                return _LIBOPUS_CACHED_LIB

    target_path = library_path if library_path is not None else ctypes.util.find_library("opus")
    loaded: ctypes.CDLL | None = None
    if target_path:
        try:
            candidate = ctypes.CDLL(target_path)
            if all(hasattr(candidate, sym) for sym in _REQUIRED_LIBOPUS_SYMBOLS):
                _bind_libopus_api(candidate)
                loaded = candidate
        except OSError:
            loaded = None

    if unpatched:
        with _LIBOPUS_PROBE_LOCK:
            _LIBOPUS_CACHED_LIB = loaded
            _LIBOPUS_PROBE_DONE = True

    return loaded


def is_opus_available() -> bool:
    """Return True if native `libopus` is installed and loadable on this host."""
    return _load_libopus() is not None


def libopus_version() -> str | None:
    """Return the native `libopus` version string if available, otherwise None."""
    lib = _load_libopus()
    if lib is None:
        return None
    try:
        raw = lib.opus_get_version_string()
        return raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)
    except Exception:
        return None


def _s16le_to_host(pcm: bytes) -> bytes:
    """Convert little-endian 16-bit PCM bytes to host byte order for C libopus."""
    if sys.byteorder == "little" or not pcm:
        return pcm
    samples = array("h")
    samples.frombytes(pcm)
    samples.byteswap()
    return samples.tobytes()


def _host_to_s16le(pcm: bytes) -> bytes:
    """Convert host-endian 16-bit PCM bytes from C libopus back to s16le."""
    return _s16le_to_host(pcm)


class LibOpusBackend:
    """Zero-dependency `ctypes` wrapper around native `libopus` encoder/decoder.

    Produces and consumes raw RFC 6716 Opus packets (no Ogg/WebM framing) matching
    `docs/design/protocol.md §4.2` (`16kHz`, `Mono`, `OPUS_APPLICATION_VOIP`).
    """

    def __init__(
        self,
        *,
        sample_rate: int = PCM_SAMPLE_RATE,
        channels: int = PCM_CHANNELS,
        application: int = OPUS_APPLICATION_VOIP,
        bitrate: int = OPUS_DEFAULT_BITRATE,
        max_packet_bytes: int = OPUS_MAX_PACKET_BYTES,
        library_path: str | None = None,
    ) -> None:
        self._lib: ctypes.CDLL | None = None
        self._encoder: int | None = None
        self._decoder: int | None = None
        self._closed: bool = False
        self._lock = threading.Lock()

        if isinstance(sample_rate, bool) or sample_rate not in _VALID_OPUS_SAMPLE_RATES:
            raise ValueError(
                f"Unsupported Opus sample_rate={sample_rate!r}; "
                f"expected one of {_VALID_OPUS_SAMPLE_RATES}"
            )
        if isinstance(channels, bool) or channels not in (1, 2):
            raise ValueError(f"Unsupported Opus channels={channels!r}; expected 1 or 2")
        if isinstance(bitrate, bool) or not (OPUS_MIN_BITRATE <= bitrate <= OPUS_MAX_BITRATE):
            raise ValueError(
                f"Opus bitrate must be between {OPUS_MIN_BITRATE} and {OPUS_MAX_BITRATE}, "
                f"got {bitrate!r}"
            )
        if isinstance(max_packet_bytes, bool) or not (
            1 <= max_packet_bytes <= MAX_BINARY_FRAME_BYTES
        ):
            raise ValueError(
                f"Opus max_packet_bytes must be in 1..{MAX_BINARY_FRAME_BYTES}, "
                f"got {max_packet_bytes!r}"
            )

        lib = _load_libopus(library_path=library_path)
        if lib is None:
            raise UnsupportedCodecError(
                AudioCodecEnum.OPUS,
                "Native libopus library is not available on this host",
            )

        err = ctypes.c_int(0)
        encoder = lib.opus_encoder_create(
            sample_rate,
            channels,
            application,
            ctypes.byref(err),
        )
        if not encoder or err.value != OPUS_OK:
            raise OpusCodecError(
                f"opus_encoder_create failed (code={err.value}): "
                f"{_opus_strerror(lib, err.value)}"
            )

        ctl_rc = lib.opus_encoder_ctl(
            ctypes.c_void_p(encoder),
            ctypes.c_int(OPUS_SET_BITRATE_REQUEST),
            ctypes.c_int32(bitrate),
        )
        if ctl_rc != OPUS_OK:
            lib.opus_encoder_destroy(encoder)
            raise OpusCodecError(
                f"opus_encoder_ctl(SET_BITRATE={bitrate}) failed (code={ctl_rc}): "
                f"{_opus_strerror(lib, ctl_rc)}"
            )

        dec_err = ctypes.c_int(0)
        decoder = lib.opus_decoder_create(sample_rate, channels, ctypes.byref(dec_err))
        if not decoder or dec_err.value != OPUS_OK:
            lib.opus_encoder_destroy(encoder)
            raise OpusCodecError(
                f"opus_decoder_create failed (code={dec_err.value}): "
                f"{_opus_strerror(lib, dec_err.value)}"
            )

        self._sample_rate = sample_rate
        self._channels = channels
        self._application = application
        self._bitrate = bitrate
        self._max_packet_bytes = max_packet_bytes
        self._lib = lib
        self._encoder = int(encoder)
        self._decoder = int(decoder)

    @property
    def sample_rate(self) -> int:
        return self._sample_rate

    @property
    def channels(self) -> int:
        return self._channels

    @property
    def application(self) -> int:
        return self._application

    @property
    def bitrate(self) -> int:
        return self._bitrate

    @property
    def max_packet_bytes(self) -> int:
        return self._max_packet_bytes

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def version(self) -> str:
        if self._lib is None:
            return "unknown"
        raw = self._lib.opus_get_version_string()
        return raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw)

    def encode(self, pcm: bytes, frame_samples: int) -> bytes:
        """Encode one PCM frame of `frame_samples` per channel into a raw Opus packet."""
        if isinstance(frame_samples, bool) or frame_samples <= 0:
            raise ValueError(f"frame_samples must be positive, got {frame_samples!r}")
        raw = validate_pcm16k_alignment(pcm)
        expected_bytes = frame_samples * self._channels * PCM_SAMPLE_WIDTH
        if len(raw) != expected_bytes:
            raise ValueError(
                f"Expected {expected_bytes} bytes of PCM for {frame_samples} samples, "
                f"got {len(raw)} bytes"
            )

        host_pcm = _s16le_to_host(raw)
        with self._lock:
            if self._closed or self._lib is None or self._encoder is None:
                raise OpusCodecError("LibOpusBackend is closed")
            out_buf = ctypes.create_string_buffer(self._max_packet_bytes)
            nbytes = int(
                self._lib.opus_encode(
                    self._encoder,
                    host_pcm,
                    frame_samples,
                    out_buf,
                    self._max_packet_bytes,
                )
            )
            if nbytes <= 0:
                raise OpusCodecError(
                    f"opus_encode failed (code={nbytes}): {_opus_strerror(self._lib, nbytes)}"
                )
            return out_buf.raw[:nbytes]

    def decode(self, packet: bytes, frame_samples: int) -> bytes:
        """Decode one raw Opus packet into s16le PCM bytes."""
        if isinstance(frame_samples, bool) or frame_samples <= 0:
            raise ValueError(f"frame_samples must be positive, got {frame_samples!r}")
        if not isinstance(packet, (bytes, bytearray, memoryview)):
            raise TypeError(f"Expected bytes-like Opus packet, got {type(packet).__name__}")
        raw_pkt = bytes(packet)
        if not raw_pkt:
            raise ValueError("Opus packet must not be empty")
        if len(raw_pkt) > self._max_packet_bytes:
            raise ValueError(
                f"Opus packet length {len(raw_pkt)} exceeds max {self._max_packet_bytes} bytes"
            )

        out_bytes = frame_samples * self._channels * PCM_SAMPLE_WIDTH
        with self._lock:
            if self._closed or self._lib is None or self._decoder is None:
                raise OpusCodecError("LibOpusBackend is closed")
            out_buf = ctypes.create_string_buffer(out_bytes)
            decoded_samples = int(
                self._lib.opus_decode(
                    self._decoder,
                    raw_pkt,
                    len(raw_pkt),
                    out_buf,
                    frame_samples,
                    0,
                )
            )
            if decoded_samples < 0:
                raise OpusCodecError(
                    f"opus_decode failed (code={decoded_samples}): "
                    f"{_opus_strerror(self._lib, decoded_samples)}"
                )
            host_pcm = out_buf.raw[: decoded_samples * self._channels * PCM_SAMPLE_WIDTH]
        return _host_to_s16le(host_pcm)

    def close(self) -> None:
        """Destroy native `OpusEncoder` and `OpusDecoder` handles idempotently."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            lib = self._lib
            encoder = self._encoder
            decoder = self._decoder
            self._encoder = None
            self._decoder = None
            if lib is not None:
                if encoder is not None:
                    lib.opus_encoder_destroy(encoder)
                if decoder is not None:
                    lib.opus_decoder_destroy(decoder)

    def __enter__(self) -> Self:
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.close()

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass


class OpusCodec(AudioCodec):
    """16kHz Mono raw Opus packet codec (20ms=320 samples / 60ms=960 samples).

    Conforms to `docs/design/protocol.md §4.2`: each wire frame holds exactly one
    raw Opus packet without Ogg/WebM container framing.
    """

    def __init__(
        self,
        sample_rate: int = PCM_SAMPLE_RATE,
        channels: int = PCM_CHANNELS,
        frame_ms: int = 20,
        *,
        bitrate: int = OPUS_DEFAULT_BITRATE,
        application: int = OPUS_APPLICATION_VOIP,
        max_packet_bytes: int = OPUS_MAX_PACKET_BYTES,
        backend: OpusBackend | None = None,
    ) -> None:
        if isinstance(sample_rate, bool) or sample_rate != PCM_SAMPLE_RATE:
            raise ValueError(
                f"OpusCodec requires sample_rate={PCM_SAMPLE_RATE} Hz, got {sample_rate!r}"
            )
        if isinstance(channels, bool) or channels != PCM_CHANNELS:
            raise ValueError(
                f"OpusCodec requires channels={PCM_CHANNELS} (Mono), got {channels!r}"
            )
        # Validates frame_ms in (20, 60) and rejects bools.
        expected_bytes = pcm16k_frame_bytes(frame_ms)
        if isinstance(bitrate, bool) or not (OPUS_MIN_BITRATE <= bitrate <= OPUS_MAX_BITRATE):
            raise ValueError(
                f"Opus bitrate must be between {OPUS_MIN_BITRATE} and {OPUS_MAX_BITRATE}, "
                f"got {bitrate!r}"
            )
        if isinstance(max_packet_bytes, bool) or not (
            1 <= max_packet_bytes <= MAX_BINARY_FRAME_BYTES
        ):
            raise ValueError(
                f"Opus max_packet_bytes must be in 1..{MAX_BINARY_FRAME_BYTES}, "
                f"got {max_packet_bytes!r}"
            )

        if backend is not None:
            if not isinstance(backend, OpusBackend):
                raise TypeError(
                    "backend must implement OpusBackend protocol (encode/decode methods)"
                )
            resolved_backend = backend
        elif _DEFAULT_OPUS_BACKEND_FACTORY is not None:
            resolved_backend = _DEFAULT_OPUS_BACKEND_FACTORY()
            if not isinstance(resolved_backend, OpusBackend):
                raise TypeError(
                    "Opus backend factory must return an OpusBackend (encode/decode methods)"
                )
        else:
            resolved_backend = LibOpusBackend(
                sample_rate=sample_rate,
                channels=channels,
                application=application,
                bitrate=bitrate,
                max_packet_bytes=max_packet_bytes,
            )

        self._sample_rate: int = sample_rate
        self._channels: int = channels
        self._frame_ms: Literal[20, 60] = 20 if frame_ms == 20 else 60
        self._expected_frame_bytes: int = expected_bytes
        self._frame_samples: int = (sample_rate * self._frame_ms) // 1000
        self._bitrate: int = bitrate
        self._max_packet_bytes: int = max_packet_bytes
        self._backend: OpusBackend = resolved_backend

    @property
    def codec_name(self) -> AudioCodecEnum:
        return AudioCodecEnum.OPUS

    @property
    def sample_rate(self) -> int:
        return self._sample_rate

    @property
    def channels(self) -> int:
        return self._channels

    @property
    def frame_ms(self) -> Literal[20, 60]:
        return self._frame_ms

    @property
    def frame_samples(self) -> int:
        return self._frame_samples

    @property
    def expected_frame_bytes(self) -> int:
        return self._expected_frame_bytes

    @property
    def bitrate(self) -> int:
        return self._bitrate

    @property
    def max_packet_bytes(self) -> int:
        return self._max_packet_bytes

    @property
    def backend(self) -> OpusBackend:
        return self._backend

    def frame_bytes(self, frame_ms: int | None = None) -> int:
        """Return exact PCM byte count for `frame_ms` (defaults to codec's `frame_ms`)."""
        target_ms = self._frame_ms if frame_ms is None else frame_ms
        return pcm16k_frame_bytes(target_ms)

    def _encode_frame(self, raw_pcm: bytes, frame_samples: int) -> bytes:
        packet = self._backend.encode(raw_pcm, frame_samples)
        if not isinstance(packet, (bytes, bytearray, memoryview)):
            raise TypeError(
                f"OpusBackend.encode() must return bytes-like data, got {type(packet).__name__}"
            )
        pkt_bytes = bytes(packet)
        if not pkt_bytes:
            raise OpusCodecError("OpusBackend.encode() returned an empty packet")
        if len(pkt_bytes) > self._max_packet_bytes:
            raise OpusCodecError(
                f"Encoded Opus packet length {len(pkt_bytes)} exceeds max "
                f"{self._max_packet_bytes} bytes"
            )
        return pkt_bytes

    def _decode_frame(self, packet: bytes, frame_samples: int) -> bytes:
        if not isinstance(packet, (bytes, bytearray, memoryview)):
            raise TypeError(f"Expected bytes-like Opus packet, got {type(packet).__name__}")
        raw_pkt = bytes(packet)
        if not raw_pkt:
            raise ValueError("Opus packet must not be empty")
        if len(raw_pkt) > self._max_packet_bytes:
            raise ValueError(
                f"Opus packet length {len(raw_pkt)} exceeds max {self._max_packet_bytes} bytes"
            )
        decoded = self._backend.decode(raw_pkt, frame_samples)
        pcm = validate_pcm16k_alignment(decoded)
        if not pcm:
            raise OpusCodecError("OpusBackend.decode() returned empty PCM output")
        return pcm

    def encode_from_pcm16k(self, pcm: bytes) -> bytes:
        """Encode one exact 20ms (640B) or 60ms (1920B) PCM frame into a raw Opus packet."""
        raw = validate_pcm16k_alignment(pcm)
        if len(raw) != self._expected_frame_bytes:
            raise ValueError(
                f"OpusCodec ({self._frame_ms}ms) requires exactly "
                f"{self._expected_frame_bytes} bytes of PCM16k input, got {len(raw)} bytes"
            )
        return self._encode_frame(raw, self._frame_samples)

    def decode_to_pcm16k(self, frame: bytes) -> bytes:
        """Decode one raw Opus packet into 16kHz s16le Mono PCM bytes."""
        return self._decode_frame(frame, self._frame_samples)

    def encode_pcm_stream(
        self,
        pcm: bytes,
        frame_ms: int | None = None,
        *,
        pad_last: bool = True,
    ) -> list[bytes]:
        """Slice 16kHz s16le Mono PCM into `frame_ms` frames and encode each to a raw Opus packet.

        Args:
            pcm: Contiguous 16kHz s16le Mono PCM bytes (must have even byte length).
            frame_ms: Frame duration (`20` or `60`). Defaults to this codec's `self.frame_ms`.
            pad_last: Zero-pad a short trailing frame to exact frame length when True;
                when False, unaligned trailing PCM raises `ValueError`.
        """
        target_ms = self._frame_ms if frame_ms is None else frame_ms
        expected_bytes = pcm16k_frame_bytes(target_ms)
        chunks = chunk_pcm16k(pcm, frame_ms=target_ms, pad_last=pad_last)
        if not chunks:
            return []
        target_samples = (self._sample_rate * target_ms) // 1000
        packets: list[bytes] = []
        for chunk in chunks:
            if len(chunk) != expected_bytes:
                raise ValueError(
                    f"OpusCodec ({target_ms}ms) requires exact {expected_bytes}-byte PCM frames "
                    f"(got trailing {len(chunk)} bytes with pad_last=False)"
                )
            packets.append(self._encode_frame(chunk, target_samples))
        return packets

    def decode_packets(
        self,
        packets: Iterable[bytes],
        *,
        frame_ms: int | None = None,
    ) -> bytes:
        """Decode an iterable of raw Opus packets into contiguous 16kHz s16le Mono PCM."""
        target_ms = self._frame_ms if frame_ms is None else frame_ms
        pcm16k_frame_bytes(target_ms)  # Validate target_ms in (20, 60)
        target_samples = (self._sample_rate * target_ms) // 1000
        return b"".join(self._decode_frame(packet, target_samples) for packet in packets)

    def close(self) -> None:
        """Close the underlying backend if it exposes a `close()` method."""
        close_fn = getattr(self._backend, "close", None)
        if callable(close_fn):
            close_fn()


# ---------------------------------------------------------------------------
# Codec Registry, Capability Resolution & Factory (P1 PCM + P2/P3 Opus)
# ---------------------------------------------------------------------------

_CODEC_REGISTRY: dict[AudioCodecEnum, type[AudioCodec]] = {
    AudioCodecEnum.PCM_16K: Pcm16kCodec,
}

# Defaults to False to match Settings.opus_enabled=False and preserve P1 default behavior.
_OPUS_ENABLED: bool = False
_DEFAULT_OPUS_BACKEND_FACTORY: OpusBackendFactory | None = None
_UNSET = object()


def _normalize_codec(codec: AudioCodecEnum | str) -> AudioCodecEnum | None:
    if isinstance(codec, AudioCodecEnum):
        return codec
    if isinstance(codec, str):
        normalized = codec.strip().lower()
        try:
            return AudioCodecEnum(normalized)
        except ValueError:
            return None
    return None


def is_opus_enabled() -> bool:
    """Return whether global Opus codec support is enabled in the registry."""
    return _OPUS_ENABLED


def set_opus_enabled(enabled: bool) -> None:
    """Enable or disable global Opus codec support in the default registry."""
    global _OPUS_ENABLED
    _OPUS_ENABLED = bool(enabled)


def register_opus_backend(factory: OpusBackendFactory | None) -> None:
    """Register (or clear when None) a default factory for `OpusCodec` backends."""
    global _DEFAULT_OPUS_BACKEND_FACTORY
    _DEFAULT_OPUS_BACKEND_FACTORY = factory


@contextmanager
def opus_codec_context(
    *,
    enabled: bool = True,
    backend_factory: OpusBackendFactory | None | object = _UNSET,
) -> Iterator[None]:
    """Temporarily configure global Opus enablement and/or backend factory."""
    global _OPUS_ENABLED, _DEFAULT_OPUS_BACKEND_FACTORY
    prev_enabled = _OPUS_ENABLED
    prev_factory = _DEFAULT_OPUS_BACKEND_FACTORY
    _OPUS_ENABLED = bool(enabled)
    if backend_factory is not _UNSET:
        _DEFAULT_OPUS_BACKEND_FACTORY = backend_factory  # type: ignore[assignment]
    try:
        yield
    finally:
        _OPUS_ENABLED = prev_enabled
        _DEFAULT_OPUS_BACKEND_FACTORY = prev_factory


def _is_opus_active(
    *,
    opus_enabled: bool | None = None,
    opus_backend: OpusBackend | OpusBackendFactory | None = None,
) -> bool:
    if opus_backend is not None:
        return True if opus_enabled is None else bool(opus_enabled)
    enabled = _OPUS_ENABLED if opus_enabled is None else bool(opus_enabled)
    if not enabled:
        return False
    return _DEFAULT_OPUS_BACKEND_FACTORY is not None or is_opus_available()


def supported_codecs(
    *,
    opus_enabled: bool | None = None,
    opus_backend: OpusBackend | OpusBackendFactory | None = None,
) -> tuple[AudioCodecEnum, ...]:
    """Return tuple of currently active transport audio codecs."""
    codecs = list(_CODEC_REGISTRY.keys())
    if (
        AudioCodecEnum.OPUS not in codecs
        and _is_opus_active(opus_enabled=opus_enabled, opus_backend=opus_backend)
    ):
        codecs.append(AudioCodecEnum.OPUS)
    return tuple(codecs)


def is_codec_supported(
    codec: AudioCodecEnum | str,
    *,
    opus_enabled: bool | None = None,
    opus_backend: OpusBackend | OpusBackendFactory | None = None,
) -> bool:
    """Return True if `codec` is supported under the active registry & Opus configuration."""
    resolved = _normalize_codec(codec)
    if resolved is None:
        return False
    if resolved in _CODEC_REGISTRY:
        return True
    if resolved == AudioCodecEnum.OPUS:
        return _is_opus_active(opus_enabled=opus_enabled, opus_backend=opus_backend)
    return False


def get_audio_codec(
    codec: AudioCodecEnum | str,
    *,
    frame_ms: int = 20,
    opus_enabled: bool | None = None,
    opus_backend: OpusBackend | None = None,
    bitrate: int = OPUS_DEFAULT_BITRATE,
) -> AudioCodec:
    """Instantiate the AudioCodec for `codec`, or raise UnsupportedCodecError."""
    resolved = _normalize_codec(codec)
    if resolved is None:
        raise UnsupportedCodecError(codec)

    if resolved == AudioCodecEnum.PCM_16K:
        pcm16k_frame_bytes(frame_ms)
        return _CODEC_REGISTRY[AudioCodecEnum.PCM_16K]()

    if resolved == AudioCodecEnum.OPUS:
        if not _is_opus_active(opus_enabled=opus_enabled, opus_backend=opus_backend):
            effective_enabled = _OPUS_ENABLED if opus_enabled is None else bool(opus_enabled)
            reason = (
                "native libopus is not available on this host"
                if effective_enabled and opus_backend is None
                else "supported: pcm_16k"
            )
            raise UnsupportedCodecError(
                resolved,
                f"Unsupported audio codec: 'opus' ({reason})",
            )
        return OpusCodec(
            sample_rate=PCM_SAMPLE_RATE,
            channels=PCM_CHANNELS,
            frame_ms=frame_ms,
            bitrate=bitrate,
            backend=opus_backend,
        )

    raise UnsupportedCodecError(codec)


@dataclass(frozen=True, slots=True)
class DeviceAudioCodecs:
    """Resolved uplink and downlink audio codecs for a connected device session."""

    audio_in_codec: AudioCodec | None
    audio_out_codec: AudioCodec | None
    audio_in: AudioCodecEnum
    audio_out: AudioCodecEnum
    frame_ms: Literal[20, 60] = 20
    downgraded_in: bool = False
    downgraded_out: bool = False

    def close(self) -> None:
        """Close uplink and downlink codec instances safely."""
        if self.audio_in_codec is not None:
            self.audio_in_codec.close()
        if self.audio_out_codec is not None and self.audio_out_codec is not self.audio_in_codec:
            self.audio_out_codec.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(self, exc_type: object, exc: object, tb: object) -> None:
        self.close()


def resolve_device_codecs(
    audio_in: AudioCodecEnum | str,
    audio_out: AudioCodecEnum | str,
    opus_enabled: bool | None = None,
    *,
    frame_ms: int = 20,
    opus_backend_factory: OpusBackendFactory | None = None,
    bitrate: int = OPUS_DEFAULT_BITRATE,
    device_id: str | None = None,
) -> DeviceAudioCodecs:
    """Resolve uplink/downlink codecs per `hello.capabilities.audio_in/out`.

    - Preserves `none` as `None` (no codec instance).
    - Uses `OpusCodec` (separate stateful instances for uplink & downlink) when
      requested and Opus is active (`opus_enabled` + available backend).
    - Transparently downgrades `opus` -> `pcm_16k` (`Pcm16kCodec`) with a warning
      log when Opus is disabled or `libopus` is unavailable (`protocol.md §3.2`).
    """
    pcm16k_frame_bytes(frame_ms)
    resolved_frame_ms: Literal[20, 60] = 20 if frame_ms == 20 else 60

    norm_in = _normalize_codec(audio_in)
    if norm_in is None:
        raise UnsupportedCodecError(audio_in)
    norm_out = _normalize_codec(audio_out)
    if norm_out is None:
        raise UnsupportedCodecError(audio_out)

    opus_active = _is_opus_active(
        opus_enabled=opus_enabled,
        opus_backend=opus_backend_factory,
    )

    def _build_one(
        requested: AudioCodecEnum,
        direction: str,
    ) -> tuple[AudioCodecEnum, AudioCodec | None, bool]:
        if requested == AudioCodecEnum.NONE:
            return AudioCodecEnum.NONE, None, False
        if requested == AudioCodecEnum.PCM_16K:
            return AudioCodecEnum.PCM_16K, Pcm16kCodec(), False
        if requested == AudioCodecEnum.OPUS:
            if opus_active:
                backend = opus_backend_factory() if opus_backend_factory is not None else None
                codec = OpusCodec(
                    sample_rate=PCM_SAMPLE_RATE,
                    channels=PCM_CHANNELS,
                    frame_ms=resolved_frame_ms,
                    bitrate=bitrate,
                    backend=backend,
                )
                return AudioCodecEnum.OPUS, codec, False
            logger.warning(
                "Audio codec downgrade for device=%s direction=%s: "
                "requested=opus -> resolved=pcm_16k",
                device_id or "unknown",
                direction,
            )
            return AudioCodecEnum.PCM_16K, Pcm16kCodec(), True
        raise UnsupportedCodecError(requested)  # pragma: no cover

    eff_in, in_codec, downgraded_in = _build_one(norm_in, "audio_in")
    try:
        eff_out, out_codec, downgraded_out = _build_one(norm_out, "audio_out")
    except Exception:
        if in_codec is not None:
            in_codec.close()
        raise

    return DeviceAudioCodecs(
        audio_in_codec=in_codec,
        audio_out_codec=out_codec,
        audio_in=eff_in,
        audio_out=eff_out,
        frame_ms=resolved_frame_ms,
        downgraded_in=downgraded_in,
        downgraded_out=downgraded_out,
    )


__all__ = [
    "AudioCodec",
    "AudioCodecEnum",
    "DeviceAudioCodecs",
    "LibOpusBackend",
    "MAX_BINARY_FRAME_BYTES",
    "OPUS_20MS_SAMPLES",
    "OPUS_60MS_SAMPLES",
    "OPUS_APPLICATION_VOIP",
    "OPUS_DEFAULT_BITRATE",
    "OPUS_GET_BITRATE_REQUEST",
    "OPUS_MAX_BITRATE",
    "OPUS_MAX_PACKET_BYTES",
    "OPUS_MIN_BITRATE",
    "OPUS_OK",
    "OPUS_SET_BITRATE_REQUEST",
    "OpusBackend",
    "OpusBackendFactory",
    "OpusCodec",
    "OpusCodecError",
    "PCM_20MS_BYTES",
    "PCM_60MS_BYTES",
    "PCM_BYTES_PER_SECOND",
    "PCM_CHANNELS",
    "PCM_SAMPLE_RATE",
    "PCM_SAMPLE_WIDTH",
    "Pcm16kCodec",
    "SUPPORTED_FRAME_MS",
    "UnsupportedCodecError",
    "chunk_pcm16k",
    "clear_opus_probe_cache",
    "compute_pcm16k_stats",
    "get_audio_codec",
    "is_codec_supported",
    "is_opus_available",
    "is_opus_enabled",
    "libopus_version",
    "opus_codec_context",
    "pcm16k_frame_bytes",
    "register_opus_backend",
    "resolve_device_codecs",
    "set_opus_enabled",
    "supported_codecs",
    "validate_pcm16k_alignment",
]
