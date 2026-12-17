import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  App,
  bindOsMonitorEvents,
  clampMenuPosition,
  computeClickThroughIgnore,
  shouldFlushOnAudioEnd,
} from "../App";
import { DebugPanel } from "../debug/DebugPanel";
import { QuickActionDock } from "../renderer/QuickActionDock";
import {
  PET_PLATFORM_EVENTS,
  listenDndChanged,
  listenSystemIdle,
  tauriBridge,
  type DndChangedPlatformPayload,
  type PlatformEventSubscriber,
  type SystemIdlePlatformPayload,
  type UnlistenFn,
} from "../platform/tauriBridge";
import {
  DEFAULT_PC_CAPABILITIES,
  DEFAULT_PET_STATE,
  PROTOCOL_VERSION,
  WS_CLOSE_CODES,
  extractStateSnapshot,
  type AbortAckFrame,
  type AudioEndFrame,
  type AudioStartFrame,
  type ErrorFrame,
  type HelloAckFrame,
  type IntentFrame,
  type PetStateSnapshot,
  type PongFrame,
  type StateSyncFrame,
  type WsConnectionStatus,
  type WsLogEntry,
} from "../types/protocol";
import {
  PCM_20MS_BYTES,
  PCM_SAMPLE_RATE,
  PcmAudioPlayer,
  generateSyntheticTestSpeechPcm,
  slicePcmIntoFrames,
  type AudioBufferLike,
  type AudioBufferSourceNodeLike,
  type AudioContextLike,
} from "../ws/audio";
import {
  MAX_ABORTED_TURN_IDS,
  PetWsClient,
  applyIntentFrame,
  applyLocalAbort,
  computeBackoffDelay,
  createInitialIntentState,
  type WebSocketCloseEventLike,
  type WebSocketLike,
  type WebSocketLikeConstructor,
  type WebSocketMessageEventLike,
} from "../ws/client";

/* --------------------------------------------------------------------------
   Deterministic Fake WebSocket Test Harness
   -------------------------------------------------------------------------- */

class FakeWebSocket implements WebSocketLike {
  public static instances: FakeWebSocket[] = [];

  public readonly url: string;
  public readyState = 0; // CONNECTING
  public binaryType: BinaryType = "blob";

  public onopen: ((ev: unknown) => void) | null = null;
  public onmessage: ((ev: WebSocketMessageEventLike) => void) | null = null;
  public onerror: ((ev: unknown) => void) | null = null;
  public onclose: ((ev: WebSocketCloseEventLike) => void) | null = null;

  public readonly sentText: string[] = [];
  public readonly sentBinary: ArrayBuffer[] = [];
  public readonly closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  public send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === "string") {
      this.sentText.push(data);
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.sentBinary.push(data.slice(0));
      return;
    }
    const viewSlice = data.buffer.slice(
      data.byteOffset,
      data.byteOffset + data.byteLength,
    ) as ArrayBuffer;
    this.sentBinary.push(viewSlice);
  }

  public close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) {
      return;
    }
    this.readyState = 3; // CLOSED
    const handler = this.onclose;
    if (handler) {
      handler({ code, reason, wasClean: code === 1000 });
    }
  }

  public simulateOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({});
  }

  public simulateJsonMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  public simulateRawMessage(data: unknown): void {
    this.onmessage?.({ data });
  }

  public simulateServerClose(code = 1006, reason = "ABNORMAL"): void {
    this.readyState = 3; // CLOSED
    this.onclose?.({ code, reason, wasClean: code === 1000 });
  }

  public getParsedSentFrames<T = Record<string, unknown>>(): T[] {
    return this.sentText.map((raw) => JSON.parse(raw) as T);
  }
}

function makeHelloAck(overrides: Partial<HelloAckFrame> = {}): HelloAckFrame {
  const state: PetStateSnapshot = {
    ...DEFAULT_PET_STATE,
    current_emotion: "idle",
    energy: 96.5,
    affinity: 54.0,
    active_device_id: "pc_main_01",
    online_devices: ["pc_main_01"],
    updated_at: 1765768800,
  };
  return {
    type: "hello_ack",
    protocol_version: PROTOCOL_VERSION,
    device_id: "pc_main_01",
    session_id: "sess_20261215_a1b2c3",
    heartbeat_interval_sec: 15,
    negotiated_audio: {
      audio_in: "pcm_16k",
      audio_out: "pcm_16k",
      sample_rate: 16000,
      channels: 1,
      sample_width_bytes: 2,
      frame_ms: 20,
    },
    state,
    ...overrides,
  };
}

function makeIntent(overrides: Partial<IntentFrame> = {}): IntentFrame {
  return {
    type: "intent",
    turn_id: "t_20261215_001",
    seq: 0,
    source_layer: "L2",
    emotion: "idle",
    action: "none",
    speech_text: "",
    is_final: false,
    aborted: false,
    ...overrides,
  };
}

/* --------------------------------------------------------------------------
   1. Incremental Intent Delta Concatenation (protocol.md §3.5)
   -------------------------------------------------------------------------- */

describe("applyIntentFrame — incremental L2 delta concatenation", () => {
  it("concatenates seq=0 thinking -> seq=1 emotion+action+delta -> seq>=2 action='none'+delta -> is_final=true", () => {
    let state = createInitialIntentState("idle");

    // seq=0: immediate thinking latency-masking frame
    const r0 = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_20261215_001",
        seq: 0,
        source_layer: "L2",
        emotion: "thinking",
        action: "none",
        speech_text: "",
        is_final: false,
      }),
    );
    expect(r0.ignored).toBe(false);
    expect(r0.shouldFlushAudio).toBe(true);
    expect(r0.triggeredAction).toBeNull();
    expect(r0.state.activeL2TurnId).toBe("t_20261215_001");
    expect(r0.state.emotion).toBe("thinking");
    expect(r0.state.actionSeq).toBe(0);
    expect(r0.state.bubbleText).toBe("");
    expect(r0.state.isStreaming).toBe(true);
    state = r0.state;

    // seq=1: parsed [emotion:happy|action:nod] + first spoken delta
    const r1 = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_20261215_001",
        seq: 1,
        source_layer: "L2",
        emotion: "happy",
        action: "nod",
        speech_text: "刚忙完这一段吗？",
        is_final: false,
      }),
    );
    expect(r1.ignored).toBe(false);
    expect(r1.shouldFlushAudio).toBe(false);
    expect(r1.triggeredAction).toBe("nod");
    expect(r1.state.emotion).toBe("happy");
    expect(r1.state.lastAction).toBe("nod");
    expect(r1.state.actionSeq).toBe(1);
    expect(r1.state.bubbleText).toBe("刚忙完这一段吗？");
    expect(r1.state.bubbleSourceLayer).toBe("L2");
    expect(r1.state.isStreaming).toBe(true);
    state = r1.state;

    // seq=2: subsequent delta chunk with action="none" must NOT re-trigger action
    const r2 = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_20261215_001",
        seq: 2,
        source_layer: "L2",
        emotion: "happy",
        action: "none",
        speech_text: "要不要喝口水",
        is_final: false,
      }),
    );
    expect(r2.triggeredAction).toBeNull();
    expect(r2.state.actionSeq).toBe(1);
    expect(r2.state.bubbleText).toBe("刚忙完这一段吗？要不要喝口水");
    state = r2.state;

    // seq=3: another delta chunk
    const r3 = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_20261215_001",
        seq: 3,
        source_layer: "L2",
        emotion: "happy",
        action: "none",
        speech_text: "歇两分钟？",
        is_final: false,
      }),
    );
    expect(r3.state.actionSeq).toBe(1);
    expect(r3.state.bubbleText).toBe("刚忙完这一段吗？要不要喝口水歇两分钟？");
    state = r3.state;

    // seq=4: turn-level terminal frame
    const r4 = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_20261215_001",
        seq: 4,
        source_layer: "L2",
        emotion: "happy",
        action: "none",
        speech_text: "",
        is_final: true,
      }),
    );
    expect(r4.ignored).toBe(false);
    expect(r4.shouldFlushAudio).toBe(false);
    expect(r4.triggeredAction).toBeNull();
    expect(r4.state.activeL2TurnId).toBeNull();
    expect(r4.state.isStreaming).toBe(false);
    expect(r4.state.lastCompletedTurnId).toBe("t_20261215_001");
    expect(r4.state.lastTurnAborted).toBe(false);
    expect(r4.state.bubbleText).toBe("刚忙完这一段吗？要不要喝口水歇两分钟？");
  });

  it("handles empty seq=1 prefix frame, tail text on is_final=true, and resets bubble on a new turn", () => {
    let state = createInitialIntentState("idle");

    state = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_1",
        seq: 0,
        emotion: "thinking",
        action: "none",
        speech_text: "",
        is_final: false,
      }),
    ).state;

    state = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_1",
        seq: 1,
        emotion: "surprised",
        action: "bounce",
        speech_text: "",
        is_final: false,
      }),
    ).state;
    expect(state.emotion).toBe("surprised");
    expect(state.actionSeq).toBe(1);
    expect(state.bubbleText).toBe("");

    state = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_1",
        seq: 2,
        emotion: "surprised",
        action: "none",
        speech_text: "原来如此！",
        is_final: true,
      }),
    ).state;
    expect(state.bubbleText).toBe("原来如此！");
    expect(state.activeL2TurnId).toBeNull();

    // Starting turn t_2 clears t_1 text, requests audio flush, and increments actionSeq for repeated action
    const rNew = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_2",
        seq: 0,
        emotion: "happy",
        action: "bounce",
        speech_text: "下一轮开始",
        is_final: false,
      }),
    );
    expect(rNew.shouldFlushAudio).toBe(true);
    expect(rNew.state.activeL2TurnId).toBe("t_2");
    expect(rNew.state.bubbleText).toBe("下一轮开始");
    expect(rNew.state.actionSeq).toBe(2);
  });
});

