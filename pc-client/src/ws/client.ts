/**
 * AI Desktop Pet — Unified WebSocket Client & Intent State Reducer
 *
 * Implements docs/design/protocol.md:
 * - Single full-duplex WebSocket (Text JSON frames + Raw Binary audio frames)
 * - Automatic `hello` handshake on open & `hello_ack` negotiation tracking
 * - 15s `ping` heartbeat with 10s pong timeout detection
 * - Exponential backoff reconnect (1s -> 2s -> 4s -> 8s -> 15s max, ±20% jitter)
 * - Clean `disconnect()`, injectable WebSocket constructor for Vitest tests
 * - Full inbound/outbound `WsLogEntry` recording
 * - Deterministic `applyIntentFrame` / `applyLocalAbort` reducer per protocol.md §3.5
 */

import {
  DEFAULT_PC_CAPABILITIES,
  PROTOCOL_VERSION,
  WS_CLOSE_CODES,
  isServerFrame,
  type AbortAckFrame,
  type AbortFrame,
  type AbortReason,
  type Action,
  type AudioCodec,
  type AudioEndFrame,
  type AudioEndReason,
  type AudioFrameMs,
  type AudioStartFrame,
  type ClientFrame,
  type DeviceCapabilities,
  type DeviceProfile,
  type Emotion,
  type ErrorFrame,
  type EventFrame,
  type EventName,
  type EventPayload,
  type HelloAckFrame,
  type HelloFrame,
  type IntentFrame,
  type NegotiatedAudio,
  type PingFrame,
  type PongFrame,
  type ServerFrame,
  type SourceLayer,
  type StateSyncFrame,
  type WsConnectionStatus,
  type WsLogDirection,
  type WsLogEntry,
} from "../types/protocol";

export const DEFAULT_WS_URL = "ws://127.0.0.1:8765/ws/pet";
export const DEFAULT_DEVICE_ID = "pc_main_01";
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_PONG_TIMEOUT_MS = 10_000;
export const DEFAULT_RECONNECT_BASE_MS = 1_000;
export const DEFAULT_RECONNECT_MAX_MS = 15_000;
export const DEFAULT_RECONNECT_JITTER_RATIO = 0.2;
export const MAX_ABORTED_TURN_IDS = 32;

const DEFAULT_BINARY_LOG_THROTTLE_MS = 250;
const DEFAULT_BINARY_LOG_BATCH_CHUNKS = 10;

const WS_READY_STATE_CONNECTING = 0;
const WS_READY_STATE_OPEN = 1;

interface BinaryLogAccumulator {
  hasLoggedFirst: boolean;
  turnKey: string | null;
  turnId: string | null;
  lastLoggedAt: number;
  pendingChunks: number;
  pendingBytes: number;
}

function createBinaryLogAccumulator(): BinaryLogAccumulator {
  return {
    hasLoggedFirst: false,
    turnKey: null,
    turnId: null,
    lastLoggedAt: 0,
    pendingChunks: 0,
    pendingBytes: 0,
  };
}

export type Unsubscribe = () => void;

export interface WebSocketMessageEventLike {
  data: unknown;
}

export interface WebSocketCloseEventLike {
  code?: number;
  reason?: string;
  wasClean?: boolean;
}

/** Minimal WebSocket surface required by PetWsClient (easy to mock in Vitest). */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType: BinaryType;
  onopen: ((ev: Event) => void) | ((ev: unknown) => void) | null;
  onmessage:
    | ((ev: MessageEvent) => void)
    | ((ev: WebSocketMessageEventLike) => void)
    | null;
  onerror: ((ev: Event) => void) | ((ev: unknown) => void) | null;
  onclose:
    | ((ev: CloseEvent) => void)
    | ((ev: WebSocketCloseEventLike) => void)
    | null;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export interface WebSocketLikeConstructor {
  new (url: string): WebSocketLike;
}

export interface PetWsClientOptions {
  /** WebSocket endpoint URL. Defaults to VITE_PET_WS_URL or ws://127.0.0.1:8765/ws/pet. */
  url?: string;
  /** Unique device identifier sent in `hello`. Defaults to "pc_main_01". */
  deviceId?: string;
  /** Device form-factor profile. Defaults to "pc_desktop". */
  profile?: DeviceProfile;
  /** Device physical/audio capabilities advertised during `hello`. */
  capabilities?: DeviceCapabilities;
  /** Protocol version string. Defaults to "1.0". */
  protocolVersion?: string;
  /** Heartbeat ping interval in ms. Defaults to 15000ms (overridden by hello_ack). */
  heartbeatIntervalMs?: number;
  /** Maximum wait for server response after ping before reconnect. Defaults to 10000ms. */
  pongTimeoutMs?: number;
  /** Base exponential backoff delay in ms. Defaults to 1000ms. */
  reconnectBaseDelayMs?: number;
  /** Maximum exponential backoff delay in ms. Defaults to 15000ms. */
  reconnectMaxDelayMs?: number;
  /** Fractional random jitter (±ratio). Defaults to 0.2 (±20%). Set 0 for deterministic tests. */
  reconnectJitterRatio?: number;
  /** Automatically reconnect after unexpected disconnects. Defaults to true. */
  autoReconnect?: boolean;
  /** Maximum entries retained in internal log ring buffer. Defaults to 200. */
  maxLogEntries?: number;
  /** Injectable WebSocket constructor for unit testing. Defaults to globalThis.WebSocket. */
  WebSocketImpl?: WebSocketLikeConstructor | typeof WebSocket;
  /** Injectable random source in [0, 1) for deterministic jitter tests. */
  random?: () => number;
}

