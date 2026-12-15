/**
 * AI Desktop Pet — Unified Communication Protocol Types (v1.0)
 *
 * Single Source of Truth: docs/design/protocol.md
 * Mirrors pet-core/app/protocol/schemas.py 1:1.
 */

export const PROTOCOL_VERSION = "1.0" as const;

export const WS_CLOSE_CODES = {
  HEARTBEAT_TIMEOUT: 4000,
  HANDSHAKE_FAILED: 4001,
  REPLACED_BY_NEW_SESSION: 4002,
  SERVER_SHUTDOWN: 4003,
} as const;

export type WsCloseCode = (typeof WS_CLOSE_CODES)[keyof typeof WS_CLOSE_CODES];

/* --------------------------------------------------------------------------
   Authoritative Enums (protocol.md §2)
   -------------------------------------------------------------------------- */

export const EMOTIONS = [
  "idle",
  "happy",
  "listening",
  "thinking",
  "sleepy",
  "dizzy",
  "surprised",
  "shy",
] as const;

export type Emotion = (typeof EMOTIONS)[number];

export const ACTIONS = [
  "none",
  "nod",
  "shake_head",
  "bounce",
  "wiggle",
  "sleep_curl",
] as const;

export type Action = (typeof ACTIONS)[number];

export const DEVICE_PROFILES = [
  "pc_desktop",
  "esp32_desk",
  "vehicle_esp32",
] as const;

export type DeviceProfile = (typeof DEVICE_PROFILES)[number];

export const AUDIO_CODECS = ["pcm_16k", "opus"] as const;

export type AudioCodec = (typeof AUDIO_CODECS)[number];

/**
 * Capability codec values allowed in hello.capabilities and hello_ack.negotiated_audio.
 * ("none" denotes no capture or playback capability; audio_start.codec only allows AudioCodec.)
 */
export const CAPABILITY_AUDIO_CODECS = ["pcm_16k", "opus", "none"] as const;

export type AudioCapabilityCodec = (typeof CAPABILITY_AUDIO_CODECS)[number];

export const EVENT_NAMES = [
  "text_input",
  "pet_head",
  "shake",
  "vehicle_ignition_off",
  "system_idle",
  "dnd_changed",
] as const;

export type EventName = (typeof EVENT_NAMES)[number];

export const SOURCE_LAYERS = ["L1", "L2", "system"] as const;

export type SourceLayer = (typeof SOURCE_LAYERS)[number];

export type AudioFrameMs = 20 | 60;

export const AUDIO_END_REASONS = [
  "completed",
  "aborted",
  "speech_end",
  "timeout",
  "error",
] as const;

export type AudioEndReason = (typeof AUDIO_END_REASONS)[number];

export type AbortReason =
  | "user_barge_in"
  | "user_cancel"
  | "device_dnd"
  | "client_reset"
  | (string & {});

export const ERROR_CODES = [
  "HANDSHAKE_REQUIRED",
  "HANDSHAKE_TIMEOUT",
  "INVALID_JSON",
  "INVALID_FRAME",
  "UNSUPPORTED_CODEC",
  "RATE_LIMITED",
  "LLM_ERROR",
  "ASR_ERROR",
  "TTS_ERROR",
  "INTERNAL_ERROR",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number] | (string & {});

/* --------------------------------------------------------------------------
   Shared Domain Models (protocol.md §3.1 – §3.4)
   -------------------------------------------------------------------------- */

export interface DeviceCapabilities {
  audio_in?: AudioCapabilityCodec;
  audio_out?: AudioCapabilityCodec;
  screen?: boolean;
  servo_dof?: number;
  tools?: string[];
  driving_mode_capable?: boolean;
}

export interface NegotiatedAudio {
  audio_in: AudioCapabilityCodec;
  audio_out: AudioCapabilityCodec;
  sample_rate: number;
  channels: number;
  sample_width_bytes: number;
  frame_ms: AudioFrameMs;
}

export interface PetStateSnapshot {
  current_emotion: Emotion;
  energy: number;
  affinity: number;
  dnd_mode: boolean;
  driving_mode: boolean;
  active_device_id: string | null;
  online_devices: string[];
  updated_at: number;
}

export interface EventPayload {
  intensity?: number | null;
  text?: string | null;
  enabled?: boolean | null;
  idle_seconds?: number | null;
  reason?: string | null;
  meta?: Record<string, unknown> | null;
}

/* --------------------------------------------------------------------------
   Text Frames (protocol.md §3.1 – §3.9)
   -------------------------------------------------------------------------- */