/* --------------------------------------------------------------------------
   2. L1-during-L2 Coexistence (protocol.md §3.5)
   -------------------------------------------------------------------------- */

describe("applyIntentFrame — L1-during-L2 coexistence", () => {
  it("keeps activeL2TurnId and bubbleText intact when L1 pet_head and shake arrive mid-L2", () => {
    let state = createInitialIntentState("idle");

    // Begin L2 stream
    state = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_l2_active",
        seq: 0,
        source_layer: "L2",
        emotion: "thinking",
        action: "none",
        speech_text: "",
        is_final: false,
      }),
    ).state;

    state = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_l2_active",
        seq: 1,
        source_layer: "L2",
        emotion: "happy",
        action: "nod",
        speech_text: "正在帮你整理",
        is_final: false,
      }),
    ).state;
    expect(state.actionSeq).toBe(1);

    // Mid-L2 L1 pet_head reflex arrives
    const rPet = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_l1_pet",
        seq: 0,
        source_layer: "L1",
        emotion: "shy",
        action: "wiggle",
        speech_text: "呼噜噜~",
        is_final: true,
      }),
    );
    expect(rPet.ignored).toBe(false);
    expect(rPet.shouldFlushAudio).toBe(false);
    expect(rPet.triggeredAction).toBe("wiggle");
    expect(rPet.state.activeL2TurnId).toBe("t_l2_active");
    expect(rPet.state.isStreaming).toBe(true);
    expect(rPet.state.emotion).toBe("shy");
    expect(rPet.state.lastAction).toBe("wiggle");
    expect(rPet.state.actionSeq).toBe(2);
    expect(rPet.state.bubbleText).toBe("正在帮你整理");
    expect(rPet.state.bubbleSourceLayer).toBe("L2");
    state = rPet.state;

    // Mid-L2 L1 shake reflex arrives
    const rShake = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_l1_shake",
        seq: 0,
        source_layer: "L1",
        emotion: "dizzy",
        action: "shake_head",
        speech_text: "急刹啦，注意安全！",
        is_final: true,
      }),
    );
    expect(rShake.shouldFlushAudio).toBe(false);
    expect(rShake.triggeredAction).toBe("shake_head");
    expect(rShake.state.activeL2TurnId).toBe("t_l2_active");
    expect(rShake.state.emotion).toBe("dizzy");
    expect(rShake.state.actionSeq).toBe(3);
    expect(rShake.state.bubbleText).toBe("正在帮你整理");
    state = rShake.state;

    // Subsequent L2 chunks continue appending cleanly without re-triggering action
    const rL2Cont = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_l2_active",
        seq: 2,
        source_layer: "L2",
        emotion: "happy",
        action: "none",
        speech_text: "今天的日程哦~",
        is_final: false,
      }),
    );
    expect(rL2Cont.shouldFlushAudio).toBe(false);
    expect(rL2Cont.triggeredAction).toBeNull();
    expect(rL2Cont.state.actionSeq).toBe(3);
    expect(rL2Cont.state.emotion).toBe("happy");
    expect(rL2Cont.state.bubbleText).toBe("正在帮你整理今天的日程哦~");
    state = rL2Cont.state;

    // Final L2 frame finishes the turn cleanly
    const rL2Final = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_l2_active",
        seq: 3,
        source_layer: "L2",
        emotion: "happy",
        action: "none",
        speech_text: "",
        is_final: true,
      }),
    );
    expect(rL2Final.state.activeL2TurnId).toBeNull();
    expect(rL2Final.state.isStreaming).toBe(false);
    expect(rL2Final.state.bubbleText).toBe("正在帮你整理今天的日程哦~");
  });

  it("displays L1 static speech only when idle and preserves bubble when L1 speech_text is empty (DND)", () => {
    let state = createInitialIntentState("idle");

    const rIdlePet = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_l1_idle",
        source_layer: "L1",
        emotion: "happy",
        action: "wiggle",
        speech_text: "呼噜噜~",
        is_final: true,
      }),
    );
    expect(rIdlePet.state.bubbleText).toBe("呼噜噜~");
    expect(rIdlePet.state.bubbleSourceLayer).toBe("L1");
    expect(rIdlePet.state.actionSeq).toBe(1);
    state = rIdlePet.state;

    // Silent DND L1 frame updates emotion/action without erasing previous bubble text
    const rSilentDnd = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_l1_dnd",
        source_layer: "L1",
        emotion: "shy",
        action: "bounce",
        speech_text: "",
        is_final: true,
      }),
    );
    expect(rSilentDnd.state.emotion).toBe("shy");
    expect(rSilentDnd.state.actionSeq).toBe(2);
    expect(rSilentDnd.state.bubbleText).toBe("呼噜噜~");
  });
});

/* --------------------------------------------------------------------------
   3. Abort Anti-Race & Stale-Frame Filtering (protocol.md §3.5 & §3.6)
   -------------------------------------------------------------------------- */