export interface SendAudioStartOptions {
  turn_id?: string | null;
  codec?: AudioCodec;
  sample_rate?: number;
  channels?: number;
  frame_ms?: AudioFrameMs;
}

export interface SendAudioEndOptions {
  turn_id?: string | null;
  reason?: AudioEndReason;
}

/** Resolves default WebSocket URL from Vite env or protocol default. */
export function resolveDefaultWsUrl(): string {
  try {
    const envUrl =
      typeof import.meta !== "undefined"
        ? (import.meta.env as Record<string, string | undefined> | undefined)
            ?.VITE_PET_WS_URL
        : undefined;
    if (typeof envUrl === "string" && envUrl.trim().length > 0) {
      return envUrl.trim();
    }
  } catch {
    // Ignore environments where import.meta.env is unavailable.
  }
  return DEFAULT_WS_URL;
}

/**
 * Computes exponential backoff delay: base * 2^attempt capped at maxMs,
 * modulated by ±jitterRatio random jitter (protocol.md §3.7).
 */
export function computeBackoffDelay(
  attempt: number,
  baseMs: number = DEFAULT_RECONNECT_BASE_MS,
  maxMs: number = DEFAULT_RECONNECT_MAX_MS,
  jitterRatio: number = DEFAULT_RECONNECT_JITTER_RATIO,
  random: () => number = Math.random,
): number {
  const safeAttempt = Math.max(0, attempt);
  const raw = Math.min(maxMs, baseMs * Math.pow(2, safeAttempt));
  if (jitterRatio <= 0) {
    return Math.round(raw);
  }
  const factor = 1 + (random() * 2 - 1) * jitterRatio;
  return Math.max(0, Math.round(raw * factor));
}

function summarizeFrame(frame: ClientFrame | ServerFrame): string {
  try {
    const text = JSON.stringify(frame);
    return text.length > 240 ? `${text.slice(0, 237)}...` : text;
  } catch {
    return `[${frame.type}]`;
  }
}

function pushBoundedUnique(list: string[], value: string, maxLen: number): string[] {
  const filtered = list.filter((item) => item !== value);
  filtered.push(value);
  return filtered.length > maxLen ? filtered.slice(filtered.length - maxLen) : filtered;
}

export class PetWsClient {
  public readonly url: string;
  public readonly deviceId: string;
  public readonly profile: DeviceProfile;
  public readonly capabilities: DeviceCapabilities;

  private readonly protocolVersion: string;
  private heartbeatIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly reconnectJitterRatio: number;
  private readonly autoReconnect: boolean;
  private readonly maxLogEntries: number;
  private readonly WebSocketImpl: WebSocketLikeConstructor | typeof WebSocket | undefined;
  private readonly random: () => number;

  private ws: WebSocketLike | null = null;
  private status: WsConnectionStatus = "disconnected";
  private manualDisconnect = false;
  private reconnectAttempt = 0;
  private handshakeCompleted = false;
  private sessionId: string | null = null;
  private negotiatedAudio: NegotiatedAudio | null = null;
  private lastPongAt: number | null = null;
  private lastRttMs: number | null = null;

  private activeAudioTurnId: string | null = null;
  private uplinkAudioTurnId: string | null = null;
  private suppressCurrentAudioStream = false;
  private abortedTurnIds: string[] = [];

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private logSeq = 0;
  private logs: WsLogEntry[] = [];
  private inBinaryLog: BinaryLogAccumulator = createBinaryLogAccumulator();
  private outBinaryLog: BinaryLogAccumulator = createBinaryLogAccumulator();

  private readonly statusListeners = new Set<(status: WsConnectionStatus) => void>();
  private readonly helloAckListeners = new Set<(frame: HelloAckFrame) => void>();
  private readonly intentListeners = new Set<(frame: IntentFrame) => void>();
  private readonly stateSyncListeners = new Set<(frame: StateSyncFrame) => void>();
  private readonly abortAckListeners = new Set<(frame: AbortAckFrame) => void>();
  private readonly audioStartListeners = new Set<(frame: AudioStartFrame) => void>();
  private readonly audioEndListeners = new Set<(frame: AudioEndFrame) => void>();
  private readonly binaryAudioListeners = new Set<
    (chunk: ArrayBuffer, turnId: string | null) => void
  >();
  private readonly errorListeners = new Set<(frame: ErrorFrame) => void>();
  private readonly pongListeners = new Set<
    (frame: PongFrame, rttMs: number | null) => void
  >();
  private readonly logListeners = new Set<(entry: WsLogEntry) => void>();