/** §3.1 Client -> Core: device handshake registration */
export interface HelloFrame {
  type: "hello";
  device_id: string;
  profile: DeviceProfile;
  capabilities: DeviceCapabilities;
  protocol_version?: string;
}

/** §3.2 Core -> Client: handshake confirmation + initial state snapshot */
export interface HelloAckFrame {
  type: "hello_ack";
  protocol_version: string;
  device_id: string;
  session_id: string;
  heartbeat_interval_sec: number;
  negotiated_audio: NegotiatedAudio;
  state: PetStateSnapshot;
}

/** §3.3 Core -> Client: cross-device global state synchronization broadcast */
export interface StateSyncFrame extends PetStateSnapshot {
  type: "state_sync";
}

/** §3.4 Client -> Core: standardized perception event */
export interface EventFrame {
  type: "event";
  name: EventName;
  source: string;
  payload?: EventPayload;
  timestamp?: number;
}

/** §3.5 Core -> Client: streaming delta intent command */
export interface IntentFrame {
  type: "intent";
  turn_id: string;
  emotion: Emotion;
  action: Action;
  /** Incremental delta chunk (never cumulative full text; may be empty string ""). */
  speech_text: string;
  /** Turn-level completion flag (after both text stream and optional TTS audio_end). */
  is_final: boolean;
  seq?: number;
  source_layer?: SourceLayer;
  aborted?: boolean;
}

/** §3.6 Client -> Core: interrupt active turn (Barge-in) */
export interface AbortFrame {
  type: "abort";
  turn_id?: string | null;
  reason?: AbortReason;
}

/** §3.6 Core -> Client: deterministic cancellation acknowledgement */
export interface AbortAckFrame {
  type: "abort_ack";
  turn_id: string | null;
  cancelled: boolean;
  reason: string;
}

/** §3.7 Bidirectional: heartbeat ping */
export interface PingFrame {
  type: "ping";
  ts?: number | null;
}

/** §3.7 Bidirectional: heartbeat pong */
export interface PongFrame {
  type: "pong";
  ts?: number | null;
}

/** §3.8 Bidirectional: raw audio stream start boundary marker */
export interface AudioStartFrame {
  type: "audio_start";
  turn_id?: string | null;
  codec?: AudioCodec;
  sample_rate?: number;
  channels?: number;
  frame_ms?: AudioFrameMs;
}

/** §3.8 Bidirectional: raw audio stream end boundary marker */
export interface AudioEndFrame {
  type: "audio_end";
  turn_id?: string | null;
  reason?: AudioEndReason;
}

/** §3.9 Core -> Client: structured protocol/runtime error frame */
export interface ErrorFrame {
  type: "error";
  code: ErrorCode;
  message: string;
  turn_id?: string | null;
  recoverable?: boolean;
}

/* --------------------------------------------------------------------------
   Discriminated Unions & Client Diagnostic Types
   -------------------------------------------------------------------------- */

export type ClientFrame =
  | HelloFrame
  | EventFrame
  | AbortFrame
  | PingFrame
  | PongFrame
  | AudioStartFrame
  | AudioEndFrame;

export type ServerFrame =
  | HelloAckFrame
  | StateSyncFrame
  | IntentFrame
  | AbortAckFrame
  | PingFrame
  | PongFrame
  | AudioStartFrame
  | AudioEndFrame
  | ErrorFrame;

export type WsLogDirection = "in" | "out";

export type WsConnectionStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

export interface WsLogEntry {
  id: string;
  /** Unix epoch milliseconds (Date.now()). */
  timestamp: number;
  direction: WsLogDirection;
  /** Protocol frame `type` (e.g. "hello", "intent", "ping") or "binary". */
  type: string;
  /** Human-readable JSON summary or binary byte-size label. */
  summary: string;
  /** Optional raw structured payload or binary metadata for inspection. */
  raw?: ClientFrame | ServerFrame | { byteLength: number; turn_id?: string | null };
  /** Present for binary audio frames. */
  byteLength?: number;
}

/* --------------------------------------------------------------------------
   Defaults & Runtime Type Guards (protocol.md §7 extra="ignore" compatible)
   -------------------------------------------------------------------------- */

export const DEFAULT_PC_CAPABILITIES: DeviceCapabilities = {
  audio_in: "pcm_16k",
  audio_out: "pcm_16k",
  screen: true,
  servo_dof: 0,
  tools: [],
  driving_mode_capable: false,
};

export const DEFAULT_PET_STATE: PetStateSnapshot = {
  current_emotion: "idle",
  energy: 100.0,
  affinity: 50.0,
  dnd_mode: false,
  driving_mode: false,
  active_device_id: null,
  online_devices: [],
  updated_at: 0,
};

