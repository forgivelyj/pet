import { describe, expect, it, vi } from "vitest";
import {
  PCM_20MS_BYTES,
  PCM_20MS_SAMPLES,
  PCM_60MS_BYTES,
  PCM_BYTES_PER_SAMPLE,
  PCM_CHANNELS,
  PCM_SAMPLE_RATE,
  PcmAudioPlayer,
  PcmMicRecorder,
  computePcm16Rms,
  float32ToPcm16Le,
  generateSyntheticTestSpeechPcm,
  pcm16LeToFloat32,
  resampleLinear,
  slicePcmIntoFrames,
  type AudioBufferLike,
  type AudioBufferSourceNodeLike,
  type AudioContextLike,
  type AudioNodeLike,
  type GainNodeLike,
  type MediaDevicesLike,
  type MediaStreamLike,
  type MediaStreamTrackLike,
  type PcmAudioPlayerOptions,
  type PcmMicRecorderOptions,
  type ScriptProcessorNodeLike,
} from "../ws/audio";

/* --------------------------------------------------------------------------
   Lightweight Deterministic Mock Web Audio & MediaDevices Harness
   -------------------------------------------------------------------------- */

class MockAudioBuffer implements AudioBufferLike {
  public readonly numberOfChannels: number;
  public readonly length: number;
  public readonly sampleRate: number;
  public readonly duration: number;
  private readonly channels: Float32Array[];

  constructor(
    numberOfChannels: number,
    length: number,
    sampleRate: number,
    options: { omitCopyToChannel?: boolean } = {},
  ) {
    this.numberOfChannels = numberOfChannels;
    this.length = length;
    this.sampleRate = sampleRate;
    this.duration = length / sampleRate;
    this.channels = Array.from(
      { length: numberOfChannels },
      () => new Float32Array(length),
    );
    if (options.omitCopyToChannel) {
      this.copyToChannel = undefined;
    }
  }

  public getChannelData(channel: number): Float32Array {
    const buf = this.channels[channel];
    if (!buf) {
      throw new RangeError(`Channel ${channel} out of range`);
    }
    return buf;
  }

  public copyToChannel?: (source: Float32Array, channelNumber: number) => void =
    (source: Float32Array, channelNumber: number) => {
      this.getChannelData(channelNumber).set(source);
    };
}

class MockAudioBufferSourceNode implements AudioBufferSourceNodeLike {
  public buffer: AudioBufferLike | null = null;
  public onended: ((ev: Event) => unknown) | (() => unknown) | null = null;

  public readonly connect = vi.fn((_destination: unknown) => undefined);
  public readonly disconnect = vi.fn(() => undefined);
  public readonly start = vi.fn((when?: number) => {
    this.startedAt = when ?? 0;
  });
  public readonly stop = vi.fn((_when?: number) => {
    this.stopped = true;
  });

  public startedAt: number | null = null;
  public stopped = false;

  public triggerEnded(): void {
    const handler = this.onended;
    if (handler) {
      (handler as () => void)();
    }
  }
}

class MockAudioNode implements AudioNodeLike {
  public readonly connect = vi.fn((_destination: unknown) => undefined);
  public readonly disconnect = vi.fn(() => undefined);
}

class MockGainNode extends MockAudioNode implements GainNodeLike {
  public readonly gain = { value: 1 };
}

class MockScriptProcessorNode
  extends MockAudioNode
  implements ScriptProcessorNodeLike
{
  public onaudioprocess: ScriptProcessorNodeLike["onaudioprocess"] = null;
  public readonly bufferSize: number;

  constructor(bufferSize: number) {
    super();
    this.bufferSize = bufferSize;
  }

  public emitSamples(
    samples: Float32Array,
    sampleRate: number,
    extraChannels?: Float32Array[],
  ): void {
    const allChannels = extraChannels ? [samples, ...extraChannels] : [samples];
    const inputBuffer = new MockAudioBuffer(
      allChannels.length,
      samples.length,
      sampleRate,
    );
    allChannels.forEach((ch, idx) => inputBuffer.getChannelData(idx).set(ch));
    const handler = this.onaudioprocess as
      | ((ev: { inputBuffer: AudioBufferLike }) => void)
      | null;
    handler?.({ inputBuffer });
  }
}