  constructor(options: PetWsClientOptions = {}) {
    this.url = options.url ?? resolveDefaultWsUrl();
    this.deviceId = options.deviceId ?? DEFAULT_DEVICE_ID;
    this.profile = options.profile ?? "pc_desktop";
    this.capabilities = {
      ...DEFAULT_PC_CAPABILITIES,
      ...options.capabilities,
    };
    this.protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.pongTimeoutMs = options.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.reconnectBaseDelayMs =
      options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxDelayMs =
      options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.reconnectJitterRatio =
      options.reconnectJitterRatio ?? DEFAULT_RECONNECT_JITTER_RATIO;
    this.autoReconnect = options.autoReconnect ?? true;
    this.maxLogEntries = options.maxLogEntries ?? 200;
    this.WebSocketImpl = options.WebSocketImpl;
    this.random = options.random ?? Math.random;
  }

  /* ------------------------------------------------------------------------
     State Inspection
     ------------------------------------------------------------------------ */

  public getStatus(): WsConnectionStatus {
    return this.status;
  }

  public isConnected(): boolean {
    return this.status === "connected" && this.ws?.readyState === WS_READY_STATE_OPEN;
  }

  public isHandshakeCompleted(): boolean {
    return this.handshakeCompleted;
  }

  public getSessionId(): string | null {
    return this.sessionId;
  }

  public getNegotiatedAudio(): NegotiatedAudio | null {
    return this.negotiatedAudio;
  }

  public getActiveAudioTurnId(): string | null {
    return this.activeAudioTurnId;
  }

  public isTurnAborted(turnId: string): boolean {
    return this.abortedTurnIds.includes(turnId);
  }

  public getAbortedTurnIds(): string[] {
    return [...this.abortedTurnIds];
  }

  /**
   * Marks a downlink turn as locally aborted so in-flight binary audio packets
   * arriving during the network round-trip are dropped instantaneously before
   * reaching `PcmAudioPlayer`. Passing `null`, `undefined`, or `"*"` aborts
   * whichever downlink audio turn is currently active.
   */
  public markTurnAborted(turnId?: string | null): void {
    const explicitTurn =
      typeof turnId === "string" && turnId.length > 0 && turnId !== "*"
        ? turnId
        : null;

    if (explicitTurn) {
      this.abortedTurnIds = pushBoundedUnique(
        this.abortedTurnIds,
        explicitTurn,
        MAX_ABORTED_TURN_IDS,
      );
      if (this.activeAudioTurnId === explicitTurn) {
        this.resetBinaryAudioLog("in", true);
        this.suppressCurrentAudioStream = true;
        this.activeAudioTurnId = null;
      }
      return;
    }

    if (this.activeAudioTurnId !== null) {
      this.abortedTurnIds = pushBoundedUnique(
        this.abortedTurnIds,
        this.activeAudioTurnId,
        MAX_ABORTED_TURN_IDS,
      );
      this.resetBinaryAudioLog("in", true);
      this.activeAudioTurnId = null;
    }
    this.suppressCurrentAudioStream = true;
  }

  public getLastPongAt(): number | null {
    return this.lastPongAt;
  }

  public getLastRttMs(): number | null {
    return this.lastRttMs;
  }

  public getLogs(): WsLogEntry[] {
    return [...this.logs];
  }

  public clearLogs(): void {
    this.logs = [];
    this.resetBinaryAudioLog("in", false);
    this.resetBinaryAudioLog("out", false);
  }

  /* ------------------------------------------------------------------------
     Connection Lifecycle
     ------------------------------------------------------------------------ */

  public connect(): void {
    if (
      this.ws &&
      (this.ws.readyState === WS_READY_STATE_CONNECTING ||
        this.ws.readyState === WS_READY_STATE_OPEN)
    ) {
      return;
    }

    this.manualDisconnect = false;
    this.clearReconnectTimer();
    this.openSocket();
  }

  public disconnect(): void {
    this.manualDisconnect = true;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    this.stopHeartbeat();

    const active = this.ws;
    this.ws = null;
    this.handshakeCompleted = false;
    this.activeAudioTurnId = null;
    this.uplinkAudioTurnId = null;
    this.suppressCurrentAudioStream = false;
    this.resetBinaryAudioLog("in", false);
    this.resetBinaryAudioLog("out", false);

    if (active) {
      active.onopen = null;
      active.onmessage = null;
      active.onerror = null;
      active.onclose = null;
      try {
        active.close(1000, "CLIENT_DISCONNECT");
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    }

    this.setStatus("disconnected");
  }

  /* ------------------------------------------------------------------------
     Outbound Frame & Binary Methods
     ------------------------------------------------------------------------ */

  public sendFrame(frame: ClientFrame): boolean {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) {
      return false;
    }

    try {
      const payload = JSON.stringify(frame);
      this.ws.send(payload);
      this.recordLog("out", frame.type, summarizeFrame(frame), frame);
      return true;
    } catch (err) {
      console.warn("[PetWsClient] Failed to send JSON frame:", err);
      return false;
    }
  }