const EMOTION_SET: ReadonlySet<string> = new Set(EMOTIONS);
const ACTION_SET: ReadonlySet<string> = new Set(ACTIONS);
const DEVICE_PROFILE_SET: ReadonlySet<string> = new Set(DEVICE_PROFILES);
const AUDIO_CODEC_SET: ReadonlySet<string> = new Set(AUDIO_CODECS);
const CAPABILITY_AUDIO_CODEC_SET: ReadonlySet<string> = new Set(CAPABILITY_AUDIO_CODECS);
const EVENT_NAME_SET: ReadonlySet<string> = new Set(EVENT_NAMES);
const SOURCE_LAYER_SET: ReadonlySet<string> = new Set(SOURCE_LAYERS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isEmotion(value: unknown): value is Emotion {
  return typeof value === "string" && EMOTION_SET.has(value);
}

export function isAction(value: unknown): value is Action {
  return typeof value === "string" && ACTION_SET.has(value);
}

export function isDeviceProfile(value: unknown): value is DeviceProfile {
  return typeof value === "string" && DEVICE_PROFILE_SET.has(value);
}

export function isAudioCodec(value: unknown): value is AudioCodec {
  return typeof value === "string" && AUDIO_CODEC_SET.has(value);
}

export function isAudioCapabilityCodec(value: unknown): value is AudioCapabilityCodec {
  return typeof value === "string" && CAPABILITY_AUDIO_CODEC_SET.has(value);
}

export function isEventName(value: unknown): value is EventName {
  return typeof value === "string" && EVENT_NAME_SET.has(value);
}

export function isSourceLayer(value: unknown): value is SourceLayer {
  return typeof value === "string" && SOURCE_LAYER_SET.has(value);
}

export function isPetStateSnapshot(value: unknown): value is PetStateSnapshot {
  if (!isRecord(value)) return false;
  return (
    isEmotion(value.current_emotion) &&
    typeof value.energy === "number" &&
    typeof value.affinity === "number" &&
    typeof value.dnd_mode === "boolean" &&
    typeof value.driving_mode === "boolean" &&
    (typeof value.active_device_id === "string" || value.active_device_id === null) &&
    Array.isArray(value.online_devices) &&
    value.online_devices.every((item) => typeof item === "string") &&
    typeof value.updated_at === "number"
  );
}

export function isServerFrame(value: unknown): value is ServerFrame {
  if (!isRecord(value) || typeof value.type !== "string") {
    return false;
  }

  switch (value.type) {
    case "hello_ack":
      return (
        typeof value.protocol_version === "string" &&
        typeof value.device_id === "string" &&
        typeof value.session_id === "string" &&
        typeof value.heartbeat_interval_sec === "number" &&
        isRecord(value.negotiated_audio) &&
        isPetStateSnapshot(value.state)
      );
    case "state_sync":
      return isPetStateSnapshot(value);
    case "intent":
      return (
        typeof value.turn_id === "string" &&
        isEmotion(value.emotion) &&
        isAction(value.action) &&
        typeof value.speech_text === "string" &&
        typeof value.is_final === "boolean" &&
        (value.source_layer === undefined || isSourceLayer(value.source_layer))
      );
    case "abort_ack":
      return (
        (typeof value.turn_id === "string" || value.turn_id === null) &&
        typeof value.cancelled === "boolean" &&
        typeof value.reason === "string"
      );
    case "ping":
    case "pong":
      return (
        value.ts === undefined ||
        value.ts === null ||
        typeof value.ts === "number"
      );
    case "audio_start":
      return (
        (value.turn_id === undefined ||
          value.turn_id === null ||
          typeof value.turn_id === "string") &&
        (value.codec === undefined || isAudioCodec(value.codec))
      );
    case "audio_end":
      return (
        value.turn_id === undefined ||
        value.turn_id === null ||
        typeof value.turn_id === "string"
      );
    case "error":
      return (
        typeof value.code === "string" && typeof value.message === "string"
      );
    default:
      return false;
  }
}

export function parseServerFrame(rawJson: string): ServerFrame | null {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return isServerFrame(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function extractStateSnapshot(
  frame: HelloAckFrame | StateSyncFrame,
): PetStateSnapshot {
  const source = frame.type === "hello_ack" ? frame.state : frame;
  return {
    current_emotion: source.current_emotion,
    energy: source.energy,
    affinity: source.affinity,
    dnd_mode: source.dnd_mode,
    driving_mode: source.driving_mode,
    active_device_id: source.active_device_id,
    online_devices: [...source.online_devices],
    updated_at: source.updated_at,
  };
}
