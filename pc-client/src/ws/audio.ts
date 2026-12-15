/**
 * AI Desktop Pet — Web Audio 16kHz PCM Streaming Player & Microphone Recorder
 *
 * Implements the PC digital-twin audio layer defined in:
 * - docs/design/protocol.md (§3.8 audio_start/audio_end, §4 Binary Frame 16kHz s16le Mono)
 * - docs/design/architecture.md (§2.2, §3.2, §4 Barge-in <10ms local flush)
 * - docs/design/roadmap.md (§3.1, §3.2 Wave 1 p1-pc-audio)
 *
 * Baseline audio format (C3):
 * - Sample rate: 16,000 Hz
 * - Encoding: 16-bit signed integer, little-endian (PCM s16le)
 * - Channels: 1 (Mono)
 * - Recommended frame size: 20 ms = 320 samples = 640 bytes (60 ms = 1,920 bytes)
 */

/* --------------------------------------------------------------------------
   Authoritative PCM Constants (protocol.md §4.1)
   -------------------------------------------------------------------------- */

export const PCM_SAMPLE_RATE = 16000;
export const PCM_CHANNELS = 1;
export const PCM_BYTES_PER_SAMPLE = 2;
export const PCM_20MS_SAMPLES = 320;
export const PCM_60MS_SAMPLES = 960;
export const PCM_20MS_BYTES = 640;
export const PCM_60MS_BYTES = 1920;
export const PCM_MAX_FRAME_BYTES = 16384;

const DEFAULT_MIC_PROCESSOR_BUFFER_SIZE = 2048;
const SYNTH_DEFAULT_DURATION_MS = 320;
const SYNTH_DEFAULT_FREQUENCY_HZ = 440;
const SYNTH_DEFAULT_AMPLITUDE = 0.35;

export type AudioUnsubscribe = () => void;

/* --------------------------------------------------------------------------
   Lightweight Injectable Web Audio & MediaDevices Contracts
   -------------------------------------------------------------------------- */

export interface AudioBufferLike {
  readonly length: number;
  readonly sampleRate: number;
  readonly duration: number;
  readonly numberOfChannels?: number;
  getChannelData(channel: number): Float32Array;
  copyToChannel?(source: Float32Array, channelNumber: number): void;
}

export interface AudioBufferSourceNodeLike {
  buffer: AudioBufferLike | null;
  onended: ((ev: Event) => unknown) | (() => unknown) | null;
  connect(destination: unknown): unknown;
  disconnect(): void;
  start(when?: number): void;
  stop(when?: number): void;
}

export interface AudioNodeLike {
  connect(destination: unknown): unknown;
  disconnect(): void;
}

export interface GainNodeLike extends AudioNodeLike {
  readonly gain: { value: number };
}

export interface AudioProcessingEventLike {
  readonly inputBuffer: AudioBufferLike;
}

export interface ScriptProcessorNodeLike extends AudioNodeLike {
  onaudioprocess:
    | ((ev: AudioProcessingEventLike) => void)
    | ((ev: AudioProcessingEvent) => void)
    | null;
}

export interface MediaStreamTrackLike {
  stop(): void;
}

export interface MediaStreamLike {
  getTracks(): MediaStreamTrackLike[];
}

export interface MediaDevicesLike {
  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStreamLike>;
}

export interface AudioContextLike {
  readonly currentTime: number;
  readonly sampleRate: number;
  readonly state: AudioContextState | string;
  readonly destination: unknown;
  createBuffer(
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ): AudioBufferLike;
  createBufferSource(): AudioBufferSourceNodeLike;
  createMediaStreamSource?(stream: MediaStreamLike): AudioNodeLike;
  createScriptProcessor?(
    bufferSize?: number,
    numberOfInputChannels?: number,
    numberOfOutputChannels?: number,
  ): ScriptProcessorNodeLike;
  createGain?(): GainNodeLike;
  resume?(): Promise<void>;
  close?(): Promise<void>;
}

interface GlobalAudioContextHost {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
}

/* --------------------------------------------------------------------------
   Pure DSP Helpers
   -------------------------------------------------------------------------- */

function toByteView(input: ArrayBuffer | Uint8Array): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