class MockAudioContext implements AudioContextLike {
  public currentTime = 0;
  public sampleRate: number;
  public state: AudioContextState | string = "running";
  public readonly destination = { id: "mock-destination" };

  public readonly createdBuffers: MockAudioBuffer[] = [];
  public readonly createdSources: MockAudioBufferSourceNode[] = [];
  public readonly mediaStreamSources: MockAudioNode[] = [];
  public readonly scriptProcessors: MockScriptProcessorNode[] = [];
  public readonly gainNodes: MockGainNode[] = [];

  public readonly resume = vi.fn(async () => {
    this.state = "running";
  });

  public readonly close = vi.fn(async () => {
    this.state = "closed";
  });

  private readonly omitCopyToChannel: boolean;

  constructor(
    options: {
      sampleRate?: number;
      currentTime?: number;
      state?: AudioContextState | string;
      omitCopyToChannel?: boolean;
    } = {},
  ) {
    this.sampleRate = options.sampleRate ?? 48000;
    this.currentTime = options.currentTime ?? 0;
    this.state = options.state ?? "running";
    this.omitCopyToChannel = options.omitCopyToChannel ?? false;
  }

  public createBuffer(
    numberOfChannels: number,
    length: number,
    sampleRate: number,
  ): AudioBufferLike {
    const buf = new MockAudioBuffer(numberOfChannels, length, sampleRate, {
      omitCopyToChannel: this.omitCopyToChannel,
    });
    this.createdBuffers.push(buf);
    return buf;
  }

  public createBufferSource(): AudioBufferSourceNodeLike {
    const src = new MockAudioBufferSourceNode();
    this.createdSources.push(src);
    return src;
  }

  public createMediaStreamSource(_stream: MediaStreamLike): AudioNodeLike {
    const node = new MockAudioNode();
    this.mediaStreamSources.push(node);
    return node;
  }

  public createScriptProcessor(
    bufferSize = 2048,
    _inputChannels = 1,
    _outputChannels = 1,
  ): ScriptProcessorNodeLike {
    const proc = new MockScriptProcessorNode(bufferSize);
    this.scriptProcessors.push(proc);
    return proc;
  }

  public createGain(): GainNodeLike {
    const gain = new MockGainNode();
    this.gainNodes.push(gain);
    return gain;
  }
}

function createSineWave(
  sampleCount: number,
  sampleRate: number,
  frequencyHz: number,
  amplitude = 0.5,
): Float32Array {
  const samples = new Float32Array(sampleCount);
  const angular = (2 * Math.PI * frequencyHz) / sampleRate;
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = amplitude * Math.sin(angular * i);
  }
  return samples;
}

/* --------------------------------------------------------------------------
   1. Protocol Audio Constants & Type Assignability
   -------------------------------------------------------------------------- */

describe("PCM audio constants & DOM type compatibility", () => {
  it("exports authoritative 16kHz s16le Mono PCM baseline constants", () => {
    expect(PCM_SAMPLE_RATE).toBe(16000);
    expect(PCM_CHANNELS).toBe(1);
    expect(PCM_BYTES_PER_SAMPLE).toBe(2);
    expect(PCM_20MS_SAMPLES).toBe(320);
    expect(PCM_20MS_BYTES).toBe(640);
    expect(PCM_60MS_BYTES).toBe(1920);
  });

  it("allows native browser AudioContext in options without type casts", () => {
    const acceptPlayerOpts = (ctx: AudioContext): PcmAudioPlayerOptions => ({
      audioContext: ctx,
    });
    const acceptRecorderOpts = (ctx: AudioContext): PcmMicRecorderOptions => ({
      onChunk: () => undefined,
      audioContext: ctx,
    });
    expect(typeof acceptPlayerOpts).toBe("function");
    expect(typeof acceptRecorderOpts).toBe("function");
  });
});

/* --------------------------------------------------------------------------
   2. Pure DSP Helpers: pcm16LeToFloat32 / float32ToPcm16Le
   -------------------------------------------------------------------------- */