  public sendEvent(
    name: EventName,
    source: string,
    payload?: EventPayload,
    timestamp?: number,
  ): boolean {
    const frame: EventFrame = {
      type: "event",
      name,
      source,
      payload: payload ?? {},
      timestamp: timestamp ?? Math.floor(Date.now() / 1000),
    };
    return this.sendFrame(frame);
  }

  public sendTextInput(text: string, source = "debug_panel"): boolean {
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return false;
    }
    return this.sendEvent("text_input", source, { text: trimmed });
  }

  public sendAbort(
    turnId: string | null = null,
    reason: AbortReason = "user_barge_in",
  ): boolean {
    // Immediately mark turn aborted so stale downlink binary packets drop during round-trip.
    this.markTurnAborted(turnId);

    const frame: AbortFrame = {
      type: "abort",
      turn_id: turnId,
      reason,
    };
    return this.sendFrame(frame);
  }

  public sendAudioStart(options: SendAudioStartOptions = {}): boolean {
    // Starting a new uplink voice turn implicitly barges in on any active downlink audio stream.
    if (this.activeAudioTurnId !== null) {
      this.markTurnAborted(this.activeAudioTurnId);
    }
    this.uplinkAudioTurnId = options.turn_id ?? null;
    this.resetBinaryAudioLog("out", false);

    const frame: AudioStartFrame = {
      type: "audio_start",
      turn_id: options.turn_id ?? null,
      codec: options.codec ?? "pcm_16k",
      sample_rate: options.sample_rate ?? 16000,
      channels: options.channels ?? 1,
      frame_ms: options.frame_ms ?? 20,
    };
    return this.sendFrame(frame);
  }

  public sendAudioEnd(options: SendAudioEndOptions = {}): boolean {
    this.resetBinaryAudioLog("out", true);
    this.uplinkAudioTurnId = null;

    const frame: AudioEndFrame = {
      type: "audio_end",
      turn_id: options.turn_id ?? null,
      reason: options.reason ?? "speech_end",
    };
    return this.sendFrame(frame);
  }

  public sendBinary(chunk: ArrayBuffer | Uint8Array): boolean {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE_OPEN) {
      return false;
    }

    try {
      this.ws.send(chunk);
      this.recordBinaryAudioLog("out", chunk.byteLength, this.uplinkAudioTurnId);
      return true;
    } catch (err) {
      console.warn("[PetWsClient] Failed to send binary frame:", err);
      return false;
    }
  }

  public sendPing(ts: number = Date.now()): boolean {
    const frame: PingFrame = {
      type: "ping",
      ts,
    };
    const sent = this.sendFrame(frame);
    if (sent) {
      this.armPongTimeout();
    }
    return sent;
  }

  /* ------------------------------------------------------------------------
     Event Subscription Hooks
     ------------------------------------------------------------------------ */

  public onStatusChange(
    listener: (status: WsConnectionStatus) => void,
  ): Unsubscribe {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public onHelloAck(listener: (frame: HelloAckFrame) => void): Unsubscribe {
    this.helloAckListeners.add(listener);
    return () => {
      this.helloAckListeners.delete(listener);
    };
  }

  public onIntent(listener: (frame: IntentFrame) => void): Unsubscribe {
    this.intentListeners.add(listener);
    return () => {
      this.intentListeners.delete(listener);
    };
  }

  public onStateSync(listener: (frame: StateSyncFrame) => void): Unsubscribe {
    this.stateSyncListeners.add(listener);
    return () => {
      this.stateSyncListeners.delete(listener);
    };
  }

  public onAbortAck(listener: (frame: AbortAckFrame) => void): Unsubscribe {
    this.abortAckListeners.add(listener);
    return () => {
      this.abortAckListeners.delete(listener);
    };
  }

  public onAudioStart(listener: (frame: AudioStartFrame) => void): Unsubscribe {
    this.audioStartListeners.add(listener);
    return () => {
      this.audioStartListeners.delete(listener);
    };
  }

  public onAudioEnd(listener: (frame: AudioEndFrame) => void): Unsubscribe {
    this.audioEndListeners.add(listener);
    return () => {
      this.audioEndListeners.delete(listener);
    };
  }

  public onBinaryAudio(
    listener: (chunk: ArrayBuffer, turnId: string | null) => void,
  ): Unsubscribe {
    this.binaryAudioListeners.add(listener);
    return () => {
      this.binaryAudioListeners.delete(listener);
    };
  }

  public onError(listener: (frame: ErrorFrame) => void): Unsubscribe {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  public onPong(
    listener: (frame: PongFrame, rttMs: number | null) => void,
  ): Unsubscribe {
    this.pongListeners.add(listener);
    return () => {
      this.pongListeners.delete(listener);
    };
  }

  public onLog(listener: (entry: WsLogEntry) => void): Unsubscribe {
    this.logListeners.add(listener);
    return () => {
      this.logListeners.delete(listener);
    };
  }

  /* ------------------------------------------------------------------------
     Internal Socket, Heartbeat & Backoff Management
     ------------------------------------------------------------------------ */

  private openSocket(): void {
    const WsCtor = this.WebSocketImpl ?? globalThis.WebSocket;
    if (typeof WsCtor !== "function") {
      console.error("[PetWsClient] WebSocket implementation is unavailable.");
      this.setStatus("disconnected");
      return;
    }

    this.setStatus(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");

    let ws: WebSocketLike;
    try {
      ws = new WsCtor(this.url) as WebSocketLike;
    } catch (err) {
      console.warn("[PetWsClient] Failed to construct WebSocket:", err);
      this.scheduleReconnect();
      return;
    }

    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      ws.binaryType = "arraybuffer";
      this.reconnectAttempt = 0;
      this.handshakeCompleted = false;
      this.activeAudioTurnId = null;
      this.uplinkAudioTurnId = null;
      this.suppressCurrentAudioStream = false;
      this.resetBinaryAudioLog("in", false);
      this.resetBinaryAudioLog("out", false);
      this.setStatus("connected");
      this.sendHello();
      this.startHeartbeat();
    };

    ws.onmessage = (event: WebSocketMessageEventLike) => {
      if (this.ws !== ws) return;
      this.handleMessage(event.data);
    };

    ws.onerror = () => {
      if (this.ws !== ws) return;
      // Wait for onclose to coordinate reconnect cleanly without double-scheduling.
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.handleSocketClose();
    };
  }

  private sendHello(): void {
    const hello: HelloFrame = {
      type: "hello",
      device_id: this.deviceId,
      profile: this.profile,
      capabilities: this.capabilities,
      protocol_version: this.protocolVersion,
    };
    this.sendFrame(hello);
  }

  private isDownlinkAudioAllowed(turnId: string | null): turnId is string {
    return (
      !this.suppressCurrentAudioStream &&
      turnId !== null &&
      !this.abortedTurnIds.includes(turnId)
    );
  }

  private handleMessage(data: unknown): void {
    // Any inbound server traffic proves connection liveness.
    this.clearPongTimeout();

    if (typeof data === "string") {
      this.handleTextMessage(data);
      return;
    }

    if (data instanceof ArrayBuffer) {
      this.handleBinaryMessage(data);
      return;
    }

    if (ArrayBuffer.isView(data)) {
      const copy = new Uint8Array(data.byteLength);
      copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
      this.handleBinaryMessage(copy.buffer);
      return;
    }

    if (typeof Blob !== "undefined" && data instanceof Blob) {
      const socketAtArrival = this.ws;
      const turnIdAtArrival = this.activeAudioTurnId;
      if (!this.isDownlinkAudioAllowed(turnIdAtArrival)) {
        return;
      }
      void data.arrayBuffer().then((buf) => {
        if (
          this.ws === socketAtArrival &&
          this.activeAudioTurnId === turnIdAtArrival &&
          this.isDownlinkAudioAllowed(turnIdAtArrival)
        ) {
          this.handleBinaryMessage(buf);
        }
      });
    }
  }

  private handleTextMessage(rawText: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      this.recordLog("in", "invalid_json", rawText.slice(0, 160));
      return;
    }

    if (!isServerFrame(parsed)) {
      const rawType =
        typeof parsed === "object" &&
        parsed !== null &&
        typeof (parsed as Record<string, unknown>).type === "string"
          ? ((parsed as Record<string, unknown>).type as string)
          : "unknown";
      this.recordLog("in", rawType, rawText.slice(0, 200));
      return;
    }

    const frame: ServerFrame = parsed;
    if (frame.type === "audio_start" || frame.type === "audio_end") {
      const frameTurnId = frame.turn_id ?? null;
      if (
        frame.type === "audio_start" ||
        frameTurnId === null ||
        this.activeAudioTurnId === frameTurnId
      ) {
        this.resetBinaryAudioLog("in", true);
      }
    }
    this.recordLog("in", frame.type, summarizeFrame(frame), frame);

    switch (frame.type) {
      case "hello_ack": {
        this.handshakeCompleted = true;
        this.sessionId = frame.session_id;
        this.negotiatedAudio = frame.negotiated_audio;
        if (
          typeof frame.heartbeat_interval_sec === "number" &&
          frame.heartbeat_interval_sec > 0
        ) {
          const nextIntervalMs = frame.heartbeat_interval_sec * 1000;
          if (nextIntervalMs !== this.heartbeatIntervalMs) {
            this.heartbeatIntervalMs = nextIntervalMs;
            this.startHeartbeat();
          }
        }
        this.emit(this.helloAckListeners, frame);
        break;
      }
      case "state_sync":
        this.emit(this.stateSyncListeners, frame);
        break;
      case "intent":
        this.emit(this.intentListeners, frame);
        break;
      case "abort_ack":
        this.emit(this.abortAckListeners, frame);
        break;
      case "audio_start": {
        const turnId = frame.turn_id ?? null;
        if (turnId === null || this.abortedTurnIds.includes(turnId)) {
          this.activeAudioTurnId = null;
          this.suppressCurrentAudioStream = true;
        } else {
          this.activeAudioTurnId = turnId;
          this.suppressCurrentAudioStream = false;
        }
        this.emit(this.audioStartListeners, frame);
        break;
      }
      case "audio_end": {
        const endTurnId = frame.turn_id ?? null;
        if (frame.reason === "aborted" && endTurnId) {
          this.markTurnAborted(endTurnId);
        }
        if (endTurnId === null || this.activeAudioTurnId === endTurnId) {
          this.activeAudioTurnId = null;
          this.suppressCurrentAudioStream = false;
        }
        this.emit(this.audioEndListeners, frame);
        break;
      }
      case "ping": {
        const reply: PongFrame = {
          type: "pong",
          ts: frame.ts ?? null,
        };
        this.sendFrame(reply);
        break;
      }
      case "pong": {
        const now = Date.now();
        this.lastPongAt = now;
        this.lastRttMs =
          typeof frame.ts === "number" ? Math.max(0, now - frame.ts) : null;
        this.emitTwo(this.pongListeners, frame, this.lastRttMs);
        break;
      }
      case "error":
        this.emit(this.errorListeners, frame);
        break;
    }
  }

  private handleBinaryMessage(buffer: ArrayBuffer): void {
    const turnId = this.activeAudioTurnId;
    if (!this.isDownlinkAudioAllowed(turnId)) {
      return;
    }

    this.recordBinaryAudioLog("in", buffer.byteLength, turnId);
    this.emitTwo(this.binaryAudioListeners, buffer, turnId);
  }

  private handleSocketClose(): void {
    this.stopHeartbeat();
    this.ws = null;
    this.handshakeCompleted = false;
    this.activeAudioTurnId = null;
    this.uplinkAudioTurnId = null;
    this.suppressCurrentAudioStream = false;
    this.resetBinaryAudioLog("in", false);
    this.resetBinaryAudioLog("out", false);

    if (this.manualDisconnect || !this.autoReconnect) {
      this.setStatus("disconnected");
      return;
    }

    this.scheduleReconnect();
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) {
      return;
    }
    this.heartbeatTimer = globalThis.setInterval(() => {
      if (this.ws && this.ws.readyState === WS_READY_STATE_OPEN) {
        this.sendPing();
      }
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      globalThis.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearPongTimeout();
  }

  private armPongTimeout(): void {
    this.clearPongTimeout();
    if (this.pongTimeoutMs <= 0) {
      return;
    }
    this.pongTimeoutTimer = globalThis.setTimeout(() => {
      this.pongTimeoutTimer = null;
      const staleSocket = this.ws;
      if (!staleSocket) return;
      try {
        staleSocket.close(WS_CLOSE_CODES.HEARTBEAT_TIMEOUT, "PONG_TIMEOUT");
      } catch {
        // Ignore close errors.
      }
      // If a mock/stale socket does not synchronously invoke onclose, force transition.
      if (this.ws === staleSocket) {
        staleSocket.onopen = null;
        staleSocket.onmessage = null;
        staleSocket.onerror = null;
        staleSocket.onclose = null;
        this.handleSocketClose();
      }
    }, this.pongTimeoutMs);
  }

  private clearPongTimeout(): void {
    if (this.pongTimeoutTimer !== null) {
      globalThis.clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const delayMs = computeBackoffDelay(
      this.reconnectAttempt,
      this.reconnectBaseDelayMs,
      this.reconnectMaxDelayMs,
      this.reconnectJitterRatio,
      this.random,
    );
    this.reconnectAttempt += 1;
    this.setStatus("reconnecting");

    this.reconnectTimer = globalThis.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualDisconnect) {
        this.openSocket();
      }
    }, delayMs);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      globalThis.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setStatus(next: WsConnectionStatus): void {
    if (this.status === next) {
      return;
    }
    this.status = next;
    this.emit(this.statusListeners, next);
  }

  private recordBinaryAudioLog(
    direction: WsLogDirection,
    byteLength: number,
    turnId: string | null,
  ): void {
    const turnLabel = turnId ?? (direction === "out" ? "uplink" : "unknown");
    const acc = direction === "in" ? this.inBinaryLog : this.outBinaryLog;

    if (acc.turnKey !== turnLabel) {
      this.flushBinaryAudioLog(direction);
      acc.hasLoggedFirst = false;
      acc.turnKey = turnLabel;
      acc.turnId = turnId;
      acc.pendingChunks = 0;
      acc.pendingBytes = 0;
      acc.lastLoggedAt = 0;
    }

    const now = Date.now();
    if (!acc.hasLoggedFirst) {
      this.recordLog(
        direction,
        "binary_audio",
        `${byteLength} bytes (turn=${turnLabel})`,
        { byteLength, turn_id: turnId },
        byteLength,
      );
      acc.hasLoggedFirst = true;
      acc.lastLoggedAt = now;
      return;
    }

    acc.pendingChunks += 1;
    acc.pendingBytes += byteLength;
    if (
      acc.pendingChunks >= DEFAULT_BINARY_LOG_BATCH_CHUNKS ||
      now - acc.lastLoggedAt >= DEFAULT_BINARY_LOG_THROTTLE_MS
    ) {
      this.flushBinaryAudioLog(direction);
    }
  }

  private flushBinaryAudioLog(direction: WsLogDirection): void {
    const acc = direction === "in" ? this.inBinaryLog : this.outBinaryLog;
    if (acc.pendingChunks <= 0 || acc.turnKey === null) {
      return;
    }

    const totalBytes = acc.pendingBytes;
    const chunkCount = acc.pendingChunks;
    const turnLabel = acc.turnKey;
    const summary =
      chunkCount === 1
        ? `${totalBytes} bytes (turn=${turnLabel})`
        : `${totalBytes} bytes (turn=${turnLabel}, ${chunkCount} chunks)`;

    this.recordLog(
      direction,
      "binary_audio",
      summary,
      { byteLength: totalBytes, turn_id: acc.turnId },
      totalBytes,
    );
    acc.pendingChunks = 0;
    acc.pendingBytes = 0;
    acc.lastLoggedAt = Date.now();
  }

  private resetBinaryAudioLog(direction: WsLogDirection, flush: boolean): void {
    if (flush) {
      this.flushBinaryAudioLog(direction);
    }
    const fresh = createBinaryLogAccumulator();
    if (direction === "in") {
      this.inBinaryLog = fresh;
    } else {
      this.outBinaryLog = fresh;
    }
  }

  private recordLog(
    direction: WsLogDirection,
    type: string,
    summary: string,
    raw?: WsLogEntry["raw"],
    byteLength?: number,
  ): void {
    this.logSeq += 1;
    const entry: WsLogEntry = {
      id: `${Date.now()}-${this.logSeq}`,
      timestamp: Date.now(),
      direction,
      type,
      summary,
      ...(raw !== undefined ? { raw } : {}),
      ...(byteLength !== undefined ? { byteLength } : {}),
    };

    if (this.maxLogEntries > 0) {
      this.logs.push(entry);
      if (this.logs.length > this.maxLogEntries) {
        this.logs.splice(0, this.logs.length - this.maxLogEntries);
      }
    }

    this.emit(this.logListeners, entry);
  }

  private emit<T>(listeners: ReadonlySet<(arg: T) => void>, arg: T): void {
    for (const listener of listeners) {
      try {
        listener(arg);
      } catch (err) {
        console.error("[PetWsClient] Listener error:", err);
      }
    }
  }

  private emitTwo<A, B>(
    listeners: ReadonlySet<(a: A, b: B) => void>,
    a: A,
    b: B,
  ): void {
    for (const listener of listeners) {
      try {
        listener(a, b);
      } catch (err) {
        console.error("[PetWsClient] Listener error:", err);
      }
    }
  }
}