/**
 * Converts little-endian signed 16-bit PCM bytes (`s16le`) into normalized
 * Float32 samples in `[-1, 1]`.
 *
 * Safely handles arbitrary unaligned `Uint8Array.byteOffset` values and ignores
 * any lone trailing odd byte instead of throwing `RangeError`.
 */
export function pcm16LeToFloat32(input: ArrayBuffer | Uint8Array): Float32Array {
  const bytes = toByteView(input);
  const sampleCount = Math.floor(bytes.byteLength / PCM_BYTES_PER_SAMPLE);
  if (sampleCount === 0) {
    return new Float32Array(0);
  }

  const view = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    sampleCount * PCM_BYTES_PER_SAMPLE,
  );
  const output = new Float32Array(sampleCount);

  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * PCM_BYTES_PER_SAMPLE, true);
    output[i] = sample < 0 ? sample / 32768 : sample / 32767;
  }

  return output;
}

/**
 * Converts normalized Float32 samples (clamped to `[-1, 1]`) into little-endian
 * signed 16-bit PCM bytes (`s16le`). Non-finite `NaN` values map safely to `0`.
 */
export function float32ToPcm16Le(samples: Float32Array): Uint8Array {
  if (samples.length === 0) {
    return new Uint8Array(0);
  }

  const bytes = new Uint8Array(samples.length * PCM_BYTES_PER_SAMPLE);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i];
    let int16: number;
    if (Number.isNaN(raw)) {
      int16 = 0;
    } else {
      const clamped = Math.max(-1, Math.min(1, raw));
      const scaled =
        clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      int16 = Math.max(-32768, Math.min(32767, scaled));
    }
    view.setInt16(i * PCM_BYTES_PER_SAMPLE, int16, true);
  }

  return bytes;
}

/**
 * Linearly resamples a mono Float32 signal from `fromRate` Hz to `toRate` Hz
 * (e.g., browser 48kHz / 44.1kHz capture -> 16kHz protocol baseline).
 */
export function resampleLinear(
  samples: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (
    !Number.isFinite(fromRate) ||
    fromRate <= 0 ||
    !Number.isFinite(toRate) ||
    toRate <= 0
  ) {
    throw new RangeError(
      `Invalid sample rates for resampleLinear: fromRate=${fromRate}, toRate=${toRate}`,
    );
  }

  if (samples.length === 0) {
    return new Float32Array(0);
  }

  if (fromRate === toRate) {
    return new Float32Array(samples);
  }

  const outLength = Math.max(1, Math.round((samples.length * toRate) / fromRate));
  const output = new Float32Array(outLength);
  const ratio = fromRate / toRate;
  const lastIndex = samples.length - 1;

  for (let i = 0; i < outLength; i += 1) {
    const srcPos = i * ratio;
    const idx0 = Math.min(Math.floor(srcPos), lastIndex);
    const idx1 = Math.min(idx0 + 1, lastIndex);
    if (idx0 === idx1) {
      output[i] = samples[idx0];
    } else {
      const frac = srcPos - idx0;
      output[i] = samples[idx0] + (samples[idx1] - samples[idx0]) * frac;
    }
  }

  return output;
}

/**
 * Computes root-mean-square (RMS) energy of 16-bit signed LE PCM audio in Int16
 * amplitude units (`0..32768`), matching `pet-core` `MockASRAdapter`'s RMS threshold.
 */
export function computePcm16Rms(input: ArrayBuffer | Uint8Array): number {
  const bytes = toByteView(input);
  const sampleCount = Math.floor(bytes.byteLength / PCM_BYTES_PER_SAMPLE);
  if (sampleCount === 0) {
    return 0;
  }

  const view = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    sampleCount * PCM_BYTES_PER_SAMPLE,
  );
  let sumSquares = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const sample = view.getInt16(i * PCM_BYTES_PER_SAMPLE, true);
    sumSquares += sample * sample;
  }

  return Math.sqrt(sumSquares / sampleCount);
}

/**
 * Generates deterministic non-zero 16kHz s16le Mono test PCM audio with RMS >> 50
 * and byte length aligned to an exact multiple of `PCM_20MS_BYTES` (640B).
 *
 * Used by DebugPanel "模拟语音输入" to exercise the full voice pipeline even
 * when no physical microphone is available.
 */