describe("applyLocalAbort & applyIntentFrame — abort anti-race and stale filtering", () => {
  it("drops stale chunks after local abort and applies late aborted=true cleanly when idle", () => {
    let state = createInitialIntentState("idle");
    state = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_abort_1",
        seq: 1,
        emotion: "happy",
        action: "nod",
        speech_text: "说了一半的",
        is_final: false,
      }),
    ).state;

    // User triggers local barge-in abort
    const localAbort = applyLocalAbort(state);
    expect(localAbort.targetTurnId).toBe("t_abort_1");
    expect(localAbort.state.activeL2TurnId).toBeNull();
    expect(localAbort.state.isStreaming).toBe(false);
    expect(localAbort.state.abortedTurnIds).toContain("t_abort_1");
    state = localAbort.state;

    // Stale in-flight delta chunk for t_abort_1 must be dropped without reopening the turn
    const rStaleDelta = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_abort_1",
        seq: 2,
        emotion: "happy",
        action: "none",
        speech_text: "残留文本",
        is_final: false,
        aborted: false,
      }),
    );
    expect(rStaleDelta.ignored).toBe(true);
    expect(rStaleDelta.state).toBe(state);
    expect(rStaleDelta.state.activeL2TurnId).toBeNull();
    expect(rStaleDelta.state.bubbleText).toBe("说了一半的");

    // Stale non-aborted final frame for t_abort_1 must also be dropped
    const rStaleFinal = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_abort_1",
        seq: 3,
        emotion: "happy",
        action: "none",
        speech_text: "尾部残留",
        is_final: true,
        aborted: false,
      }),
    );
    expect(rStaleFinal.ignored).toBe(true);
    expect(rStaleFinal.state.bubbleText).toBe("说了一半的");

    // Server terminal aborted=true frame arrives while idle -> updates emotion to listening
    const rTerminalAborted = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_abort_1",
        seq: 4,
        emotion: "listening",
        action: "none",
        speech_text: "",
        is_final: true,
        aborted: true,
      }),
    );
    expect(rTerminalAborted.ignored).toBe(false);
    expect(rTerminalAborted.shouldFlushAudio).toBe(false);
    expect(rTerminalAborted.state.activeL2TurnId).toBeNull();
    expect(rTerminalAborted.state.emotion).toBe("listening");
    expect(rTerminalAborted.state.isStreaming).toBe(false);
    expect(rTerminalAborted.state.lastCompletedTurnId).toBe("t_abort_1");
    expect(rTerminalAborted.state.lastTurnAborted).toBe(true);
    expect(rTerminalAborted.state.bubbleText).toBe("说了一半的");
  });

  it("never lets a late aborted=true frame from T1 wipe or interrupt a newer turn T2", () => {
    let state = createInitialIntentState("idle");

    // Start T1 and locally abort it
    state = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "T1",
        seq: 1,
        emotion: "happy",
        action: "nod",
        speech_text: "旧回复",
        is_final: false,
      }),
    ).state;
    state = applyLocalAbort(state).state;

    // Newer turn T2 begins streaming before T1's aborted=true arrives
    state = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "T2",
        seq: 0,
        emotion: "thinking",
        action: "none",
        speech_text: "",
        is_final: false,
      }),
    ).state;
    state = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "T2",
        seq: 1,
        emotion: "surprised",
        action: "bounce",
        speech_text: "新轮次回复",
        is_final: false,
      }),
    ).state;

    // Late aborted=true for T1 must be completely ignored
    const rLateT1Aborted = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "T1",
        seq: 2,
        emotion: "listening",
        action: "none",
        speech_text: "",
        is_final: true,
        aborted: true,
      }),
    );
    expect(rLateT1Aborted.ignored).toBe(true);
    expect(rLateT1Aborted.state.activeL2TurnId).toBe("T2");
    expect(rLateT1Aborted.state.emotion).toBe("surprised");
    expect(rLateT1Aborted.state.bubbleText).toBe("新轮次回复");
    expect(rLateT1Aborted.state.isStreaming).toBe(true);
    expect(rLateT1Aborted.state.lastTurnAborted).toBe(false);
  });

  it("handles server-initiated abort on active turn, unknown aborted frame when idle, and bounded abortedTurnIds", () => {
    let state = createInitialIntentState("idle");

    // Idle applyLocalAbort is a safe no-op
    const idleAbort = applyLocalAbort(state);
    expect(idleAbort.targetTurnId).toBeNull();
    expect(idleAbort.state).toBe(state);

    // Unknown aborted=true frame when idle is ignored and never opens a turn
    const unknownAborted = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_ghost",
        emotion: "dizzy",
        is_final: true,
        aborted: true,
      }),
    );
    expect(unknownAborted.ignored).toBe(true);
    expect(unknownAborted.state.activeL2TurnId).toBeNull();

    // Server-initiated mid-stream abort (e.g. LLM error / vehicle_ignition_off)
    state = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_server_abort",
        seq: 1,
        emotion: "happy",
        action: "nod",
        speech_text: "半句文本",
        is_final: false,
      }),
    ).state;
    const serverAborted = applyIntentFrame(
      state,
      makeIntent({
        turn_id: "t_server_abort",
        seq: 2,
        emotion: "dizzy",
        action: "none",
        speech_text: "",
        is_final: true,
        aborted: true,
      }),
    );
    expect(serverAborted.ignored).toBe(false);
    expect(serverAborted.state.activeL2TurnId).toBeNull();
    expect(serverAborted.state.isStreaming).toBe(false);
    expect(serverAborted.state.emotion).toBe("dizzy");
    expect(serverAborted.state.lastTurnAborted).toBe(true);
    expect(serverAborted.state.bubbleText).toBe("半句文本");

    // abortedTurnIds stays capped at MAX_ABORTED_TURN_IDS (32)
    let boundedState = createInitialIntentState("idle");
    for (let i = 0; i < MAX_ABORTED_TURN_IDS + 8; i += 1) {
      boundedState = applyLocalAbort(boundedState, `turn_${i}`).state;
    }
    expect(boundedState.abortedTurnIds).toHaveLength(MAX_ABORTED_TURN_IDS);
    expect(boundedState.abortedTurnIds[0]).toBe("turn_8");
    expect(boundedState.abortedTurnIds[MAX_ABORTED_TURN_IDS - 1]).toBe(
      `turn_${MAX_ABORTED_TURN_IDS + 7}`,
    );
  });
});

/* --------------------------------------------------------------------------
   4. Exponential Backoff Helper (protocol.md §3.7)
   -------------------------------------------------------------------------- */

describe("computeBackoffDelay", () => {
  it("follows 1s -> 2s -> 4s -> 8s -> 15s cap with deterministic zero jitter", () => {
    expect(computeBackoffDelay(0, 1000, 15000, 0)).toBe(1000);
    expect(computeBackoffDelay(1, 1000, 15000, 0)).toBe(2000);
    expect(computeBackoffDelay(2, 1000, 15000, 0)).toBe(4000);
    expect(computeBackoffDelay(3, 1000, 15000, 0)).toBe(8000);
    expect(computeBackoffDelay(4, 1000, 15000, 0)).toBe(15000);
    expect(computeBackoffDelay(8, 1000, 15000, 0)).toBe(15000);
    expect(computeBackoffDelay(-2, 1000, 15000, 0)).toBe(1000);
  });

  it("applies ±20% random jitter around raw backoff delay", () => {
    expect(computeBackoffDelay(1, 1000, 15000, 0.2, () => 0)).toBe(1600);
    expect(computeBackoffDelay(1, 1000, 15000, 0.2, () => 0.5)).toBe(2000);
    expect(computeBackoffDelay(1, 1000, 15000, 0.2, () => 1)).toBe(2400);
    expect(computeBackoffDelay(5, 1000, 15000, 0.2, () => 0)).toBe(12000);
    expect(computeBackoffDelay(5, 1000, 15000, 0.2, () => 1)).toBe(18000);
  });
});

/* --------------------------------------------------------------------------
   5. PetWsClient Full Lifecycle with Injected FakeWebSocket
   -------------------------------------------------------------------------- */