describe("pcm16LeToFloat32 & float32ToPcm16Le", () => {
  it("round-trips Int16 boundary & interior values bit-exactly in little-endian order", () => {
    const int16Values = [-32768, -16384, -1234, -1, 0, 1, 1234, 16383, 32767];
    const raw = new Uint8Array(int16Values.length * 2);
    const view = new DataView(raw.buffer);
    int16Values.forEach((v, idx) => view.setInt16(idx * 2, v, true));

    // Spot-check exact little-endian byte encoding for -32768 and 32767
    expect(raw[0]).toBe(0x00);
    expect(raw[1]).toBe(0x80);
    expect(raw[raw.length - 2]).toBe(0xff);
    expect(raw[raw.length - 1]).toBe(0x7f);

    const floats = pcm16LeToFloat32(raw);
    expect(floats.length).toBe(int16Values.length);
    expect(floats[0]).toBe(-1);
    expect(floats[4]).toBe(0);
    expect(floats[floats.length - 1]).toBe(1);

    const roundTripped = float32ToPcm16Le(floats);
    expect(roundTripped).toEqual(raw);

    // Also accepts ArrayBuffer directly
    const fromArrayBuffer = pcm16LeToFloat32(raw.buffer);
    expect(Array.from(fromArrayBuffer)).toEqual(Array.from(floats));
  });

  it("round-trips Float32 signals within 16-bit quantization tolerance", () => {
    const original = createSineWave(PCM_20MS_SAMPLES, PCM_SAMPLE_RATE, 440, 0.8);
    const pcm = float32ToPcm16Le(original);
    expect(pcm.byteLength).toBe(PCM_20MS_BYTES);

    const decoded = pcm16LeToFloat32(pcm);
    expect(decoded.length).toBe(original.length);

    let maxDiff = 0;
    for (let i = 0; i < original.length; i += 1) {
      maxDiff = Math.max(maxDiff, Math.abs(decoded[i] - original[i]));
    }
    expect(maxDiff).toBeLessThanOrEqual(1 / 32767 + 1e-6);
  });

  it("clamps out-of-range Float32 values and maps NaN safely to 0", () => {
    const input = new Float32Array([
      2.5,
      1.0001,
      1.0,
      -1.0,
      -1.0001,
      -99.0,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
    ]);
    const bytes = float32ToPcm16Le(input);
    const view = new DataView(bytes.buffer);

    expect(view.getInt16(0, true)).toBe(32767);
    expect(view.getInt16(2, true)).toBe(32767);
    expect(view.getInt16(4, true)).toBe(32767);
    expect(view.getInt16(6, true)).toBe(-32768);
    expect(view.getInt16(8, true)).toBe(-32768);
    expect(view.getInt16(10, true)).toBe(-32768);
    expect(view.getInt16(12, true)).toBe(32767);
    expect(view.getInt16(14, true)).toBe(-32768);
    expect(view.getInt16(16, true)).toBe(0);
  });

  it("safely handles unaligned byteOffset and ignores trailing odd byte", () => {
    // Backing buffer with 1-byte prefix so view.byteOffset === 1 (unaligned for Int16Array!)
    const backing = new Uint8Array(8);
    const view = new DataView(backing.buffer);
    backing[0] = 0xaa; // sentinel prefix byte
    view.setInt16(1, 16384, true); // sample 0 at odd offset 1
    view.setInt16(3, -16384, true); // sample 1 at odd offset 3
    backing[5] = 0x7f; // lone odd trailing byte (incomplete sample)

    const oddView = backing.subarray(1, 6); // byteOffset = 1, byteLength = 5
    expect(oddView.byteOffset).toBe(1);
    expect(oddView.byteLength).toBe(5);

    const decoded = pcm16LeToFloat32(oddView);
    expect(decoded.length).toBe(2);
    expect(decoded[0]).toBeCloseTo(16384 / 32767, 5);
    expect(decoded[1]).toBeCloseTo(-16384 / 32768, 5);

    // Single trailing byte or empty input returns empty Float32Array
    expect(pcm16LeToFloat32(new Uint8Array([0x55])).length).toBe(0);
    expect(pcm16LeToFloat32(new Uint8Array(0)).length).toBe(0);
    expect(float32ToPcm16Le(new Float32Array(0)).byteLength).toBe(0);
  });
});