export function generateSyntheticTestSpeechPcm(
  durationMs: number = SYNTH_DEFAULT_DURATION_MS,
  frequencyHz: number = SYNTH_DEFAULT_FREQUENCY_HZ,
): Uint8Array {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return new Uint8Array(0);
  }

  const safeFrequency =
    Number.isFinite(frequencyHz) && frequencyHz > 0
      ? frequencyHz
      : SYNTH_DEFAULT_FREQUENCY_HZ;

  const frameCount = Math.max(1, Math.ceil(durationMs / 20));
  const totalSamples = frameCount * PCM_20MS_SAMPLES;
  const samples = new Float32Array(totalSamples);
  const fadeSamples = Math.min(Math.floor(totalSamples * 0.08), 120);
  const twoPiFreqOverRate = (2 * Math.PI * safeFrequency) / PCM_SAMPLE_RATE;

  for (let i = 0; i < totalSamples; i += 1) {
    let envelope = 1;
    if (fadeSamples > 0) {
      if (i < fadeSamples) {
        envelope = i / fadeSamples;
      } else if (i >= totalSamples - fadeSamples) {
        envelope = (totalSamples - 1 - i) / fadeSamples;
      }
    }
    samples[i] =
      SYNTH_DEFAULT_AMPLITUDE * envelope * Math.sin(twoPiFreqOverRate * i);
  }

  return float32ToPcm16Le(samples);
}

/**
 * Slices a raw PCM byte buffer into fixed-size frame chunks (default 640B = 20ms).
 * When `padLastFrame` is true, a trailing partial chunk is zero-padded to `frameBytes`.
 */
export function slicePcmIntoFrames(
  pcm: ArrayBuffer | Uint8Array,
  frameBytes: number = PCM_20MS_BYTES,
  padLastFrame = false,
): Uint8Array[] {
  if (!Number.isInteger(frameBytes) || frameBytes <= 0) {
    throw new RangeError(`Invalid frameBytes: ${frameBytes}`);
  }

  const bytes = toByteView(pcm);
  if (bytes.byteLength === 0) {
    return [];
  }

  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += frameBytes) {
    const end = Math.min(offset + frameBytes, bytes.byteLength);
    const sliceLen = end - offset;
    if (sliceLen < frameBytes && padLastFrame) {
      const padded = new Uint8Array(frameBytes);
      padded.set(bytes.subarray(offset, end), 0);
      frames.push(padded);
    } else {
      frames.push(bytes.slice(offset, end));
    }
  }
  return frames;
}

/* --------------------------------------------------------------------------
   Internal Web Audio Helpers
   -------------------------------------------------------------------------- */

function toAudioContextLike(ctx: AudioContext | AudioContextLike): AudioContextLike {
  // Native DOM AudioContext satisfies AudioContextLike operationally whenever
  // buffers created by ctx.createBuffer() are attached to sources from the same ctx.
  return ctx as unknown as AudioContextLike;
}

function createDefaultAudioContext(sampleRate: number): AudioContextLike | null {
  const host = globalThis as unknown as GlobalAudioContextHost;
  const Ctor = host.AudioContext ?? host.webkitAudioContext;
  if (typeof Ctor !== "function") {
    return null;
  }

  try {
    return toAudioContextLike(new Ctor({ sampleRate }));
  } catch {
    try {
      return toAudioContextLike(new Ctor());
    } catch {
      return null;
    }
  }
}

function normalizeAudioError(err: unknown, fallbackContext: string): Error {
  if (err instanceof Error) {
    if (err.name === "NotAllowedError" || err.name === "PermissionDeniedError") {
      const wrapped = new Error(
        `Microphone permission denied: ${err.message || err.name}`,
      );
      wrapped.name = err.name;
      return wrapped;
    }
    if (err.name === "NotFoundError" || err.name === "DevicesNotFoundError") {
      const wrapped = new Error(
        `Microphone device not found: ${err.message || err.name}`,
      );
      wrapped.name = err.name;
      return wrapped;
    }
    return err;
  }

  if (typeof err === "object" && err !== null) {
    const maybeErr = err as { name?: unknown; message?: unknown };
    const name = typeof maybeErr.name === "string" ? maybeErr.name : "Error";
    const msg =
      typeof maybeErr.message === "string" ? maybeErr.message : fallbackContext;
    const error = new Error(
      name === "NotAllowedError" || name === "PermissionDeniedError"
        ? `Microphone permission denied: ${msg}`
        : msg,
    );
    error.name = name;
    return error;
  }

  return new Error(`${fallbackContext}: ${String(err)}`);
}