/* --------------------------------------------------------------------------
   Pure Intent Stream Reducer (protocol.md §3.5)
   -------------------------------------------------------------------------- */

export interface IntentTurnState {
  activeL2TurnId: string | null;
  abortedTurnIds: string[];
  emotion: Emotion;
  lastAction: Action;
  /** Incremented whenever a non-"none" action fires (allows repeating same action). */
  actionSeq: number;
  bubbleText: string;
  bubbleSourceLayer: SourceLayer | null;
  isStreaming: boolean;
  lastCompletedTurnId: string | null;
  lastTurnAborted: boolean;
}

export interface LocalAbortResult {
  state: IntentTurnState;
  targetTurnId: string | null;
}

export interface ApplyIntentResult {
  state: IntentTurnState;
  /** True when a new L2/system turn begins and audio playback should flush immediately. */
  shouldFlushAudio: boolean;
  /** Action triggered by this frame (null if frame was ignored or action === "none"). */
  triggeredAction: Action | null;
  /** True when frame was dropped (e.g. stale in-flight delta for an aborted turn). */
  ignored: boolean;
}

export function createInitialIntentState(
  initialEmotion: Emotion = "idle",
): IntentTurnState {
  return {
    activeL2TurnId: null,
    abortedTurnIds: [],
    emotion: initialEmotion,
    lastAction: "none",
    actionSeq: 0,
    bubbleText: "",
    bubbleSourceLayer: null,
    isStreaming: false,
    lastCompletedTurnId: null,
    lastTurnAborted: false,
  };
}