/* --------------------------------------------------------------------------
   3. Pure DSP Helpers: resampleLinear
   -------------------------------------------------------------------------- */

describe("resampleLinear", () => {
  it("resamples 48kHz -> 16kHz with exact 3:1 length and high sine accuracy", () => {
    const input = createSineWave(4800, 48000, 440, 0.75); // 100ms at 48kHz
    const output = resampleLinear(input, 48000, 16000);
    expect(output.length).toBe(1600); // 100ms at 16kHz

    const expected = createSineWave(1600, 16000, 440, 0.75);
    let maxError = 0;
    for (let i = 0; i < output.length; i += 1) {
      maxError = Math.max(maxError, Math.abs(output[i] - expected[i]));
    }
    expect(maxError).toBeLessThan(1e-5);
  });

  it("resamples 44.1kHz -> 16kHz with accurate length and low interpolation error", () => {
    const input = createSineWave(4410, 44100, 440, 0.6); // 100ms at 44.1kHz
    const output = resampleLinear(input, 44100, 16000);
    expect(output.length).toBe(1600); // 100ms at 16kHz

    const expected = createSineWave(1600, 16000, 440, 0.6);
    let maxError = 0;
    let sumSqError = 0;
    for (let i = 0; i < output.length; i += 1) {
      const err = Math.abs(output[i] - expected[i]);
      maxError = Math.max(maxError, err);
      sumSqError += err * err;
    }
    const rmse = Math.sqrt(sumSqError / output.length);
    expect(maxError).toBeLessThan(0.01);
    expect(rmse).toBeLessThan(0.002);
  });

  it("handles identical rates (independent copy), upsampling, empty input, and invalid rates", () => {
    const input = new Float32Array([0.1, 0.5, -0.5, 0.9]);
    const same = resampleLinear(input, 16000, 16000);
    expect(Array.from(same)).toEqual(Array.from(input));
    input[0] = -1;
    expect(same[0]).toBeCloseTo(0.1, 6);

    const upsampled = resampleLinear(new Float32Array([0, 1]), 16000, 32000);
    expect(upsampled.length).toBe(4);
    expect(upsampled[0]).toBeCloseTo(0, 5);
    expect(upsampled[1]).toBeCloseTo(0.5, 5);
    expect(upsampled[2]).toBeCloseTo(1, 5);

    expect(resampleLinear(new Float32Array(0), 48000, 16000).length).toBe(0);
    expect(() => resampleLinear(input, 0, 16000)).toThrow(RangeError);
    expect(() => resampleLinear(input, 48000, -1)).toThrow(RangeError);
    expect(() => resampleLinear(input, Number.NaN, 16000)).toThrow(RangeError);
  });
});

/* --------------------------------------------------------------------------
   4. Synthetic Test Speech Generator & Frame Slicing
   -------------------------------------------------------------------------- */

describe("generateSyntheticTestSpeechPcm & computePcm16Rms", () => {
  it("generates default 320ms non-zero 16kHz PCM aligned to 640B with RMS >> 50", () => {
    const pcm = generateSyntheticTestSpeechPcm();
    expect(pcm).toBeInstanceOf(Uint8Array);
    expect(pcm.byteLength).toBe(16 * PCM_20MS_BYTES); // 10240 bytes = 320ms
    expect(pcm.byteLength % PCM_20MS_BYTES).toBe(0);

    const rms = computePcm16Rms(pcm);
    expect(rms).toBeGreaterThan(1000); // far above MockASRAdapter's 50 RMS silence floor

    // Zero buffer confirms silence RMS == 0
    expect(computePcm16Rms(new Uint8Array(PCM_60MS_BYTES))).toBe(0);
  });

  it("always aligns positive durations to exact multiples of 640B and slices cleanly", () => {
    expect(generateSyntheticTestSpeechPcm(20).byteLength).toBe(PCM_20MS_BYTES);
    expect(generateSyntheticTestSpeechPcm(60).byteLength).toBe(PCM_60MS_BYTES);
    // Non-multiple 50ms rounds up cleanly to 60ms = 3 * 640B
    const rounded = generateSyntheticTestSpeechPcm(50, 520);
    expect(rounded.byteLength).toBe(3 * PCM_20MS_BYTES);
    expect(rounded.byteLength % PCM_20MS_BYTES).toBe(0);
    expect(computePcm16Rms(rounded)).toBeGreaterThan(1000);

    expect(generateSyntheticTestSpeechPcm(0).byteLength).toBe(0);
    expect(generateSyntheticTestSpeechPcm(-100).byteLength).toBe(0);

    const frames = slicePcmIntoFrames(generateSyntheticTestSpeechPcm(320));
    expect(frames).toHaveLength(16);
    for (const frame of frames) {
      expect(frame.byteLength).toBe(PCM_20MS_BYTES);
    }

    const paddedFrames = slicePcmIntoFrames(new Uint8Array(700), PCM_20MS_BYTES, true);
    expect(paddedFrames).toHaveLength(2);
    expect(paddedFrames[0].byteLength).toBe(PCM_20MS_BYTES);
    expect(paddedFrames[1].byteLength).toBe(PCM_20MS_BYTES);
  });
});