function extractMonoFloat32(buffer: AudioBufferLike): Float32Array {
  const channels = buffer.numberOfChannels ?? 1;
  if (channels <= 1) {
    return buffer.getChannelData(0);
  }

  const length = buffer.length;
  const mono = new Float32Array(length);
  for (let ch = 0; ch < channels; ch += 1) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < length; i += 1) {
      mono[i] += data[i];
    }
  }
  const scale = 1 / channels;
  for (let i = 0; i < length; i += 1) {
    mono[i] *= scale;
  }
  return mono;
}

/* --------------------------------------------------------------------------
   PcmAudioPlayer — Gapless 16kHz PCM Streaming Playback & Instant Flush
   -------------------------------------------------------------------------- */

export interface PcmAudioPlayerOptions {
  /** Injectable AudioContext instance (e.g. lightweight mock in Vitest). */
  audioContext?: AudioContext | AudioContextLike;
  /** Optional lazy factory used if no `audioContext` instance was provided. */
  createAudioContext?: () => AudioContext | AudioContextLike;
  /** Expected PCM sample rate in Hz. Defaults to `PCM_SAMPLE_RATE` (16000). */
  sampleRate?: number;
  /** Optional callback fired whenever `isPlaying` flips between `true` and `false`. */
  onPlayingChange?: (isPlaying: boolean) => void;
  /** Optional error callback for AudioContext initialization or scheduling failures. */
  onError?: (error: Error) => void;
}

export class PcmAudioPlayer {
  private audioContext: AudioContextLike | null;
  private readonly createAudioContext?: () => AudioContext | AudioContextLike;
  private readonly sampleRate: number;
  private readonly onError?: (error: Error) => void;
  private readonly playingListeners = new Set<(isPlaying: boolean) => void>();

  private readonly activeSources = new Set<AudioBufferSourceNodeLike>();
  private nextScheduledTime = 0;
  private playing = false;
  private disposed = false;

  constructor(options: PcmAudioPlayerOptions = {}) {
    this.audioContext = options.audioContext
      ? toAudioContextLike(options.audioContext)
      : null;
    this.createAudioContext = options.createAudioContext;
    this.sampleRate =
      options.sampleRate && options.sampleRate > 0
        ? options.sampleRate
        : PCM_SAMPLE_RATE;
    this.onError = options.onError;
    if (options.onPlayingChange) {
      this.playingListeners.add(options.onPlayingChange);
    }
  }

  public get isPlaying(): boolean {
    return this.playing;
  }

  public get activeSourceCount(): number {
    return this.activeSources.size;
  }

  public get nextStartTime(): number {
    return this.nextScheduledTime;
  }

  public onPlayingChange(
    listener: (isPlaying: boolean) => void,
  ): AudioUnsubscribe {
    this.playingListeners.add(listener);
    return () => {
      this.playingListeners.delete(listener);
    };
  }

  /**
   * Ensures the AudioContext exists and attempts to resume it if suspended
   * (useful inside click/PTT user gestures to satisfy browser autoplay policy).
   */
  public async resume(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const ctx = this.ensureAudioContext();
    if (!ctx || ctx.state !== "suspended" || typeof ctx.resume !== "function") {
      return;
    }
    try {
      await ctx.resume();
    } catch (err) {
      this.reportError(err, "Failed to resume AudioContext");
    }
  }

  /**
   * Decodes a 16kHz s16le Mono PCM chunk and schedules it seamlessly on the
   * Web Audio timeline at `Math.max(ctx.currentTime, nextScheduledTime)`.
   */
  public enqueuePcm16k(chunk: ArrayBuffer | Uint8Array): boolean {
    if (this.disposed) {
      return false;
    }

    const samples = pcm16LeToFloat32(chunk);
    if (samples.length === 0) {
      return false;
    }

    const ctx = this.ensureAudioContext();
    if (!ctx) {
      return false;
    }

    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      void Promise.resolve(ctx.resume()).catch((err) => {
        this.reportError(err, "Failed to resume suspended AudioContext");
      });
    }