describe("PetWsClient — lifecycle, serialization, heartbeat, reconnect & logs", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T06:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createClient(
    overrides: ConstructorParameters<typeof PetWsClient>[0] = {},
  ): PetWsClient {
    return new PetWsClient({
      url: "ws://127.0.0.1:8765/ws/pet",
      deviceId: "pc_main_01",
      reconnectJitterRatio: 0,
      WebSocketImpl: FakeWebSocket as unknown as WebSocketLikeConstructor,
      ...overrides,
    });
  }

  it("sends hello on open, processes hello_ack/state_sync/intent/abort_ack/error, and records logs", () => {
    const client = createClient();
    const statuses: WsConnectionStatus[] = [];
    const acks: HelloAckFrame[] = [];
    const syncs: StateSyncFrame[] = [];
    const intents: IntentFrame[] = [];
    const abortAcks: AbortAckFrame[] = [];
    const errors: ErrorFrame[] = [];
    const liveLogs: WsLogEntry[] = [];

    client.onStatusChange((s) => statuses.push(s));
    client.onHelloAck((f) => acks.push(f));
    client.onStateSync((f) => syncs.push(f));
    client.onIntent((f) => intents.push(f));
    client.onAbortAck((f) => abortAcks.push(f));
    client.onError((f) => errors.push(f));
    client.onLog((entry) => liveLogs.push(entry));

    client.connect();
    expect(statuses).toEqual(["connecting"]);
    expect(FakeWebSocket.instances).toHaveLength(1);

    const ws = FakeWebSocket.instances[0];
    expect(ws.url).toBe("ws://127.0.0.1:8765/ws/pet");
    expect(ws.binaryType).toBe("arraybuffer");

    // Socket opens -> connected + automatic hello frame
    ws.simulateOpen();
    expect(statuses).toEqual(["connecting", "connected"]);
    expect(client.isConnected()).toBe(true);
    expect(client.isHandshakeCompleted()).toBe(false);

    const sentAfterOpen = ws.getParsedSentFrames();
    expect(sentAfterOpen).toHaveLength(1);
    expect(sentAfterOpen[0]).toEqual({
      type: "hello",
      device_id: "pc_main_01",
      profile: "pc_desktop",
      capabilities: DEFAULT_PC_CAPABILITIES,
      protocol_version: PROTOCOL_VERSION,
    });

    // Server sends hello_ack
    const helloAck = makeHelloAck();
    ws.simulateJsonMessage(helloAck);
    expect(client.isHandshakeCompleted()).toBe(true);
    expect(client.getSessionId()).toBe("sess_20261215_a1b2c3");
    expect(client.getNegotiatedAudio()).toEqual(helloAck.negotiated_audio);
    expect(acks).toHaveLength(1);
    expect(extractStateSnapshot(acks[0])).toEqual(helloAck.state);

    // Server sends state_sync
    const stateSync: StateSyncFrame = {
      type: "state_sync",
      current_emotion: "happy",
      energy: 98.0,
      affinity: 55.5,
      dnd_mode: false,
      driving_mode: false,
      active_device_id: "pc_main_01",
      online_devices: ["pc_main_01", "esp32_desk_01"],
      updated_at: 1765768810,
    };
    ws.simulateJsonMessage(stateSync);
    expect(syncs).toEqual([stateSync]);
    expect(extractStateSnapshot(syncs[0]).affinity).toBe(55.5);

    // Server sends intent, abort_ack, and error
    const intent = makeIntent({
      turn_id: "t_demo",
      source_layer: "L1",
      emotion: "happy",
      action: "wiggle",
      speech_text: "呼噜噜~",
      is_final: true,
    });
    ws.simulateJsonMessage(intent);
    expect(intents).toEqual([intent]);

    const abortAck: AbortAckFrame = {
      type: "abort_ack",
      turn_id: "t_demo",
      cancelled: true,
      reason: "user_barge_in",
    };
    ws.simulateJsonMessage(abortAck);
    expect(abortAcks).toEqual([abortAck]);

    const errFrame: ErrorFrame = {
      type: "error",
      code: "LLM_ERROR",
      message: "Upstream timeout",
      turn_id: "t_demo",
      recoverable: true,
    };
    ws.simulateJsonMessage(errFrame);
    expect(errors).toEqual([errFrame]);

    // Invalid JSON is logged safely without throwing
    ws.simulateRawMessage("{not-valid-json");

    // Verify log capture & clearLogs
    const storedLogs = client.getLogs();
    expect(storedLogs).toEqual(liveLogs);
    expect(storedLogs.map((l) => `${l.direction}:${l.type}`)).toEqual([
      "out:hello",
      "in:hello_ack",
      "in:state_sync",
      "in:intent",
      "in:abort_ack",
      "in:error",
      "in:invalid_json",
    ]);

    client.clearLogs();
    expect(client.getLogs()).toEqual([]);

    client.disconnect();
  });

  it("serializes event, text_input, abort, and suppresses aborted in-flight binary audio", () => {
    const client = createClient();
    const audioStarts: AudioStartFrame[] = [];
    const audioEnds: AudioEndFrame[] = [];
    const receivedChunks: Array<{ bytes: number; turnId: string | null }> = [];

    client.onAudioStart((f) => audioStarts.push(f));
    client.onAudioEnd((f) => audioEnds.push(f));
    client.onBinaryAudio((buf, turnId) =>
      receivedChunks.push({ bytes: buf.byteLength, turnId }),
    );

    // Sending before connect returns false
    expect(client.sendEvent("pet_head", "mouse_click", { intensity: 0.7 })).toBe(
      false,
    );

    client.connect();
    const ws = FakeWebSocket.instances[0];
    ws.simulateOpen();

    // Event serialization
    expect(
      client.sendEvent(
        "pet_head",
        "mouse_click",
        { intensity: 0.7, text: null },
        1765768800,
      ),
    ).toBe(true);

    // text_input trims whitespace and rejects blank strings
    expect(client.sendTextInput("   ")).toBe(false);
    expect(client.sendTextInput("  今天好累啊  ")).toBe(true);

    // Receive audio_start + binary chunk for turn T1
    ws.simulateJsonMessage({
      type: "audio_start",
      turn_id: "T1",
      codec: "pcm_16k",
      sample_rate: 16000,
      channels: 1,
      frame_ms: 20,
    });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(receivedChunks).toEqual([{ bytes: 640, turnId: "T1" }]);

    // Send abort for T1 -> serializes abort frame AND immediately drops in-flight T1 binary
    expect(client.sendAbort("T1", "user_barge_in")).toBe(true);
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(receivedChunks).toHaveLength(1); // Dropped!

    // Even a late audio_start for already-aborted T1 stays suppressed
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T1", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(receivedChunks).toHaveLength(1);

    // A new turn T2 audio stream resumes cleanly
    ws.simulateJsonMessage({ type: "audio_end", turn_id: "T1", reason: "aborted" });
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T2", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(receivedChunks).toEqual([
      { bytes: 640, turnId: "T1" },
      { bytes: 640, turnId: "T2" },
    ]);
    expect(audioStarts).toHaveLength(3);
    expect(audioEnds).toHaveLength(1);

    // Check serialized outbound frames (index 0 is auto hello)
    const frames = ws.getParsedSentFrames();
    expect(frames[1]).toEqual({
      type: "event",
      name: "pet_head",
      source: "mouse_click",
      payload: { intensity: 0.7, text: null },
      timestamp: 1765768800,
    });
    expect(frames[2]).toMatchObject({
      type: "event",
      name: "text_input",
      source: "debug_panel",
      payload: { text: "今天好累啊" },
    });
    expect(frames[3]).toEqual({
      type: "abort",
      turn_id: "T1",
      reason: "user_barge_in",
    });

    // Outbound binary frame transmission & log
    const pcmOut = new Uint8Array(640);
    expect(client.sendBinary(pcmOut)).toBe(true);
    expect(ws.sentBinary).toHaveLength(1);
    expect(ws.sentBinary[0].byteLength).toBe(640);

    client.disconnect();
  });

  it("sends ping every 15s, handles pong & server pings, and reconnects on 10s pong timeout", () => {
    const client = createClient();
    const pongs: Array<{ frame: PongFrame; rttMs: number | null }> = [];
    client.onPong((frame, rttMs) => pongs.push({ frame, rttMs }));

    client.connect();
    const ws1 = FakeWebSocket.instances[0];
    ws1.simulateOpen();
    ws1.simulateJsonMessage(makeHelloAck());

    // Server-initiated ping gets automatic pong echoing ts
    ws1.simulateJsonMessage({ type: "ping", ts: 123456 });
    expect(ws1.getParsedSentFrames().at(-1)).toEqual({
      type: "pong",
      ts: 123456,
    });

    // Advance 15s -> client emits heartbeat ping
    vi.advanceTimersByTime(15_000);
    const pingFrame = ws1.getParsedSentFrames().at(-1) as {
      type: string;
      ts: number;
    };
    expect(pingFrame.type).toBe("ping");
    expect(typeof pingFrame.ts).toBe("number");

    // Server replies with pong 40ms later -> clears timeout & records RTT
    vi.advanceTimersByTime(40);
    ws1.simulateJsonMessage({ type: "pong", ts: pingFrame.ts });
    expect(pongs).toHaveLength(1);
    expect(pongs[0].rttMs).toBe(40);
    expect(client.getLastRttMs()).toBe(40);
    expect(client.getLastPongAt()).not.toBeNull();

    // Advancing past original 10s timeout window keeps connection alive because pong arrived
    vi.advanceTimersByTime(12_000);
    expect(client.getStatus()).toBe("connected");
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Remaining time to next 15s heartbeat (15000 - 12040 = 2960ms) triggers next ping
    vi.advanceTimersByTime(3_000);
    const secondPing = ws1.getParsedSentFrames().at(-1) as { type: string };
    expect(secondPing.type).toBe("ping");

    // No pong arrives -> after 10_000ms client closes with HEARTBEAT_TIMEOUT (4000) and schedules reconnect
    vi.advanceTimersByTime(10_000);
    expect(ws1.closeCalls).toEqual([
      { code: WS_CLOSE_CODES.HEARTBEAT_TIMEOUT, reason: "PONG_TIMEOUT" },
    ]);
    expect(client.getStatus()).toBe("reconnecting");

    // Reconnect attempt 0 fires after 1000ms (zero jitter)
    vi.advanceTimersByTime(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.instances[1];
    ws2.simulateOpen();
    expect(client.getStatus()).toBe("connected");
    expect(ws2.getParsedSentFrames()[0]).toMatchObject({ type: "hello" });

    client.disconnect();
  });

  it("applies exponential backoff across consecutive failed reconnects and resets after open", () => {
    const client = createClient();
    client.connect();

    const ws1 = FakeWebSocket.instances[0];
    ws1.simulateOpen();
    ws1.simulateServerClose(1006, "DROP_1");
    expect(client.getStatus()).toBe("reconnecting");

    // Attempt 0: 1000ms
    vi.advanceTimersByTime(999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // Attempt 1 fails immediately -> 2000ms
    FakeWebSocket.instances[1].simulateServerClose(1006, "DROP_2");
    vi.advanceTimersByTime(1999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(3);

    // Attempt 2 fails immediately -> 4000ms
    FakeWebSocket.instances[2].simulateServerClose(1006, "DROP_3");
    vi.advanceTimersByTime(3999);
    expect(FakeWebSocket.instances).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(4);

    // Attempt 3 succeeds -> resets backoff attempt counter to 0
    FakeWebSocket.instances[3].simulateOpen();
    expect(client.getStatus()).toBe("connected");

    // Subsequent unexpected close restarts backoff at 1000ms
    FakeWebSocket.instances[3].simulateServerClose(1006, "DROP_AFTER_RECOVERY");
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(5);

    client.disconnect();
  });

  it("caps log ring buffer at maxLogEntries and stops all timers on clean disconnect()", () => {
    const client = createClient({ maxLogEntries: 3 });
    client.connect();
    const ws = FakeWebSocket.instances[0];
    ws.simulateOpen(); // 1: out hello

    client.sendEvent("pet_head", "mouse_click", { intensity: 0.7 }); // 2
    client.sendEvent("shake", "debug_panel", { intensity: 0.9, reason: "hard_brake" }); // 3
    client.sendEvent("dnd_changed", "debug_panel", { enabled: true }); // 4 -> evicts #1

    const logs = client.getLogs();
    expect(logs).toHaveLength(3);
    expect(logs.map((e) => e.type)).toEqual(["event", "event", "event"]);

    // Clean disconnect cancels heartbeat and prevents auto-reconnect
    client.disconnect();
    expect(client.getStatus()).toBe("disconnected");
    expect(client.isConnected()).toBe(false);
    expect(client.isHandshakeCompleted()).toBe(false);
    expect(ws.closeCalls).toEqual([{ code: 1000, reason: "CLIENT_DISCONNECT" }]);

    const sentCountAtDisconnect = ws.sentText.length;
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(ws.sentText).toHaveLength(sentCountAtDisconnect);
    expect(client.getStatus()).toBe("disconnected");
  });

  it("adapts heartbeat interval from hello_ack and serializes audio_start / audio_end", () => {
    const client = createClient();
    client.connect();
    const ws = FakeWebSocket.instances[0];
    ws.simulateOpen();

    // Server negotiates a 5s heartbeat interval
    ws.simulateJsonMessage(makeHelloAck({ heartbeat_interval_sec: 5 }));

    vi.advanceTimersByTime(4_999);
    expect(ws.getParsedSentFrames().filter((f) => f.type === "ping")).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(ws.getParsedSentFrames().filter((f) => f.type === "ping")).toHaveLength(1);

    // Reply with pong so connection stays alive
    const ping = ws.getParsedSentFrames().at(-1) as { ts: number };
    ws.simulateJsonMessage({ type: "pong", ts: ping.ts });

    expect(
      client.sendAudioStart({
        turn_id: null,
        codec: "pcm_16k",
        sample_rate: 16000,
        channels: 1,
        frame_ms: 20,
      }),
    ).toBe(true);
    expect(client.sendAudioEnd({ turn_id: null, reason: "speech_end" })).toBe(true);

    const frames = ws.getParsedSentFrames();
    expect(frames.at(-2)).toEqual({
      type: "audio_start",
      turn_id: null,
      codec: "pcm_16k",
      sample_rate: 16000,
      channels: 1,
      frame_ms: 20,
    });
    expect(frames.at(-1)).toEqual({
      type: "audio_end",
      turn_id: null,
      reason: "speech_end",
    });

    client.disconnect();
  });
});

/* --------------------------------------------------------------------------
   6. Click-Through, Context Menu & App Render Smoke Tests (App.tsx)
   -------------------------------------------------------------------------- */

describe("App click-through safety, context menu clamping & SSR smoke", () => {
  const idleSignals = {
    clickThroughLocked: false,
    isHoveringCharacter: false,
    isHoveringBubble: false,
    isHoveringDebugPanel: false,
    isHoveringContextMenu: false,
    isHoveringStatusBadge: false,
    isContextMenuOpen: false,
    isDebugPanelOpen: false,
  };

  it("keeps cursor events enabled when unlocked so dragging and clicks are never deadlocked", () => {
    expect(computeClickThroughIgnore(idleSignals)).toBe(false);
    expect(
      computeClickThroughIgnore({ ...idleSignals, isHoveringCharacter: true }),
    ).toBe(false);
    expect(
      computeClickThroughIgnore({ ...idleSignals, isHoveringBubble: true }),
    ).toBe(false);
    expect(
      computeClickThroughIgnore({ ...idleSignals, isContextMenuOpen: true }),
    ).toBe(false);
    expect(
      computeClickThroughIgnore({ ...idleSignals, isDebugPanelOpen: true }),
    ).toBe(false);
    expect(
      computeClickThroughIgnore({ ...idleSignals, isHoveringDebugPanel: true }),
    ).toBe(false);
    expect(
      computeClickThroughIgnore({ ...idleSignals, isHoveringStatusBadge: true }),
    ).toBe(false);
  });

  it("always enforces click-through when tray click-through lock is active", () => {
    expect(
      computeClickThroughIgnore({
        ...idleSignals,
        clickThroughLocked: true,
        isHoveringCharacter: true,
        isHoveringBubble: true,
        isContextMenuOpen: true,
        isDebugPanelOpen: true,
      }),
    ).toBe(true);
  });

  it("clamps right-click context menu inside viewport margins", () => {
    expect(clampMenuPosition(100, 120, 420, 520)).toEqual({ x: 100, y: 120 });
    expect(clampMenuPosition(410, 510, 420, 520)).toEqual({ x: 192, y: 288 });
    expect(clampMenuPosition(-20, -10, 420, 520)).toEqual({ x: 8, y: 8 });
  });

  it("renders App stage, PetCanvas, SpeechBubble, and status badge cleanly without Tauri", () => {
    const client = new PetWsClient({
      url: "ws://127.0.0.1:8765/ws/pet",
      autoReconnect: false,
      WebSocketImpl: FakeWebSocket as unknown as WebSocketLikeConstructor,
    });
    const html = renderToStaticMarkup(createElement(App, { client }));
    expect(html).toContain('data-testid="pet-app"');
    expect(html).toContain('data-testid="pet-stage"');
    expect(html).toContain('data-testid="pet-canvas"');
    expect(html).toContain('data-testid="speech-bubble"');
    expect(html).toContain('data-testid="pet-status-badge"');
    // DebugPanel and context menu start collapsed/closed
    expect(html).not.toContain('data-testid="debug-panel"');
    expect(html).not.toContain('data-testid="pet-context-menu"');
  });
});

/* --------------------------------------------------------------------------
   7. P1 Binary Audio Plumbing, Stale-Packet Anti-Race & Uplink Voice
   -------------------------------------------------------------------------- */

class StubAudioContext implements AudioContextLike {
  public currentTime = 0;
  public readonly sampleRate = PCM_SAMPLE_RATE;
  public state: AudioContextState = "running";
  public readonly destination = {};
  public readonly createdSources: Array<
    AudioBufferSourceNodeLike & { stopped: boolean; startedAt: number | null }
  > = [];

  public createBuffer(
    _numberOfChannels: number,
    length: number,
    sampleRate: number,
  ): AudioBufferLike {
    const channelData = new Float32Array(length);
    return {
      length,
      sampleRate,
      duration: length / sampleRate,
      getChannelData: () => channelData,
      copyToChannel: (src: Float32Array) => {
        channelData.set(src);
      },
    };
  }

  public createBufferSource(): AudioBufferSourceNodeLike {
    const source: AudioBufferSourceNodeLike & {
      stopped: boolean;
      startedAt: number | null;
    } = {
      buffer: null,
      onended: null,
      stopped: false,
      startedAt: null,
      connect: () => undefined,
      disconnect: () => undefined,
      start: (when?: number) => {
        source.startedAt = when ?? 0;
      },
      stop: () => {
        source.stopped = true;
      },
    };
    this.createdSources.push(source);
    return source;
  }

  public async resume(): Promise<void> {
    this.state = "running";
  }

  public async close(): Promise<void> {
    this.state = "closed";
  }
}

describe("PetWsClient — P1 binary audio routing, stale-packet anti-race & uplink voice", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T06:30:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function createConnectedClient(): { client: PetWsClient; ws: FakeWebSocket } {
    const client = new PetWsClient({
      url: "ws://127.0.0.1:8765/ws/pet",
      deviceId: "pc_main_01",
      reconnectJitterRatio: 0,
      WebSocketImpl: FakeWebSocket as unknown as WebSocketLikeConstructor,
    });
    client.connect();
    const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    // Verify binaryType is enforced on open even if mutated before open
    ws.binaryType = "blob";
    ws.simulateOpen();
    return { client, ws };
  }

  it("enforces binaryType='arraybuffer' on open, drops orphan binary frames, routes ArrayBuffer/Uint8Array/Blob, and logs binary_audio", async () => {
    const { client, ws } = createConnectedClient();
    const received: Array<{ bytes: number; firstByte: number; turnId: string | null }> = [];
    client.onBinaryAudio((buf, turnId) => {
      const view = new Uint8Array(buf);
      received.push({ bytes: buf.byteLength, firstByte: view[0] ?? -1, turnId });
    });

    expect(ws.binaryType).toBe("arraybuffer");

    // Binary arriving while activeAudioTurnId is null must be dropped immediately
    ws.simulateRawMessage(new Uint8Array(640).fill(7).buffer);
    expect(received).toHaveLength(0);
    expect(client.getLogs().filter((l) => l.type === "binary_audio")).toHaveLength(0);

    // Start downlink audio stream T_audio_1
    ws.simulateJsonMessage({
      type: "audio_start",
      turn_id: "T_audio_1",
      codec: "pcm_16k",
      sample_rate: 16000,
      channels: 1,
      frame_ms: 20,
    });
    expect(client.getActiveAudioTurnId()).toBe("T_audio_1");

    // 1. ArrayBuffer chunk -> logged immediately with concise binary_audio format
    const chunk1 = new Uint8Array(640).fill(11);
    ws.simulateRawMessage(chunk1.buffer);

    // 2. Uint8Array sub-view with non-zero byteOffset -> exact slice dispatched
    const backing = new Uint8Array(800).fill(99);
    backing.fill(22, 100, 740);
    const subview = backing.subarray(100, 740);
    ws.simulateRawMessage(subview);

    // 3. Blob chunk -> asynchronously resolved & dispatched while T_audio_1 is still active
    const blobBytes = new Uint8Array(640).fill(33);
    ws.simulateRawMessage(new Blob([blobBytes]));
    await Promise.resolve();
    await Promise.resolve();

    expect(received).toEqual([
      { bytes: 640, firstByte: 11, turnId: "T_audio_1" },
      { bytes: 640, firstByte: 22, turnId: "T_audio_1" },
      { bytes: 640, firstByte: 33, turnId: "T_audio_1" },
    ]);

    // End audio stream -> flushes summarized pending binary chunks right before audio_end
    ws.simulateJsonMessage({
      type: "audio_end",
      turn_id: "T_audio_1",
      reason: "completed",
    });
    expect(client.getActiveAudioTurnId()).toBeNull();

    const binaryLogs = client
      .getLogs()
      .filter((entry) => entry.direction === "in" && entry.type === "binary_audio");
    expect(binaryLogs).toHaveLength(2);
    expect(binaryLogs[0].summary).toBe("640 bytes (turn=T_audio_1)");
    expect(binaryLogs[0].byteLength).toBe(640);
    expect(binaryLogs[1].summary).toBe("1280 bytes (turn=T_audio_1, 2 chunks)");
    expect(binaryLogs[1].byteLength).toBe(1280);

    client.disconnect();
  });

  it("drops stale downlink binary frames immediately after sendAbort, markTurnAborted, or audio_end(aborted) without disrupting newer turns", async () => {
    const { client, ws } = createConnectedClient();
    const received: Array<{ bytes: number; turnId: string | null }> = [];
    client.onBinaryAudio((buf, turnId) => {
      received.push({ bytes: buf.byteLength, turnId });
    });

    // Turn T1 starts and delivers 1 chunk
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T1", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(received).toEqual([{ bytes: 640, turnId: "T1" }]);

    // Queue a Blob for T1, then abort T1 BEFORE the Blob resolves
    ws.simulateRawMessage(new Blob([new Uint8Array(640)]));
    expect(client.sendAbort("T1", "user_barge_in")).toBe(true);
    expect(client.isTurnAborted("T1")).toBe(true);
    expect(client.getActiveAudioTurnId()).toBeNull();

    // Flush microtasks -> pending T1 Blob MUST be dropped!
    await Promise.resolve();
    await Promise.resolve();
    expect(received).toHaveLength(1);

    // Additional in-flight ArrayBuffer & Uint8Array packets for T1 must also be dropped
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    ws.simulateRawMessage(new Uint8Array(640));
    expect(received).toHaveLength(1);

    // Server-initiated audio_end(reason="aborted") on T2 marks T2 aborted and drops trailing stale frames
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T2", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(received).toHaveLength(2);
    ws.simulateJsonMessage({ type: "audio_end", turn_id: "T2", reason: "aborted" });
    expect(client.isTurnAborted("T2")).toBe(true);
    expect(client.getActiveAudioTurnId()).toBeNull();

    // Stale binary & duplicate audio_start for server-aborted T2 must be dropped
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T2", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(received).toHaveLength(2);

    // Turn T3 begins; a late audio_end(T1, aborted) must NOT disrupt T3's stream
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T3", codec: "pcm_16k" });
    ws.simulateJsonMessage({ type: "audio_end", turn_id: "T1", reason: "aborted" });
    expect(client.getActiveAudioTurnId()).toBe("T3");
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(received).toEqual([
      { bytes: 640, turnId: "T1" },
      { bytes: 640, turnId: "T2" },
      { bytes: 640, turnId: "T3" },
    ]);

    // Bounded abortedTurnIds cap (MAX_ABORTED_TURN_IDS = 32)
    for (let i = 0; i < MAX_ABORTED_TURN_IDS + 10; i += 1) {
      client.markTurnAborted(`turn_cap_${i}`);
    }
    const aborted = client.getAbortedTurnIds();
    expect(aborted).toHaveLength(MAX_ABORTED_TURN_IDS);
    expect(aborted[0]).toBe("turn_cap_10");
    expect(aborted[aborted.length - 1]).toBe(`turn_cap_${MAX_ABORTED_TURN_IDS + 9}`);

    client.disconnect();
  });

  it("implicitly aborts active downlink audio turn on sendAudioStart so stale downlink packets drop immediately", () => {
    const { client, ws } = createConnectedClient();
    const received: Array<{ bytes: number; turnId: string | null }> = [];
    client.onBinaryAudio((buf, turnId) => {
      received.push({ bytes: buf.byteLength, turnId });
    });

    // Downlink T_speaking is streaming audio
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T_speaking", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(received).toEqual([{ bytes: 640, turnId: "T_speaking" }]);

    // User starts new uplink voice turn -> implicitly marks T_speaking aborted
    expect(client.sendAudioStart({ codec: "pcm_16k", sample_rate: 16000, channels: 1, frame_ms: 20 })).toBe(true);
    expect(client.isTurnAborted("T_speaking")).toBe(true);
    expect(client.getActiveAudioTurnId()).toBeNull();

    // Stale downlink packets for T_speaking arriving in-flight are dropped immediately
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(received).toHaveLength(1);

    // Subsequent response turn T_reply plays cleanly
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T_reply", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(received).toEqual([
      { bytes: 640, turnId: "T_speaking" },
      { bytes: 640, turnId: "T_reply" },
    ]);

    client.disconnect();
  });

  it("serializes full P1 uplink synthetic voice loop (audio_start + 16x640B sendBinary + audio_end)", () => {
    const { client, ws } = createConnectedClient();

    const syntheticPcm = generateSyntheticTestSpeechPcm(320);
    const frames = slicePcmIntoFrames(syntheticPcm, PCM_20MS_BYTES);
    expect(frames).toHaveLength(16);
    expect(frames.every((f) => f.byteLength === 640)).toBe(true);

    expect(
      client.sendAudioStart({
        turn_id: null,
        codec: "pcm_16k",
        sample_rate: 16000,
        channels: 1,
        frame_ms: 20,
      }),
    ).toBe(true);

    for (const chunk of frames) {
      expect(client.sendBinary(chunk)).toBe(true);
    }

    expect(client.sendAudioEnd({ turn_id: null, reason: "speech_end" })).toBe(true);

    // Verify wire frames: [hello, audio_start, audio_end] + 16 raw 640B binary chunks
    const sentJson = ws.getParsedSentFrames();
    expect(sentJson.at(-2)).toEqual({
      type: "audio_start",
      turn_id: null,
      codec: "pcm_16k",
      sample_rate: 16000,
      channels: 1,
      frame_ms: 20,
    });
    expect(sentJson.at(-1)).toEqual({
      type: "audio_end",
      turn_id: null,
      reason: "speech_end",
    });
    expect(ws.sentBinary).toHaveLength(16);
    expect(ws.sentBinary.every((buf) => buf.byteLength === 640)).toBe(true);

    // Outbound binary_audio logs are concise and summarized (1st + 10-chunk batch + 5-chunk flush = 3 entries)
    const outBinaryLogs = client
      .getLogs()
      .filter((entry) => entry.direction === "out" && entry.type === "binary_audio");
    expect(outBinaryLogs).toHaveLength(3);
    expect(outBinaryLogs[0].summary).toBe("640 bytes (turn=uplink)");
    expect(outBinaryLogs[1].summary).toBe("6400 bytes (turn=uplink, 10 chunks)");
    expect(outBinaryLogs[2].summary).toBe("3200 bytes (turn=uplink, 5 chunks)");

    client.disconnect();
  });

  it("integrates PetWsClient with PcmAudioPlayer for downlink playback, <10ms barge-in flush, and DND mute guard", () => {
    const { client, ws } = createConnectedClient();
    const audioCtx = new StubAudioContext();
    const player = new PcmAudioPlayer({ audioContext: audioCtx });
    let dndMode = false;

    client.onBinaryAudio((data, turnId) => {
      if (dndMode || turnId === null || client.isTurnAborted(turnId)) {
        return;
      }
      player.enqueuePcm16k(data);
    });
    client.onAudioEnd((frame) => {
      if (frame.reason === "aborted") {
        player.flushAndStop();
      }
    });

    // Receive downlink TTS stream T1
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T1", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(player.isPlaying).toBe(true);
    expect(player.activeSourceCount).toBe(2);

    // Synchronous barge-in mute (<10ms): flushAndStop + sendAbort
    player.flushAndStop();
    client.sendAbort("T1", "user_barge_in");
    expect(player.isPlaying).toBe(false);
    expect(player.activeSourceCount).toBe(0);
    expect(audioCtx.createdSources.every((s) => s.stopped)).toBe(true);

    // Trailing stale T1 binary chunk must NEVER re-enqueue into PcmAudioPlayer
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(player.isPlaying).toBe(false);
    expect(player.activeSourceCount).toBe(0);

    // DND mode blocks downlink playback on T2
    dndMode = true;
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T2", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(player.isPlaying).toBe(false);
    expect(player.activeSourceCount).toBe(0);

    // Disable DND and verify server audio_end(aborted) flushes player
    dndMode = false;
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T3", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(player.isPlaying).toBe(true);
    ws.simulateJsonMessage({ type: "audio_end", turn_id: "T3", reason: "aborted" });
    expect(player.isPlaying).toBe(false);
    expect(player.activeSourceCount).toBe(0);

    player.dispose();
    client.disconnect();
  });

  it("prevents a late audio_end(T1, aborted/error) from stopping PcmAudioPlayer while a newer turn T2 is playing", () => {
    // Pure guard assertions
    expect(
      shouldFlushOnAudioEnd(
        { type: "audio_end", turn_id: "T1", reason: "aborted" },
        { activeAudioTurnId: "T2", activeL2TurnId: "T2", lastPlayedAudioTurnId: "T2" },
      ),
    ).toBe(false);
    expect(
      shouldFlushOnAudioEnd(
        { type: "audio_end", turn_id: "T1", reason: "error" },
        { activeAudioTurnId: null, activeL2TurnId: "T2", lastPlayedAudioTurnId: null },
      ),
    ).toBe(false);
    expect(
      shouldFlushOnAudioEnd(
        { type: "audio_end", turn_id: "T1", reason: "aborted" },
        { activeAudioTurnId: null, activeL2TurnId: null, lastPlayedAudioTurnId: "T2" },
      ),
    ).toBe(false);
    expect(
      shouldFlushOnAudioEnd(
        { type: "audio_end", turn_id: "T2", reason: "completed" },
        { activeAudioTurnId: null, activeL2TurnId: "T2", lastPlayedAudioTurnId: "T2" },
      ),
    ).toBe(false);
    expect(
      shouldFlushOnAudioEnd(
        { type: "audio_end", turn_id: "T2", reason: "aborted" },
        { activeAudioTurnId: null, activeL2TurnId: "T2", lastPlayedAudioTurnId: "T2" },
      ),
    ).toBe(true);
    expect(
      shouldFlushOnAudioEnd(
        { type: "audio_end", turn_id: null, reason: "aborted" },
        { activeAudioTurnId: "T2", activeL2TurnId: "T2", lastPlayedAudioTurnId: "T2" },
      ),
    ).toBe(true);

    // End-to-end PetWsClient + PcmAudioPlayer anti-race scenario mirroring App.tsx wiring
    const { client, ws } = createConnectedClient();
    const audioCtx = new StubAudioContext();
    let lastPlayedAudioTurnId: string | null = null;
    let activeL2TurnId: string | null = null;

    const player = new PcmAudioPlayer({
      audioContext: audioCtx,
      onPlayingChange: (playing) => {
        if (!playing) {
          lastPlayedAudioTurnId = null;
        }
      },
    });

    client.onBinaryAudio((data, turnId) => {
      if (turnId === null || client.isTurnAborted(turnId)) {
        return;
      }
      if (player.enqueuePcm16k(data)) {
        lastPlayedAudioTurnId = turnId;
      }
    });

    client.onAudioEnd((frame) => {
      if (
        shouldFlushOnAudioEnd(frame, {
          activeAudioTurnId: client.getActiveAudioTurnId(),
          activeL2TurnId,
          lastPlayedAudioTurnId,
        })
      ) {
        lastPlayedAudioTurnId = null;
        player.flushAndStop();
      }
    });

    // 1. T1 starts playing, then user triggers local barge-in
    activeL2TurnId = "T1";
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T1", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(player.isPlaying).toBe(true);

    lastPlayedAudioTurnId = null;
    player.flushAndStop();
    activeL2TurnId = null;
    client.sendAbort("T1", "user_barge_in");
    expect(player.isPlaying).toBe(false);

    // 2. Newer turn T2 begins playing BEFORE late audio_end(T1, aborted) arrives
    activeL2TurnId = "T2";
    ws.simulateJsonMessage({ type: "audio_start", turn_id: "T2", codec: "pcm_16k" });
    ws.simulateRawMessage(new Uint8Array(640).buffer);
    expect(player.isPlaying).toBe(true);
    expect(player.activeSourceCount).toBe(1);
    expect(client.getActiveAudioTurnId()).toBe("T2");

    // 3. Late audio_end(T1, aborted) arrives -> must NOT stop T2 playback
    ws.simulateJsonMessage({ type: "audio_end", turn_id: "T1", reason: "aborted" });
    expect(player.isPlaying).toBe(true);
    expect(player.activeSourceCount).toBe(1);
    expect(client.getActiveAudioTurnId()).toBe("T2");

    // 4. Even after T2 receives audio_end(completed) and intent finishes while T2 tail plays out,
    //    another late audio_end(T1, error) must still NOT stop T2 playback
    ws.simulateJsonMessage({ type: "audio_end", turn_id: "T2", reason: "completed" });
    activeL2TurnId = null;
    expect(player.isPlaying).toBe(true);
    ws.simulateJsonMessage({ type: "audio_end", turn_id: "T1", reason: "error" });
    expect(player.isPlaying).toBe(true);
    expect(player.activeSourceCount).toBe(1);

    // 5. Whereas an abort targeting T2 itself DOES flush immediately
    ws.simulateJsonMessage({ type: "audio_end", turn_id: "T2", reason: "aborted" });
    expect(player.isPlaying).toBe(false);
    expect(player.activeSourceCount).toBe(0);

    player.dispose();
    client.disconnect();
  });
});