/**
 * Records a local user barge-in / abort before sending the `abort` frame
 * (matches `sendLocalAbort` in docs/design/protocol.md §3.5).
 */
export function applyLocalAbort(
  state: IntentTurnState,
  explicitTurnId?: string | null,
): LocalAbortResult {
  const targetTurnId = explicitTurnId ?? state.activeL2TurnId;
  if (!targetTurnId) {
    return { state, targetTurnId: null };
  }

  const nextAborted = pushBoundedUnique(
    state.abortedTurnIds,
    targetTurnId,
    MAX_ABORTED_TURN_IDS,
  );
  const clearingCurrent =
    explicitTurnId === undefined ||
    explicitTurnId === null ||
    state.activeL2TurnId === targetTurnId;

  return {
    targetTurnId,
    state: {
      ...state,
      abortedTurnIds: nextAborted,
      activeL2TurnId: clearingCurrent ? null : state.activeL2TurnId,
      isStreaming: clearingCurrent ? false : state.isStreaming,
    },
  };
}

/**
 * Deterministic pure state transition implementing docs/design/protocol.md §3.5:
 * 1. L1 fast reflex coexists with active L2 without clobbering activeL2TurnId,
 *    streaming bubble text, or audio playback.
 * 2. `aborted: true` terminal frames never trigger new-turn reset (protecting
 *    newer turns and preventing reopening of aborted turns).
 * 3. Stale in-flight frames from locally aborted turns are silently dropped.
 * 4. New L2/system turns reset bubble buffer and request audio queue flush.
 * 5. Incremental `speech_text` deltas are appended; only `action !== "none"` triggers action.
 * 6. Turn-level `is_final: true` finalizes the active turn.
 */