    let buffer: AudioBufferLike;
    let source: AudioBufferSourceNodeLike;
    try {
      buffer = ctx.createBuffer(PCM_CHANNELS, samples.length, this.sampleRate);
      if (typeof buffer.copyToChannel === "function") {
        buffer.copyToChannel(samples, 0);
      } else {
        buffer.getChannelData(0).set(samples);
      }

      source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
    } catch (err) {
      this.reportError(err, "Failed to create Web Audio buffer/source");
      return false;
    }

    const startTime = Math.max(ctx.currentTime, this.nextScheduledTime);
    const duration = samples.length / this.sampleRate;
    this.nextScheduledTime = startTime + duration;

    source.onended = () => {
      if (!this.activeSources.delete(source)) {
        return;
      }
      source.onended = null;
      try {
        source.disconnect();
      } catch {
        // Ignore already-disconnected node errors.
      }
      if (this.activeSources.size === 0) {
        this.setPlaying(false);
      }
    };

    this.activeSources.add(source);
    try {
      source.start(startTime);
    } catch (err) {
      this.activeSources.delete(source);
      source.onended = null;
      try {
        source.disconnect();
      } catch {
        // Ignore cleanup errors.
      }
      this.reportError(err, "Failed to start Web Audio buffer source");
      if (this.activeSources.size === 0) {
        this.setPlaying(false);
      }
      return false;
    }

    if (this.activeSources.size > 0) {
      this.setPlaying(true);
    }
    return true;
  }

  /**
   * Synchronously stops and disconnects every active or scheduled source node,
   * clears the active set, resets the scheduling cursor to 0, and transitions
   * `isPlaying` to `false` (< 10ms instant local silence for Barge-in).
   */
  public flushAndStop(): void {
    const sources = Array.from(this.activeSources);
    this.activeSources.clear();
    this.nextScheduledTime = 0;

    for (const source of sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Ignore InvalidStateError if the source already ended/stopped.
      }
      try {
        source.disconnect();
      } catch {
        // Ignore disconnect errors on already-detached nodes.
      }
    }

    this.setPlaying(false);
  }

  /**
   * Immediately flushes all queued audio and closes the underlying AudioContext.
   */
  public dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.flushAndStop();
    this.playingListeners.clear();

    const ctx = this.audioContext;
    this.audioContext = null;
    if (ctx && ctx.state !== "closed" && typeof ctx.close === "function") {
      void Promise.resolve(ctx.close()).catch(() => {
        // Ignore close errors during disposal.
      });
    }
  }

  private ensureAudioContext(): AudioContextLike | null {
    if (this.audioContext) {
      return this.audioContext;
    }

    if (this.createAudioContext) {
      try {
        this.audioContext = toAudioContextLike(this.createAudioContext());
        return this.audioContext;
      } catch (err) {
        this.reportError(err, "Failed to create AudioContext via factory");
        return null;
      }
    }

    const created = createDefaultAudioContext(this.sampleRate);
    if (!created) {
      this.reportError(
        new Error("Web Audio API (AudioContext) is unavailable in this environment."),
        "AudioContext unavailable",
      );
      return null;
    }

    this.audioContext = created;
    return this.audioContext;
  }

  private setPlaying(next: boolean): void {
    if (this.playing === next) {
      return;
    }
    this.playing = next;
    for (const listener of this.playingListeners) {
      try {
        listener(next);
      } catch (err) {
        console.warn("[PcmAudioPlayer] onPlayingChange listener failed:", err);
      }
    }
  }

  private reportError(err: unknown, context: string): void {
    const normalized = normalizeAudioError(err, context);
    if (this.onError) {
      this.onError(normalized);
    } else {
      console.warn(`[PcmAudioPlayer] ${normalized.message}`);
    }
  }
}

/* --------------------------------------------------------------------------
   PcmMicRecorder — 16kHz s16le Mono PCM Capture in Exact 640B (20ms) Chunks
   -------------------------------------------------------------------------- */