/* --------------------------------------------------------------------------
   8. P1 Tauri env_monitor Listeners & os_monitor WS Forwarding
   -------------------------------------------------------------------------- */

describe("tauriBridge env_monitor listeners & os_monitor WS forwarding (P1)", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
  });

  it("degrades listenDndChanged & listenSystemIdle to safe no-ops outside Tauri while preserving existing bridge APIs", async () => {
    expect(tauriBridge.isTauriRuntime()).toBe(false);
    expect(typeof tauriBridge.setClickThrough).toBe("function");
    expect(typeof tauriBridge.setIgnoreCursorEvents).toBe("function");
    expect(typeof tauriBridge.startWindowDrag).toBe("function");
    expect(typeof tauriBridge.setAlwaysOnTop).toBe("function");
    expect(typeof tauriBridge.listenPlatformEvent).toBe("function");
    expect(typeof tauriBridge.listenDndChanged).toBe("function");
    expect(typeof tauriBridge.listenSystemIdle).toBe("function");

    const unlistenDnd = await tauriBridge.listenDndChanged(() => {});
    const unlistenIdle = await tauriBridge.listenSystemIdle(() => {});
    expect(() => unlistenDnd()).not.toThrow();
    expect(() => unlistenIdle()).not.toThrow();
  });

  it("subscribes to pet://dnd_changed and pet://system_idle matching Rust env_monitor.rs payloads", async () => {
    const handlers = new Map<string, (payload: unknown) => void>();
    const unlistenSpies = new Map<string, ReturnType<typeof vi.fn>>();

    const mockSubscribe: PlatformEventSubscriber = async (eventName, handler) => {
      handlers.set(eventName, handler as (payload: unknown) => void);
      const unlisten = vi.fn();
      unlistenSpies.set(eventName, unlisten);
      return unlisten;
    };

    const dndEvents: DndChangedPlatformPayload[] = [];
    const idleEvents: SystemIdlePlatformPayload[] = [];

    const unlistenDnd = await listenDndChanged(
      (payload) => dndEvents.push(payload),
      mockSubscribe,
    );
    const unlistenIdle = await listenSystemIdle(
      (payload) => idleEvents.push(payload),
      mockSubscribe,
    );

    expect(handlers.has(PET_PLATFORM_EVENTS.DND_CHANGED)).toBe(true);
    expect(handlers.has(PET_PLATFORM_EVENTS.SYSTEM_IDLE)).toBe(true);

    // Emit exact Rust env_monitor.rs JSON payloads
    handlers.get("pet://dnd_changed")?.({
      enabled: true,
      reason: "fullscreen_app",
      timestamp: 1765768800,
    });
    handlers.get("pet://dnd_changed")?.({
      enabled: false,
      reason: "fullscreen_app",
      timestamp: 1765768810,
    });
    // Malformed payload is safely ignored
    handlers.get("pet://dnd_changed")?.({ reason: "fullscreen_app" });

    handlers.get("pet://system_idle")?.({
      enabled: true,
      idle_seconds: 900,
      timestamp: 1765768820,
    });
    handlers.get("pet://system_idle")?.({
      enabled: false,
      idle_seconds: 2,
      timestamp: 1765768890,
    });
    handlers.get("pet://system_idle")?.(null);

    expect(dndEvents).toEqual([
      { enabled: true, reason: "fullscreen_app", timestamp: 1765768800 },
      { enabled: false, reason: "fullscreen_app", timestamp: 1765768810 },
    ]);
    expect(idleEvents).toEqual([
      { enabled: true, idle_seconds: 900, timestamp: 1765768820 },
      { enabled: false, idle_seconds: 2, timestamp: 1765768890 },
    ]);

    unlistenDnd();
    unlistenIdle();
    expect(unlistenSpies.get("pet://dnd_changed")).toHaveBeenCalledTimes(1);
    expect(unlistenSpies.get("pet://system_idle")).toHaveBeenCalledTimes(1);
  });

  it("maps pet://dnd_changed and pet://system_idle verbatim to os_monitor WS event frames and cleans up StrictMode-safely", async () => {
    const client = new PetWsClient({
      url: "ws://127.0.0.1:8765/ws/pet",
      autoReconnect: false,
      WebSocketImpl: FakeWebSocket as unknown as WebSocketLikeConstructor,
    });
    client.connect();
    const ws = FakeWebSocket.instances[0];
    ws.simulateOpen();

    const emitters: {
      dnd: ((payload: DndChangedPlatformPayload) => void) | null;
      idle: ((payload: SystemIdlePlatformPayload) => void) | null;
      resolveDelayedDnd: ((fn: UnlistenFn) => void) | null;
    } = {
      dnd: null,
      idle: null,
      resolveDelayedDnd: null,
    };
    const unlistenDndSpy = vi.fn();
    const unlistenIdleSpy = vi.fn();

    const cleanup = bindOsMonitorEvents(client, {
      listenDndChanged: async (handler) => {
        emitters.dnd = handler;
        return unlistenDndSpy;
      },
      listenSystemIdle: async (handler) => {
        emitters.idle = handler;
        return unlistenIdleSpy;
      },
    });

    await Promise.resolve();

    emitters.dnd?.({ enabled: true, reason: "fullscreen_app", timestamp: 1765768800 });
    emitters.idle?.({ enabled: true, idle_seconds: 900, timestamp: 1765768805 });
    emitters.idle?.({ enabled: false, idle_seconds: 1, timestamp: 1765768900 });

    const sentFrames = ws.getParsedSentFrames();
    expect(sentFrames[1]).toEqual({
      type: "event",
      name: "dnd_changed",
      source: "os_monitor",
      payload: { enabled: true, reason: "fullscreen_app" },
      timestamp: 1765768800,
    });
    expect(sentFrames[2]).toEqual({
      type: "event",
      name: "system_idle",
      source: "os_monitor",
      payload: { enabled: true, idle_seconds: 900 },
      timestamp: 1765768805,
    });
    expect(sentFrames[3]).toEqual({
      type: "event",
      name: "system_idle",
      source: "os_monitor",
      payload: { enabled: false, idle_seconds: 1 },
      timestamp: 1765768900,
    });

    cleanup();
    expect(unlistenDndSpy).toHaveBeenCalledTimes(1);
    expect(unlistenIdleSpy).toHaveBeenCalledTimes(1);

    // Events firing after disposal are ignored
    const countAfterCleanup = ws.sentText.length;
    emitters.dnd?.({ enabled: false, reason: "fullscreen_app", timestamp: 1765768999 });
    expect(ws.sentText).toHaveLength(countAfterCleanup);

    // StrictMode unmount-before-resolve: unlisten is invoked as soon as promise settles
    const delayedUnlistenSpy = vi.fn();
    const earlyCleanup = bindOsMonitorEvents(client, {
      listenDndChanged: () =>
        new Promise<UnlistenFn>((resolve) => {
          emitters.resolveDelayedDnd = resolve;
        }),
      listenSystemIdle: async () => vi.fn(),
    });

    earlyCleanup();
    emitters.resolveDelayedDnd?.(delayedUnlistenSpy);
    await Promise.resolve();
    expect(delayedUnlistenSpy).toHaveBeenCalledTimes(1);

    client.disconnect();
  });
});