/* --------------------------------------------------------------------------
   5. PcmAudioPlayer — Gapless Queue Scheduling & Instant Barge-in Flush
   -------------------------------------------------------------------------- */

describe("PcmAudioPlayer", () => {
  it("schedules consecutive 640B (20ms) chunks gaplessly (+0.02s each) and tracks isPlaying on onended", () => {
    const ctx = new MockAudioContext({ currentTime: 1.0, sampleRate: 48000 });
    const playingEvents: boolean[] = [];
    const player = new PcmAudioPlayer({
      audioContext: ctx,
      onPlayingChange: (playing) => playingEvents.push(playing),
    });

    const frames = slicePcmIntoFrames(generateSyntheticTestSpeechPcm(80)); // 4 x 640B
    expect(frames).toHaveLength(4);

    expect(player.isPlaying).toBe(false);
    expect(player.activeSourceCount).toBe(0);

    for (const frame of frames) {
      expect(player.enqueuePcm16k(frame)).toBe(true);
    }

    expect(player.isPlaying).toBe(true);
    expect(player.activeSourceCount).toBe(4);
    expect(playingEvents).toEqual([true]);

    expect(ctx.createdBuffers).toHaveLength(4);
    expect(ctx.createdSources).toHaveLength(4);

    // Verify exact gapless scheduling: 1.00 -> 1.02 -> 1.04 -> 1.06
    const expectedStarts = [1.0, 1.02, 1.04, 1.06];
    ctx.createdSources.forEach((src, i) => {
      expect(src.connect).toHaveBeenCalledWith(ctx.destination);
      expect(src.start).toHaveBeenCalledTimes(1);
      expect(src.startedAt).toBeCloseTo(expectedStarts[i], 6);

      const buf = ctx.createdBuffers[i];
      expect(buf.numberOfChannels).toBe(PCM_CHANNELS);
      expect(buf.length).toBe(PCM_20MS_SAMPLES);
      expect(buf.sampleRate).toBe(PCM_SAMPLE_RATE);
      expect(Array.from(buf.getChannelData(0))).toEqual(
        Array.from(pcm16LeToFloat32(frames[i])),
      );
    });
    expect(player.nextStartTime).toBeCloseTo(1.08, 6);

    // Completing sources 0, 1, 2 keeps isPlaying === true
    ctx.createdSources[0].triggerEnded();
    expect(player.activeSourceCount).toBe(3);
    expect(player.isPlaying).toBe(true);
    expect(ctx.createdSources[0].disconnect).toHaveBeenCalledTimes(1);

    ctx.createdSources[1].triggerEnded();
    ctx.createdSources[2].triggerEnded();
    expect(player.activeSourceCount).toBe(1);
    expect(player.isPlaying).toBe(true);

    // Completing final source transitions isPlaying -> false
    ctx.createdSources[3].triggerEnded();
    expect(player.activeSourceCount).toBe(0);
    expect(player.isPlaying).toBe(false);
    expect(playingEvents).toEqual([true, false]);

    // After an idle gap, next chunk catches up to ctx.currentTime
    ctx.currentTime = 5.5;
    expect(player.enqueuePcm16k(frames[0])).toBe(true);
    expect(ctx.createdSources[4].startedAt).toBeCloseTo(5.5, 6);
    expect(player.nextStartTime).toBeCloseTo(5.52, 6);
    expect(playingEvents).toEqual([true, false, true]);
  });

  it("synchronously stops & disconnects ALL scheduled sources on flushAndStop() and resets cursor", () => {
    const ctx = new MockAudioContext({ currentTime: 2.0 });
    const playingEvents: boolean[] = [];
    const player = new PcmAudioPlayer({
      audioContext: ctx,
      onPlayingChange: (playing) => playingEvents.push(playing),
    });
    const extraListener = vi.fn();
    const unsub = player.onPlayingChange(extraListener);

    const frames = slicePcmIntoFrames(generateSyntheticTestSpeechPcm(100)); // 5 x 640B
    for (const frame of frames) {
      player.enqueuePcm16k(frame);
    }

    expect(player.isPlaying).toBe(true);
    expect(player.activeSourceCount).toBe(5);
    expect(player.nextStartTime).toBeCloseTo(2.1, 6);

    // Synchronous Barge-in flush
    player.flushAndStop();

    expect(player.isPlaying).toBe(false);
    expect(player.activeSourceCount).toBe(0);
    expect(player.nextStartTime).toBe(0);
    expect(playingEvents).toEqual([true, false]);
    expect(extraListener).toHaveBeenCalledWith(true);
    expect(extraListener).toHaveBeenCalledWith(false);

    for (const src of ctx.createdSources) {
      expect(src.stop).toHaveBeenCalledTimes(1);
      expect(src.disconnect).toHaveBeenCalledTimes(1);
      expect(src.onended).toBeNull();
    }

    // Immediate next turn starts fresh at currentTime without stale offset
    ctx.currentTime = 2.05;
    unsub();
    player.enqueuePcm16k(frames[0]);
    expect(ctx.createdSources[5].startedAt).toBeCloseTo(2.05, 6);
    expect(player.activeSourceCount).toBe(1);
    expect(player.isPlaying).toBe(true);
    // Unsubscribed listener should not receive subsequent notification
    expect(extraListener).toHaveBeenCalledTimes(2);
  });

  it("resumes suspended AudioContext, supports getChannelData fallback, and cleans up on dispose()", () => {
    const ctx = new MockAudioContext({
      currentTime: 0.5,
      state: "suspended",
      omitCopyToChannel: true,
    });
    const player = new PcmAudioPlayer({ audioContext: ctx });
    const chunk = generateSyntheticTestSpeechPcm(20);

    expect(player.enqueuePcm16k(chunk)).toBe(true);
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.createdBuffers[0].getChannelData(0).length).toBe(PCM_20MS_SAMPLES);

    player.dispose();
    expect(player.isPlaying).toBe(false);
    expect(player.activeSourceCount).toBe(0);
    expect(ctx.createdSources[0].stop).toHaveBeenCalledTimes(1);
    expect(ctx.close).toHaveBeenCalledTimes(1);

    // Enqueueing after dispose is a clean no-op
    expect(player.enqueuePcm16k(chunk)).toBe(false);
  });

  it("reports a clear error and returns false if AudioContext is unavailable", () => {
    const onError = vi.fn();
    const player = new PcmAudioPlayer({ onError });
    // Node test environment has no global AudioContext
    expect(player.enqueuePcm16k(generateSyntheticTestSpeechPcm(20))).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(player.isPlaying).toBe(false);
  });

  it("ignores empty/1-byte chunks and still disconnects all sources if stop() throws during flushAndStop()", () => {
    const ctx = new MockAudioContext({ currentTime: 0.25 });
    const player = new PcmAudioPlayer({ audioContext: ctx });

    expect(player.enqueuePcm16k(new Uint8Array(0))).toBe(false);
    expect(player.enqueuePcm16k(new Uint8Array([0x01]))).toBe(false);
    expect(ctx.createdBuffers).toHaveLength(0);
    expect(player.isPlaying).toBe(false);

    const frames = slicePcmIntoFrames(generateSyntheticTestSpeechPcm(40)); // 2 x 640B
    expect(player.enqueuePcm16k(frames[0])).toBe(true);
    expect(player.enqueuePcm16k(frames[1])).toBe(true);

    // Simulate source[0] throwing InvalidStateError on stop()
    ctx.createdSources[0].stop.mockImplementationOnce(() => {
      throw new Error("InvalidStateError");
    });

    expect(() => player.flushAndStop()).not.toThrow();
    expect(player.isPlaying).toBe(false);
    expect(player.activeSourceCount).toBe(0);
    expect(player.nextStartTime).toBe(0);
    expect(ctx.createdSources[0].disconnect).toHaveBeenCalledTimes(1);
    expect(ctx.createdSources[1].stop).toHaveBeenCalledTimes(1);
    expect(ctx.createdSources[1].disconnect).toHaveBeenCalledTimes(1);
  });
});