export interface PcmMicRecorderOptions {
  /** Invoked for each exact `chunkBytes` (default 640B = 20ms) 16kHz PCM chunk. */
  onChunk: (chunk: Uint8Array) => void;
  /** Invoked if `mediaDevices` is unavailable, permission is denied, or capture fails. */
  onError?: (error: Error) => void;
  /** Invoked whenever recording state changes (`true` on start, `false` on stop). */
  onRecordingChange?: (isRecording: boolean) => void;
  /** Output chunk byte length. Defaults to `PCM_20MS_BYTES` (640B). */
  chunkBytes?: number;
  /** Target output PCM sample rate in Hz. Defaults to `PCM_SAMPLE_RATE` (16000). */
  targetSampleRate?: number;
  /** Capture processor buffer size (power of 2). Defaults to 2048. */
  processorBufferSize?: number;
  /**
   * When stopping, zero-pad any non-empty buffered tail (< `chunkBytes`) to a full
   * `chunkBytes` frame and emit it before clearing buffers. Defaults to `true`.
   */
  flushRemainderOnStop?: boolean;
  /** Injectable `navigator.mediaDevices` implementation (pass `null` to simulate unavailability). */
  mediaDevices?: MediaDevicesLike | null;
  /** Injectable pre-created AudioContext (caller retains ownership; not closed by `stop()`). */
  audioContext?: AudioContext | AudioContextLike;
  /** Injectable factory creating a fresh AudioContext per `start()` (closed by `stop()`). */
  createAudioContext?: () => AudioContext | AudioContextLike;
}

export class PcmMicRecorder {
  private readonly onChunk: (chunk: Uint8Array) => void;
  private readonly onError?: (error: Error) => void;
  private readonly onRecordingChange?: (isRecording: boolean) => void;
  private readonly chunkBytes: number;
  private readonly targetSampleRate: number;
  private readonly processorBufferSize: number;
  private readonly flushRemainderOnStop: boolean;
  private readonly injectedMediaDevices?: MediaDevicesLike | null;
  private readonly injectedAudioContext?: AudioContextLike;
  private readonly createAudioContext?: () => AudioContext | AudioContextLike;

  private sessionSeq = 0;
  private starting = false;
  private recording = false;
  private stopping = false;

  private mediaStream: MediaStreamLike | null = null;
  private activeAudioContext: AudioContextLike | null = null;
  private ownsActiveAudioContext = false;
  private sourceNode: AudioNodeLike | null = null;
  private processorNode: ScriptProcessorNodeLike | null = null;
  private muteGainNode: GainNodeLike | null = null;
  private pendingBytes: Uint8Array = new Uint8Array(0);

  constructor(options: PcmMicRecorderOptions) {
    this.onChunk = options.onChunk;
    this.onError = options.onError;
    this.onRecordingChange = options.onRecordingChange;
    this.chunkBytes =
      options.chunkBytes &&
      Number.isInteger(options.chunkBytes) &&
      options.chunkBytes > 0 &&
      options.chunkBytes % PCM_BYTES_PER_SAMPLE === 0
        ? options.chunkBytes
        : PCM_20MS_BYTES;
    this.targetSampleRate =
      options.targetSampleRate && options.targetSampleRate > 0
        ? options.targetSampleRate
        : PCM_SAMPLE_RATE;
    this.processorBufferSize =
      options.processorBufferSize && options.processorBufferSize > 0
        ? options.processorBufferSize
        : DEFAULT_MIC_PROCESSOR_BUFFER_SIZE;
    this.flushRemainderOnStop = options.flushRemainderOnStop ?? true;
    this.injectedMediaDevices = options.mediaDevices;
    this.injectedAudioContext = options.audioContext
      ? toAudioContextLike(options.audioContext)
      : undefined;
    this.createAudioContext = options.createAudioContext;
  }

  public get isRecording(): boolean {
    return this.recording;
  }

