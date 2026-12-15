"""Configuration settings for pet-core loaded from environment and .env."""

from __future__ import annotations

from functools import lru_cache
from typing import Literal

from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime settings for pet-core."""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )

    # Server & Database
    pet_core_host: str = Field(default="0.0.0.0")
    pet_core_port: int = Field(default=8765, ge=1, le=65535)
    pet_db_path: str = Field(default="./data/pet_core.db")

    # LLM settings (falls back to MockLLMAdapter when llm_api_key is empty)
    llm_provider: Literal["auto", "openai", "mock"] = Field(default="auto")
    llm_base_url: str = Field(default="https://api.openai.com/v1")
    llm_api_key: str = Field(default="")
    llm_model: str = Field(default="gpt-4o-mini")
    llm_timeout_sec: float = Field(default=10.0, gt=0.0)
    mock_llm_token_delay_ms: int = Field(default=20, ge=0)

    # P1 Voice & Memory settings
    asr_provider: Literal["mock", "openai"] = Field(default="mock")
    asr_base_url: str = Field(default="")
    asr_api_key: str = Field(default="")
    asr_model: str = Field(default="whisper-1")
    asr_language: str | None = Field(default=None)
    asr_timeout_sec: float = Field(default=15.0, gt=0.0)
    tts_provider: Literal["mock", "openai", "edge"] = Field(default="mock")
    tts_base_url: str = Field(default="")
    tts_api_key: str = Field(default="")
    tts_model: str = Field(default="tts-1")
    tts_voice: str = Field(default="alloy")
    tts_upstream_sample_rate: int = Field(default=24000, gt=0)
    tts_timeout_sec: float = Field(default=15.0, gt=0.0)
    mock_asr_default_text: str = Field(default="你好，今天天气真不错")
    mock_tts_chunk_delay_ms: int = Field(default=5, ge=0)
    max_uplink_audio_bytes: int = Field(default=1_920_000, ge=16384)
    memory_window_messages: int = Field(default=20, ge=1)
    memory_window_max_chars: int = Field(default=4000, ge=1)
    memory_extractor_mode: Literal["auto", "llm", "heuristic"] = Field(default="auto")
    memory_top_k: int = Field(default=5, ge=1)

    # Protocol & Lifecycle Defaults (aligned with protocol.md)
    protocol_version: str = Field(default="1.0")
    ws_handshake_timeout_sec: float = Field(default=10.0, gt=0.0)
    ws_heartbeat_interval_sec: int = Field(default=15, ge=1)
    ws_heartbeat_timeout_sec: float = Field(default=45.0, gt=0.0)
    ws_heartbeat_check_interval_sec: float = Field(default=5.0, gt=0.0)
    passive_recovery_interval_sec: float = Field(default=60.0, gt=0.0)
    passive_recovery_idle_sec: float = Field(default=300.0, ge=0.0)
    passive_recovery_energy_step: float = Field(default=2.0, ge=0.0)
    opus_enabled: bool = Field(default=False)

    @field_validator(
        "llm_provider",
        "asr_provider",
        "tts_provider",
        "memory_extractor_mode",
        mode="before",
    )
    @classmethod
    def _normalize_enum_str(cls, value: object) -> object:
        if isinstance(value, str):
            # Strip inline comments if passed through raw env loaders and normalize case.
            cleaned = value.split("#", 1)[0].strip().lower()
            return cleaned
        return value

    @property
    def effective_llm_provider(self) -> Literal["openai", "mock"]:
        """Resolve effective LLM provider based on explicit setting and API key presence."""
        if self.llm_provider == "mock" or not self.llm_api_key.strip():
            return "mock"
        return "openai"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    """Return cached singleton Settings instance."""
    return Settings()