/* --------------------------------------------------------------------------
   9. P1 DebugPanel Voice Controls SSR Smoke Test
   -------------------------------------------------------------------------- */

describe("DebugPanel — P1 voice controls SSR smoke test", () => {
  it("renders PTT button, synthetic voice button, live audio indicators, and voiceError cleanly", () => {
    const htmlWithVoice = renderToStaticMarkup(
      createElement(DebugPanel, {
        isOpen: true,
        onClose: () => {},
        connectionStatus: "connected",
        wsUrl: "ws://127.0.0.1:8765/ws/pet",
        petState: DEFAULT_PET_STATE,
        activeL2TurnId: null,
        logs: [],
        onClearLogs: () => {},
        onSendEvent: () => {},
        onSendText: () => {},
        onAbort: () => {},
        onStartVoiceCapture: () => {},
        onStopVoiceCapture: () => {},
        onSimulateVoiceInput: () => {},
        isRecording: true,
        isSpeaking: true,
        voiceError: "Microphone permission denied",
      }),
    );

    expect(htmlWithVoice).toContain('data-testid="debug-voice-section"');
    expect(htmlWithVoice).toContain('data-testid="debug-ptt-btn"');
    expect(htmlWithVoice).toContain('data-testid="debug-simulate-voice-btn"');
    expect(htmlWithVoice).toContain("模拟语音输入");
    expect(htmlWithVoice).toContain("🎙️ 录音中");
    expect(htmlWithVoice).toContain("🔊 播放中");
    expect(htmlWithVoice).toContain("Microphone permission denied");

    // P0 usage without voice props keeps Voice section cleanly omitted
    const htmlWithoutVoice = renderToStaticMarkup(
      createElement(DebugPanel, {
        isOpen: true,
        onClose: () => {},
        connectionStatus: "connected",
        wsUrl: "ws://127.0.0.1:8765/ws/pet",
        petState: DEFAULT_PET_STATE,
        activeL2TurnId: null,
        logs: [],
        onClearLogs: () => {},
        onSendEvent: () => {},
        onSendText: () => {},
        onAbort: () => {},
      }),
    );
    expect(htmlWithoutVoice).not.toContain('data-testid="debug-voice-section"');
  });

  it("hides experimental vehicle controls by default in desktop mode and shows them when opted in", () => {
    const baseProps = {
      isOpen: true,
      onClose: () => {},
      connectionStatus: "connected" as const,
      wsUrl: "ws://127.0.0.1:8765/ws/pet",
      petState: DEFAULT_PET_STATE,
      activeL2TurnId: null,
      logs: [],
      onClearLogs: () => {},
      onSendEvent: () => {},
      onSendText: () => {},
      onAbort: () => {},
    };

    const htmlDefault = renderToStaticMarkup(createElement(DebugPanel, baseProps));
    expect(htmlDefault).toContain("桌宠控制面板");
    expect(htmlDefault).toContain('data-testid="debug-vehicle-toggle"');
    expect(htmlDefault).not.toContain('data-testid="debug-hard-brake-btn"');
    expect(htmlDefault).not.toContain('data-testid="debug-ignition-off-btn"');

    const htmlExpanded = renderToStaticMarkup(
      createElement(DebugPanel, {
        ...baseProps,
        defaultShowVehicleControls: true,
      }),
    );
    expect(htmlExpanded).toContain('data-testid="debug-vehicle-controls"');
    expect(htmlExpanded).toContain('data-testid="debug-hard-brake-btn"');
    expect(htmlExpanded).toContain('data-testid="debug-ignition-off-btn"');
  });
});