  /**
   * Requests microphone access, wires resampling -> 16kHz s16le Mono PCM -> 640B
   * chunking, and starts emitting frames to `onChunk`.
   *
   * Degrades gracefully (invoking `onError` and returning `false`) if
   * `navigator.mediaDevices` is unavailable or permission is denied.
   */
  public async start(): Promise<boolean> {
    if (this.recording) {
      return true;
    }
    if (this.starting) {
      return false;
    }

    const mediaDevices = this.resolveMediaDevices();
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
      this.reportError(
        new Error(
          "Microphone capture unavailable: navigator.mediaDevices.getUserMedia is not supported in this environment.",
        ),
        "Microphone unavailable",
      );
      return false;
    }

    const mySession = ++this.sessionSeq;
    this.starting = true;

    let stream: MediaStreamLike;
    try {
      stream = await mediaDevices.getUserMedia({
        audio: {
          channelCount: PCM_CHANNELS,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
    } catch (err) {
      if (mySession === this.sessionSeq) {
        this.starting = false;
      }
      this.reportError(err, "Failed to access microphone");
      return false;
    }

    if (mySession !== this.sessionSeq) {
      this.stopStreamTracks(stream);
      return false;
    }

    let ctx: AudioContextLike | null = null;
    let ownsContext = false;
    if (this.injectedAudioContext) {
      ctx = this.injectedAudioContext;
      ownsContext = false;
    } else if (this.createAudioContext) {
      try {
        ctx = toAudioContextLike(this.createAudioContext());
        ownsContext = true;
      } catch (err) {
        this.stopStreamTracks(stream);
        this.starting = false;
        this.reportError(err, "Failed to create AudioContext for microphone capture");
        return false;
      }
    } else {
      ctx = createDefaultAudioContext(this.targetSampleRate);
      ownsContext = true;
    }

    if (!ctx) {
      this.stopStreamTracks(stream);
      this.starting = false;
      this.reportError(
        new Error("Web Audio API (AudioContext) is unavailable for microphone capture."),
        "AudioContext unavailable",
      );
      return false;
    }

    if (
      typeof ctx.createMediaStreamSource !== "function" ||
      typeof ctx.createScriptProcessor !== "function"
    ) {
      this.stopStreamTracks(stream);
      this.closeOwnedContext(ctx, ownsContext);
      this.starting = false;
      this.reportError(
        new Error(
          "Web Audio API does not support MediaStream capture nodes in this environment.",
        ),
        "Unsupported Web Audio capture",
      );
      return false;
    }

    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      try {
        await ctx.resume();
      } catch (err) {
        this.stopStreamTracks(stream);
        this.closeOwnedContext(ctx, ownsContext);
        if (mySession === this.sessionSeq) {
          this.starting = false;
        }
        this.reportError(err, "Failed to resume microphone AudioContext");
        return false;
      }
    }

    if (mySession !== this.sessionSeq) {
      this.stopStreamTracks(stream);
      this.closeOwnedContext(ctx, ownsContext);
      return false;
    }

    try {
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(
        this.processorBufferSize,
        PCM_CHANNELS,
        PCM_CHANNELS,
      );

      this.mediaStream = stream;
      this.activeAudioContext = ctx;
      this.ownsActiveAudioContext = ownsContext;
      this.sourceNode = source;
      this.processorNode = processor;
      this.pendingBytes = new Uint8Array(0);

      processor.onaudioprocess = (event: AudioProcessingEventLike) => {
        if (!this.recording || mySession !== this.sessionSeq) {
          return;
        }
        const inputBuffer = event.inputBuffer;
        const mono = extractMonoFloat32(inputBuffer);
        const inputRate =
          Number.isFinite(inputBuffer.sampleRate) && inputBuffer.sampleRate > 0
            ? inputBuffer.sampleRate
            : ctx.sampleRate;
        this.ingestFloat32(mono, inputRate);
      };

      source.connect(processor);
      if (typeof ctx.createGain === "function") {
        const muteGain = ctx.createGain();
        muteGain.gain.value = 0;
        this.muteGainNode = muteGain;
        processor.connect(muteGain);
        muteGain.connect(ctx.destination);
      } else {
        processor.connect(ctx.destination);
      }

      this.starting = false;
      this.setRecording(true);
      return true;
    } catch (err) {
      this.starting = false;
      this.cleanupResources();
      this.stopStreamTracks(stream);
      this.closeOwnedContext(ctx, ownsContext);
      this.reportError(err, "Failed to initialize microphone audio graph");
      return false;
    }
  }

  /**
   * Stops microphone capture, releases all Web Audio nodes and MediaStream tracks,
   * optionally emits a zero-padded final `chunkBytes` frame if buffered samples remain,
   * and transitions `isRecording` to `false`.
   */
  public stop(): void {
    if (this.stopping) {
      return;
    }
    this.stopping = true;

    try {
      this.sessionSeq += 1;
      this.starting = false;

      const wasRecording = this.recording;
      const remainder = this.pendingBytes;
      this.pendingBytes = new Uint8Array(0);

      this.cleanupResources();

      if (wasRecording && this.flushRemainderOnStop && remainder.byteLength > 0) {
        const padded = new Uint8Array(this.chunkBytes);
        padded.set(remainder.subarray(0, this.chunkBytes), 0);
        this.onChunk(padded);
      }

      this.setRecording(false);
    } finally {
      this.stopping = false;
    }
  }

  public dispose(): void {
    this.stop();
  }

  private ingestFloat32(samples: Float32Array, inputSampleRate: number): void {
    if (samples.length === 0) {
      return;
    }

    const resampled = resampleLinear(
      samples,
      inputSampleRate,
      this.targetSampleRate,
    );
    if (resampled.length === 0) {
      return;
    }

    const incoming = float32ToPcm16Le(resampled);
    if (incoming.byteLength === 0) {
      return;
    }

    let combined: Uint8Array;
    if (this.pendingBytes.byteLength === 0) {
      combined = incoming;
    } else {
      combined = new Uint8Array(this.pendingBytes.byteLength + incoming.byteLength);
      combined.set(this.pendingBytes, 0);
      combined.set(incoming, this.pendingBytes.byteLength);
    }

    const chunks: Uint8Array[] = [];
    let offset = 0;
    while (offset + this.chunkBytes <= combined.byteLength) {
      chunks.push(combined.slice(offset, offset + this.chunkBytes));
      offset += this.chunkBytes;
    }

    this.pendingBytes =
      offset < combined.byteLength ? combined.slice(offset) : new Uint8Array(0);

    for (const chunk of chunks) {
      if (!this.recording) {
        break;
      }
      this.onChunk(chunk);
    }
  }

  private resolveMediaDevices(): MediaDevicesLike | null {
    if (this.injectedMediaDevices !== undefined) {
      return this.injectedMediaDevices;
    }
    if (typeof navigator !== "undefined" && navigator.mediaDevices) {
      return navigator.mediaDevices;
    }
    return null;
  }

  private cleanupResources(): void {
    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      try {
        this.processorNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      this.processorNode = null;
    }

    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      this.sourceNode = null;
    }

    if (this.muteGainNode) {
      try {
        this.muteGainNode.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
      this.muteGainNode = null;
    }

    if (this.mediaStream) {
      this.stopStreamTracks(this.mediaStream);
      this.mediaStream = null;
    }

    const ctx = this.activeAudioContext;
    const ownsCtx = this.ownsActiveAudioContext;
    this.activeAudioContext = null;
    this.ownsActiveAudioContext = false;
    if (ctx) {
      this.closeOwnedContext(ctx, ownsCtx);
    }
  }

  private stopStreamTracks(stream: MediaStreamLike): void {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore track stop errors.
      }
    }
  }

  private closeOwnedContext(ctx: AudioContextLike, ownsContext: boolean): void {
    if (ownsContext && ctx.state !== "closed" && typeof ctx.close === "function") {
      void Promise.resolve(ctx.close()).catch(() => {
        // Ignore AudioContext close errors.
      });
    }
  }

  private setRecording(next: boolean): void {
    if (this.recording === next) {
      return;
    }
    this.recording = next;
    try {
      this.onRecordingChange?.(next);
    } catch (err) {
      console.warn("[PcmMicRecorder] onRecordingChange listener failed:", err);
    }
  }

  private reportError(err: unknown, context: string): void {
    const normalized = normalizeAudioError(err, context);
    if (this.onError) {
      this.onError(normalized);
    } else {
      console.warn(`[PcmMicRecorder] ${normalized.message}`);
    }
  }
}