export function applyIntentFrame(
  state: IntentTurnState,
  frame: IntentFrame,
): ApplyIntentResult {
  const sourceLayer: SourceLayer = frame.source_layer ?? "L2";
  const aborted = frame.aborted ?? false;

  // 1. L1 fast reflex coexists with an ongoing L2 turn.
  if (sourceLayer === "L1") {
    const triggeredAction = frame.action !== "none" ? frame.action : null;
    const showL1Speech =
      state.activeL2TurnId === null && frame.speech_text.length > 0;

    return {
      ignored: false,
      shouldFlushAudio: false,
      triggeredAction,
      state: {
        ...state,
        emotion: frame.emotion,
        lastAction: triggeredAction ?? state.lastAction,
        actionSeq: triggeredAction ? state.actionSeq + 1 : state.actionSeq,
        bubbleText: showL1Speech ? frame.speech_text : state.bubbleText,
        bubbleSourceLayer: showL1Speech ? "L1" : state.bubbleSourceLayer,
      },
    };
  }

  // 2. Terminal aborted frame: never reset a newer turn or reopen an aborted turn.
  if (aborted) {
    const matchesCurrent = frame.turn_id === state.activeL2TurnId;
    const matchesJustAborted =
      state.activeL2TurnId === null &&
      state.abortedTurnIds.includes(frame.turn_id);

    if (matchesCurrent || matchesJustAborted) {
      return {
        ignored: false,
        shouldFlushAudio: false,
        triggeredAction: null,
        state: {
          ...state,
          emotion: frame.emotion,
          activeL2TurnId: matchesCurrent ? null : state.activeL2TurnId,
          isStreaming: false,
          lastCompletedTurnId: frame.turn_id,
          lastTurnAborted: true,
        },
      };
    }

    return {
      ignored: true,
      shouldFlushAudio: false,
      triggeredAction: null,
      state,
    };
  }

  // 3. Silently drop in-flight deltas belonging to a locally aborted turn.
  if (state.abortedTurnIds.includes(frame.turn_id)) {
    return {
      ignored: true,
      shouldFlushAudio: false,
      triggeredAction: null,
      state,
    };
  }

  // 4. New L2/system turn: reset bubble buffer and request audio flush.
  const isNewTurn = frame.turn_id !== state.activeL2TurnId;
  let nextActiveTurnId: string | null = isNewTurn
    ? frame.turn_id
    : state.activeL2TurnId;
  let nextBubbleText = isNewTurn ? "" : state.bubbleText;
  let nextBubbleSourceLayer = isNewTurn ? sourceLayer : state.bubbleSourceLayer;

  // 5. Emotion + one-shot action (only when action !== "none").
  const triggeredAction = frame.action !== "none" ? frame.action : null;

  // 6. Incremental speech delta append.
  if (frame.speech_text.length > 0) {
    nextBubbleText += frame.speech_text;
    nextBubbleSourceLayer = sourceLayer;
  }

  // 7. Turn-level completion.
  let nextIsStreaming = true;
  let nextLastCompletedTurnId = state.lastCompletedTurnId;
  let nextLastTurnAborted = state.lastTurnAborted;

  if (frame.is_final) {
    nextActiveTurnId = null;
    nextIsStreaming = false;
    nextLastCompletedTurnId = frame.turn_id;
    nextLastTurnAborted = false;
  }

  return {
    ignored: false,
    shouldFlushAudio: isNewTurn,
    triggeredAction,
    state: {
      ...state,
      activeL2TurnId: nextActiveTurnId,
      emotion: frame.emotion,
      lastAction: triggeredAction ?? state.lastAction,
      actionSeq: triggeredAction ? state.actionSeq + 1 : state.actionSeq,
      bubbleText: nextBubbleText,
      bubbleSourceLayer: nextBubbleSourceLayer,
      isStreaming: nextIsStreaming,
      lastCompletedTurnId: nextLastCompletedTurnId,
      lastTurnAborted: nextLastTurnAborted,
    },
  };
}