/* --------------------------------------------------------------------------
   6. PcmMicRecorder — Capture, Resampling, Exact 640B Chunking & Cleanup
   -------------------------------------------------------------------------- */

describe("PcmMicRecorder", () => {
  it("captures 48kHz mic audio, resamples to 16kHz s16le Mono, slices exact 640B chunks, and cleans up on stop()", async () => {
    const trackStop = vi.fn();
    const fakeTrack: MediaStreamTrackLike = { stop: trackStop };
    const fakeStream: MediaStreamLike = { getTracks: () => [fakeTrack] };
    const getUserMedia = vi.fn(async () => fakeStream);
    const mediaDevices: MediaDevicesLike = { getUserMedia };

    const createdContexts: MockAudioContext[] = [];
    const chunks: Uint8Array[] = [];
    const recordingStates: boolean[] = [];

    const recorder = new PcmMicRecorder({
      onChunk: (chunk) => chunks.push(chunk),
      onRecordingChange: (state) => recordingStates.push(state),
      mediaDevices,
      createAudioContext: () => {
        const ctx = new MockAudioContext({ sampleRate: 48000, state: "suspended" });
        createdContexts.push(ctx);
        return ctx;
      },
    });

    const started = await recorder.start();
    expect(started).toBe(true);
    expect(recorder.isRecording).toBe(true);
    expect(recordingStates).toEqual([true]);

    // Verify exact required getUserMedia constraints
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });

    const ctx = createdContexts[0];
    expect(ctx.resume).toHaveBeenCalledTimes(1);
    expect(ctx.gainNodes).toHaveLength(1);
    expect(ctx.gainNodes[0].gain.value).toBe(0); // prevents speaker feedback loop

    const processor = ctx.scriptProcessors[0];
    // Push 2400 samples @ 48kHz (= 50ms -> 800 samples @ 16kHz = 1600 bytes = 2*640B + 320B remainder)
    processor.emitSamples(createSineWave(2400, 48000, 440, 0.5), 48000);
    expect(chunks).toHaveLength(2);
    expect(chunks[0].byteLength).toBe(PCM_20MS_BYTES);
    expect(chunks[1].byteLength).toBe(PCM_20MS_BYTES);
    expect(computePcm16Rms(chunks[0])).toBeGreaterThan(1000);

    // Push another 1440 samples @ 48kHz (= 30ms -> 480 samples @ 16kHz = 960 bytes)
    // Combined with 320B remainder = 1280B -> 2 exact 640B chunks, 0B remainder
    processor.emitSamples(createSineWave(1440, 48000, 440, 0.5), 48000);
    expect(chunks).toHaveLength(4);
    for (const c of chunks) {
      expect(c.byteLength).toBe(PCM_20MS_BYTES);
    }

    // Push 480 samples @ 48kHz (= 10ms -> 320B remainder) then stop() -> zero-padded 640B tail flushed
    processor.emitSamples(createSineWave(480, 48000, 440, 0.5), 48000);
    expect(chunks).toHaveLength(4);

    recorder.stop();
    expect(recorder.isRecording).toBe(false);
    expect(recordingStates).toEqual([true, false]);
    expect(chunks).toHaveLength(5);
    expect(chunks[4].byteLength).toBe(PCM_20MS_BYTES);

    // Verify zero leaks: all nodes disconnected, tracks stopped, owned AudioContext closed
    expect(processor.onaudioprocess).toBeNull();
    expect(processor.disconnect).toHaveBeenCalledTimes(1);
    expect(ctx.mediaStreamSources[0].disconnect).toHaveBeenCalledTimes(1);
    expect(ctx.gainNodes[0].disconnect).toHaveBeenCalledTimes(1);
    expect(trackStop).toHaveBeenCalledTimes(1);
    expect(ctx.close).toHaveBeenCalledTimes(1);
  });

  it("resamples 44.1kHz multi-channel buffers into exact 640B chunks across callbacks", async () => {
    const fakeStream: MediaStreamLike = { getTracks: () => [{ stop: vi.fn() }] };
    const ctx = new MockAudioContext({ sampleRate: 44100 });
    const chunks: Uint8Array[] = [];

    const recorder = new PcmMicRecorder({
      onChunk: (chunk) => chunks.push(chunk),
      flushRemainderOnStop: false,
      mediaDevices: { getUserMedia: vi.fn(async () => fakeStream) },
      audioContext: ctx,
    });

    expect(await recorder.start()).toBe(true);

    const processor = ctx.scriptProcessors[0];
    // 2048 samples @ 44.1kHz -> ~743 samples @ 16kHz = 1486 bytes -> 2 chunks + 206B remainder
    const left = createSineWave(2048, 44100, 440, 0.4);
    const right = createSineWave(2048, 44100, 440, 0.4);
    processor.emitSamples(left, 44100, [right]);
    expect(chunks).toHaveLength(2);

    // Second 2048-sample buffer: 206 + 1486 = 1692B -> +2 chunks (4 total), 412B remainder
    processor.emitSamples(left, 44100, [right]);
    expect(chunks).toHaveLength(4);
    for (const c of chunks) {
      expect(c.byteLength).toBe(PCM_20MS_BYTES);
      expect(computePcm16Rms(c)).toBeGreaterThan(1000);
    }

    recorder.stop();
    // flushRemainderOnStop: false discards 412B remainder, and caller-owned ctx is NOT closed
    expect(chunks).toHaveLength(4);
    expect(ctx.close).not.toHaveBeenCalled();
  });

  it("degrades gracefully with clear error callbacks when mediaDevices is unavailable or permission denied", async () => {
    const unavailableErrors: Error[] = [];
    const noMicRecorder = new PcmMicRecorder({
      onChunk: vi.fn(),
      onError: (err) => unavailableErrors.push(err),
      mediaDevices: null,
    });

    expect(await noMicRecorder.start()).toBe(false);
    expect(noMicRecorder.isRecording).toBe(false);
    expect(unavailableErrors).toHaveLength(1);
    expect(unavailableErrors[0].message).toMatch(/unavailable|getUserMedia/i);

    const deniedErrors: Error[] = [];
    const deniedErr = new Error("User denied microphone access");
    deniedErr.name = "NotAllowedError";
    const deniedRecorder = new PcmMicRecorder({
      onChunk: vi.fn(),
      onError: (err) => deniedErrors.push(err),
      mediaDevices: {
        getUserMedia: vi.fn(async () => {
          throw deniedErr;
        }),
      },
    });

    expect(await deniedRecorder.start()).toBe(false);
    expect(deniedRecorder.isRecording).toBe(false);
    expect(deniedErrors).toHaveLength(1);
    expect(deniedErrors[0].message).toMatch(/permission denied/i);
  });

  it("stops tracks cleanly if stop() is called while getUserMedia() is still pending", async () => {
    const trackStop = vi.fn();
    let resolveStream!: (stream: MediaStreamLike) => void;
    const pendingPromise = new Promise<MediaStreamLike>((resolve) => {
      resolveStream = resolve;
    });

    const recorder = new PcmMicRecorder({
      onChunk: vi.fn(),
      mediaDevices: { getUserMedia: () => pendingPromise },
      createAudioContext: () => new MockAudioContext({ sampleRate: 48000 }),
    });

    const startPromise = recorder.start();
    recorder.stop(); // User releases PTT before getUserMedia resolves!

    resolveStream({ getTracks: () => [{ stop: trackStop }] });
    expect(await startPromise).toBe(false);
    expect(recorder.isRecording).toBe(false);
    expect(trackStop).toHaveBeenCalledTimes(1);
  });
});