describe("QuickActionDock — floating daily desktop controls", () => {
  const baseProps = {
    visible: true,
    isChatOpen: false,
    onToggleChat: () => {},
    onCloseChat: () => {},
    onSendText: () => {},
    isStreaming: false,
    isSpeaking: false,
    isRecording: false,
    onStartVoiceCapture: () => {},
    onStopVoiceCapture: () => {},
    onAbort: () => {},
    isSleepy: false,
    onToggleSleep: () => {},
    onFeedFish: () => {},
    onOpenPanel: () => {},
  };

  it("renders quick pill controls, swaps PTT to abort while streaming, and opens inline mini chat bar", () => {
    const htmlIdle = renderToStaticMarkup(createElement(QuickActionDock, baseProps));
    expect(htmlIdle).toContain('data-testid="quick-action-dock"');
    expect(htmlIdle).toContain('data-testid="quick-chat-toggle"');
    expect(htmlIdle).toContain('data-testid="quick-ptt-btn"');
    expect(htmlIdle).toContain('data-testid="quick-feed-btn"');
    expect(htmlIdle).toContain('data-testid="quick-sleep-btn"');
    expect(htmlIdle).toContain('data-testid="quick-panel-btn"');
    expect(htmlIdle).toContain("<svg");
    expect(htmlIdle).not.toContain('data-testid="quick-dnd-btn"');
    expect(htmlIdle).not.toContain('data-testid="quick-chat-bar"');
    expect(htmlIdle).not.toContain('data-testid="quick-abort-btn"');

    const htmlBusyChat = renderToStaticMarkup(
      createElement(QuickActionDock, {
        ...baseProps,
        isChatOpen: true,
        isStreaming: true,
        isSleepy: true,
        dndMode: true,
      }),
    );
    expect(htmlBusyChat).toContain('data-testid="quick-chat-bar"');
    expect(htmlBusyChat).toContain('data-testid="quick-chat-input"');
    expect(htmlBusyChat).toContain('data-testid="quick-abort-btn"');
    expect(htmlBusyChat).not.toContain('data-testid="quick-ptt-btn"');
    expect(htmlBusyChat).toContain('aria-label="唤醒桌宠"');
  });
});




