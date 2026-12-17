/**
 * AI Desktop Pet — Top-Level PC Digital Twin Application
 *
 * Wires together:
 * - `PetWsClient` lifecycle (connect/disconnect/reconnect, hello_ack/state_sync/intent/audio/log)
 * - P1 `PcmAudioPlayer` & `PcmMicRecorder` streaming 16kHz PCM voice loop & <10ms Barge-in mute
 * - Deterministic `protocol.md §3.5` intent reducer (`applyIntentFrame` / `applyLocalAbort`)
 *   preserving L1-during-L2 coexistence and barge-in anti-race filtering
 * - P1 Rust `env_monitor.rs` platform listeners (`pet://dnd_changed`, `pet://system_idle`)
 *   forwarding verbatim to `os_monitor` WebSocket events
 * - Transparent floating stage with `<SpeechBubble />` + `<PetCanvas />`
 * - Dynamic Tauri click-through coordination respecting `pet://click_through_lock_changed`
 *   and guaranteeing click-through is never enabled while interactive UI is hovered/open
 * - Right-click context menu & keyboard shortcuts (`Ctrl+Shift+D` / `Alt+D`)
 * - Collapsible `<DebugPanel />` hardware simulator & voice controls
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from "react";
import { DebugPanel } from "./debug/DebugPanel";
import { SettingsWindow } from "./settings/SettingsWindow";
import {
  PET_PLATFORM_EVENTS,
  tauriBridge,
  type FilesDroppedPlatformPayload,
  type HitRect,
  type PlatformClickThroughLockPayload,
  type RoamEdgeHitPlatformPayload,
  type ScreenEdgeDockedPayload,
  type WindowPerchChangedPayload,
  type UnlistenFn,
} from "./platform/tauriBridge";
import {
  DEFAULT_PET_CANVAS_HEIGHT,
  DEFAULT_PET_CANVAS_WIDTH,
  PetCanvas,
  type PetBodyZone,
  type PetEdgePeekState,
} from "./renderer/PetCanvas";
import type { DeepSleepPose, DragPose } from "./renderer/petSprites";
import {
  bounceRoamEdge,
  createInitialRoamState,
  stepRoamState,
  type RoamState,
} from "./renderer/roaming";
import { QuickActionDock } from "./renderer/QuickActionDock";
import { SpeechBubble, type SpeechBubbleAction } from "./renderer/SpeechBubble";
import {
  COSTUME_PRESETS,
  LocalPetBrain,
  loadPetAppSettings,
  normalizeCostumeSettings,
  resolveCostumePreset,
  savePetAppSettings,
  type PetAppSettings,
  type PetCostumePreset,
} from "./ws/localBrain";
import {
  LocalSpeechRecognizer,
  LocalSpeechSynthesizer,
} from "./ws/localVoice";
import {
  DEFAULT_PET_STATE,
  extractStateSnapshot,
  type AbortReason,
  type AudioEndFrame,
  type Emotion,
  type EventName,
  type EventPayload,
  type PetStateSnapshot,
  type WsConnectionStatus,
  type WsLogEntry,
} from "./types/protocol";
import {
  PCM_20MS_BYTES,
  PCM_CHANNELS,
  PCM_SAMPLE_RATE,
  PcmAudioPlayer,
  PcmMicRecorder,
  generateSyntheticTestSpeechPcm,
  slicePcmIntoFrames,
} from "./ws/audio";
import {
  PetWsClient,
  applyIntentFrame,
  applyLocalAbort,
  createInitialIntentState,
  type IntentTurnState,
} from "./ws/client";

export const MAX_LOG_ENTRIES = 200;
const SIMULATED_SPEECH_DURATION_MS = 320;

const COMPACT_CANVAS_WIDTH = 176;
const COMPACT_CANVAS_HEIGHT = 152;
const CONTEXT_MENU_ESTIMATED_WIDTH = 220;
const CONTEXT_MENU_ESTIMATED_HEIGHT = 224;
const CONTEXT_MENU_MARGIN_PX = 8;

const CONNECTION_STATUS_LABELS: Record<WsConnectionStatus, string> = {
  connected: "已连接",
  connecting: "连接中",
  reconnecting: "重连中",
  disconnected: "未连接",
};

const STATUS_BADGE_BUTTON_STYLE: CSSProperties = {
  cursor: "pointer",
  fontFamily: "inherit",
};

const STATUS_LOCK_TAG_STYLE: CSSProperties = {
  color: "var(--pet-warning)",
  fontWeight: 600,
};

const DEBUG_PANEL_HOST_STYLE: CSSProperties = {
  width: "100%",
  display: "flex",
  justifyContent: "center",
  flexShrink: 0,
  pointerEvents: "none",
};

export interface AppProps {
  /** Optional pre-configured client instance (useful for testing or custom wiring). */
  client?: PetWsClient;
  /** Optional WebSocket URL override when instantiating the default client. */
  wsUrl?: string;
}

export interface ClickThroughSignals {
  clickThroughLocked: boolean;
  isHoveringCharacter: boolean;
  isHoveringBubble: boolean;
  isHoveringDebugPanel: boolean;
  isHoveringContextMenu: boolean;
  isHoveringStatusBadge: boolean;
  isContextMenuOpen: boolean;
  isDebugPanelOpen: boolean;
}

export interface ContextMenuPosition {
  x: number;
  y: number;
}

/**
 * Computes whether the transparent Tauri overlay window should ignore OS cursor events.
 *
 * Safety invariant:
 * Enabling `set_ignore_cursor_events(true)` when idle causes the OS to stop delivering
 * all pointer/hover events to the WebView, permanently deadlocking dragging, clicking,
 * and right-click menus. Therefore click-through is ONLY enabled when the user explicitly
 * toggles "Click-Through Lock" in the system tray (`clickThroughLocked === true`).
 */
export function computeClickThroughIgnore(signals: ClickThroughSignals): boolean {
  return Boolean(signals.clickThroughLocked);
}

/** Clamps a floating context menu coordinate inside the current viewport bounds. */
export function clampMenuPosition(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
): ContextMenuPosition {
  const maxX = Math.max(
    CONTEXT_MENU_MARGIN_PX,
    viewportWidth - CONTEXT_MENU_ESTIMATED_WIDTH - CONTEXT_MENU_MARGIN_PX,
  );
  const maxY = Math.max(
    CONTEXT_MENU_MARGIN_PX,
    viewportHeight - CONTEXT_MENU_ESTIMATED_HEIGHT - CONTEXT_MENU_MARGIN_PX,
  );
  return {
    x: Math.max(CONTEXT_MENU_MARGIN_PX, Math.min(x, maxX)),
    y: Math.max(CONTEXT_MENU_MARGIN_PX, Math.min(y, maxY)),
  };
}

function isEditableElement(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    target.isContentEditable
  );
}

export interface OsMonitorBridge {
  listenDndChanged: typeof tauriBridge.listenDndChanged;
  listenSystemIdle: typeof tauriBridge.listenSystemIdle;
}

/**
 * Subscribes to Rust `env_monitor.rs` events (`pet://dnd_changed`, `pet://system_idle`)
 * with React StrictMode-safe async cleanup and forwards them verbatim to `PetWsClient`
 * as `os_monitor` WebSocket events.
 */
export function bindOsMonitorEvents(
  client: PetWsClient,
  bridge: OsMonitorBridge = tauriBridge,
): UnlistenFn {
  let disposed = false;
  let unlistenDnd: UnlistenFn | null = null;
  let unlistenIdle: UnlistenFn | null = null;

  void bridge
    .listenDndChanged((payload) => {
      if (disposed) {
        return;
      }
      client.sendEvent(
        "dnd_changed",
        "os_monitor",
        {
          enabled: payload.enabled,
          reason: payload.reason,
        },
        payload.timestamp > 0 ? payload.timestamp : undefined,
      );
    })
    .then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlistenDnd = fn;
      }
    });

  void bridge
    .listenSystemIdle((payload) => {
      if (disposed) {
        return;
      }
      client.sendEvent(
        "system_idle",
        "os_monitor",
        {
          enabled: payload.enabled,
          idle_seconds: payload.idle_seconds,
        },
        payload.timestamp > 0 ? payload.timestamp : undefined,
      );
    })
    .then((fn) => {
      if (disposed) {
        fn();
      } else {
        unlistenIdle = fn;
      }
    });

  return () => {
    disposed = true;
    unlistenDnd?.();
    unlistenIdle?.();
  };
}

export interface AudioEndFlushContext {
  activeAudioTurnId: string | null;
  activeL2TurnId: string | null;
  lastPlayedAudioTurnId?: string | null;
}

/**
 * Determines whether an inbound `audio_end` frame should flush the local
 * `PcmAudioPlayer`. Only `"aborted"` and `"error"` reasons flush playback,
 * and a stale `audio_end(T1, aborted)` arriving after a newer turn `T2` has
 * started (or is still playing out) must never silence `T2`.
 */
export function shouldFlushOnAudioEnd(
  frame: AudioEndFrame,
  context: AudioEndFlushContext,
): boolean {
  if (frame.reason !== "aborted" && frame.reason !== "error") {
    return false;
  }

  const endTurnId = frame.turn_id ?? null;
  if (endTurnId === null) {
    return true;
  }

  if (
    context.activeAudioTurnId !== null &&
    context.activeAudioTurnId !== endTurnId
  ) {
    return false;
  }
  if (
    context.activeL2TurnId !== null &&
    context.activeL2TurnId !== endTurnId
  ) {
    return false;
  }
  if (
    context.lastPlayedAudioTurnId != null &&
    context.lastPlayedAudioTurnId !== endTurnId
  ) {
    return false;
  }

  return true;
}

export const AUTO_NAP_IDLE_MS = 300_000;
/** Delay (ms) in Stage-1 sitting drowsy sleep before lying down into Stage-2 deep sleep. */
export const DEEP_SLEEP_DELAY_MS = 30_000;

export type SleepStage = "awake" | "drowsy" | "deep";

/** Randomly picks one of the two Stage-2 lying deep-sleep poses (`curl` or `loaf`). */
export function selectDeepSleepPose(
  rng: () => number = Math.random,
): DeepSleepPose {
  return rng() < 0.5 ? "curl" : "loaf";
}

/**
 * Returns how long (in ms) a transient expression should remain active before
 * smoothly decaying back to `"idle"` once streaming/speech/recording/dragging ends.
 * Returns `null` for resting states (`"idle"`, `"sleepy"`).
 */
export function getEmotionDecayMs(emotion: Emotion): number | null {
  switch (emotion) {
    case "surprised":
      return 3500;
    case "dizzy":
      return 4500;
    case "listening":
      return 5000;
    case "thinking":
      return 6000;
    case "happy":
    case "shy":
      return 7000;
    case "idle":
    case "sleepy":
    default:
      return null;
  }
}

function SettingsWindowRoot({ wsUrl }: { wsUrl?: string }): ReactElement {
  const [appSettings, setAppSettings] = useState<PetAppSettings>(() =>
    loadPetAppSettings(wsUrl),
  );

  const handleSave = useCallback((next: PetAppSettings) => {
    setAppSettings(next);
    savePetAppSettings(next);
    void tauriBridge.broadcastSettingsUpdated();
  }, []);

  const handleClose = useCallback(() => {
    void tauriBridge.closeSettingsWindow();
  }, []);

  return (
    <SettingsWindow
      settings={appSettings}
      onSave={handleSave}
      onClose={handleClose}
    />
  );
}

export interface DragReaction {
  pose: DragPose;
  emotion: PetStateSnapshot["current_emotion"];
  action: "none" | "nod" | "shake_head" | "bounce" | "wiggle" | "sleep_curl";
  text: string;
}

export interface DragReactionContext {
  currentEmotion?: PetStateSnapshot["current_emotion"];
  sleepStage?: "awake" | "drowsy" | "deep";
}

/**
 * Selects a context-aware lifted/dragged pose & reaction following the
 * emotion/action transition matrix:
 * - Lifted out of deep sleep -> grumpy wake-up tsundere pout
 * - Caught while walking / side-facing -> scruff-lift limp pose ("别拎我后颈皮")
 * - Lifted while sitting front-facing -> emotion-weighted choice between
 *   flailing claws ("张牙舞爪") and tsundere pout ("瘪嘴傲娇").
 */
export function selectDragReaction(
  wasWalkingOrSide: boolean,
  rng: number = Math.random(),
  context?: DragReactionContext,
): DragReaction {
  if (context?.sleepStage === "deep") {
    return {
      pose: "pout",
      emotion: "shy",
      action: "none",
      text: "唔…谁把本喵从美梦里拎起来的，哼！",
    };
  }
  if (wasWalkingOrSide) {
    return {
      pose: "scruff",
      emotion: "surprised",
      action: "wiggle",
      text: "哎呀别拎我后颈皮喵~！",
    };
  }
  const flailThreshold =
    context?.currentEmotion === "happy" || context?.currentEmotion === "shy"
      ? 0.35
      : 0.65;
  if (rng < flailThreshold) {
    return {
      pose: "flail",
      emotion: "surprised",
      action: "wiggle",
      text: "放我下来！本喵要挠人啦喵！！",
    };
  }
  return {
    pose: "pout",
    emotion: "shy",
    action: "none",
    text: "哼…谁准你随便抱本喵的，快放我下来喵！",
  };
}

export function App(props: AppProps): ReactElement {
  const isSettingsWindow =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("window") === "settings";
  if (isSettingsWindow) {
    return <SettingsWindowRoot wsUrl={props.wsUrl} />;
  }
  return <MainPetApp {...props} />;
}

function MainPetApp({ client: injectedClient, wsUrl }: AppProps): ReactElement {
  const [appSettings, setAppSettings] = useState<PetAppSettings>(() =>
    loadPetAppSettings(wsUrl),
  );

  const [client, setClient] = useState<PetWsClient>(
    () =>
      injectedClient ??
      new PetWsClient({
        url: loadPetAppSettings(wsUrl).wsUrl,
        maxLogEntries: MAX_LOG_ENTRIES,
      }),
  );

  const [connectionStatus, setConnectionStatus] = useState<WsConnectionStatus>(() =>
    client.getStatus(),
  );
  const [petState, setPetState] = useState<PetStateSnapshot>(() => ({
    ...DEFAULT_PET_STATE,
    online_devices: [...DEFAULT_PET_STATE.online_devices],
  }));
  const petStateRef = useRef<PetStateSnapshot>(petState);
  petStateRef.current = petState;

  const [intentState, setIntentState] = useState<IntentTurnState>(() =>
    createInitialIntentState(DEFAULT_PET_STATE.current_emotion),
  );
  const intentStateRef = useRef<IntentTurnState>(intentState);
  intentStateRef.current = intentState;

  const [bubbleMessageKey, setBubbleMessageKey] = useState(0);
  const [logs, setLogs] = useState<WsLogEntry[]>(() =>
    client.getLogs().slice(-MAX_LOG_ENTRIES),
  );

  const localSttRef = useRef<LocalSpeechRecognizer | null>(null);
  const localTtsRef = useRef<LocalSpeechSynthesizer | null>(null);
  const localL2SpeechBufferRef = useRef<{ turnId: string | null; text: string }>({
    turnId: null,
    text: "",
  });
  if (!localSttRef.current) {
    localSttRef.current = new LocalSpeechRecognizer();
  }
  if (!localTtsRef.current) {
    localTtsRef.current = new LocalSpeechSynthesizer();
  }

  const localBrainRef = useRef<LocalPetBrain | null>(null);
  if (!localBrainRef.current) {
    localBrainRef.current = new LocalPetBrain(
      DEFAULT_PET_STATE,
      appSettings,
      {
        onIntent: (frame) => {
          const applied = applyIntentFrame(intentStateRef.current, frame);
          if (applied.ignored) {
            return;
          }
          intentStateRef.current = applied.state;
          setIntentState(applied.state);
          if (frame.speech_text.length > 0 || frame.emotion === "thinking") {
            setBubbleMessageKey((prev) => prev + 1);
          }

          // Speak completed standalone L2 replies aloud via Web Speech TTS when not in DND.
          if (frame.source_layer === "L2") {
            if (frame.aborted) {
              localL2SpeechBufferRef.current = { turnId: null, text: "" };
              localTtsRef.current?.stop();
              setIsSpeaking(false);
            } else {
              if (localL2SpeechBufferRef.current.turnId !== frame.turn_id) {
                localL2SpeechBufferRef.current = {
                  turnId: frame.turn_id,
                  text: frame.speech_text,
                };
              } else if (frame.speech_text.length > 0) {
                localL2SpeechBufferRef.current.text += frame.speech_text;
              }
              if (frame.is_final) {
                const spokenText = localL2SpeechBufferRef.current.text.trim();
                localL2SpeechBufferRef.current = { turnId: null, text: "" };
                if (spokenText.length > 0 && !petStateRef.current.dnd_mode) {
                  localTtsRef.current?.speak(spokenText, {
                    onStart: () => setIsSpeaking(true),
                    onEnd: () => setIsSpeaking(false),
                  });
                }
              }
            }
          }
        },
        onStateSync: (snapshot) => {
          petStateRef.current = snapshot;
          setPetState(snapshot);
        },
        onLog: (entry) => {
          setLogs((prev) => {
            const next = [...prev, entry];
            return next.length > MAX_LOG_ENTRIES
              ? next.slice(-MAX_LOG_ENTRIES)
              : next;
          });
        },
      },
    );
  }

  useEffect(() => {
    localBrainRef.current?.updateSettings(appSettings);
  }, [appSettings]);

  useEffect(() => {
    return () => {
      localBrainRef.current?.dispose();
      localSttRef.current?.abort();
      localTtsRef.current?.stop();
    };
  }, []);

  // P1 live voice playback / capture state
  const [isRecording, setIsRecording] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);

  // Overlay UI & native desktop state
  const [isDebugPanelOpen, setIsDebugPanelOpen] = useState(false);
  const [isQuickChatOpen, setIsQuickChatOpen] = useState(false);
  const [isHoveringDock, setIsHoveringDock] = useState(false);
  const [contextMenu, setContextMenu] = useState<ContextMenuPosition | null>(null);
  const [alwaysOnTop, setAlwaysOnTop] = useState(true);
  const [clickThroughLocked, setClickThroughLocked] = useState(false);

  // Interactive hover signals for safe click-through coordination
  const [isHoveringCharacter, setIsHoveringCharacter] = useState(false);
  const [isHoveringBubble, setIsHoveringBubble] = useState(false);
  const [isHoveringDebugPanel, setIsHoveringDebugPanel] = useState(false);
  const [isHoveringContextMenu, setIsHoveringContextMenu] = useState(false);
  const [isHoveringStatusBadge, setIsHoveringStatusBadge] = useState(false);

  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const lastAppliedClickThroughRef = useRef<boolean | null>(null);

  // P1 audio engine & uplink stream tracking refs
  const audioPlayerRef = useRef<PcmAudioPlayer | null>(null);
  const micRecorderRef = useRef<PcmMicRecorder | null>(null);
  const lastPlayedAudioTurnIdRef = useRef<string | null>(null);
  const voiceCaptureActiveRef = useRef(false);
  const uplinkStreamOpenRef = useRef(false);
  const captureAttemptSeqRef = useRef(0);

  // 1a. Manage PcmAudioPlayer & PcmMicRecorder lifecycle (StrictMode-safe)
  useEffect(() => {
    const player = new PcmAudioPlayer({
      sampleRate: PCM_SAMPLE_RATE,
      onPlayingChange: (playing) => {
        if (!playing) {
          lastPlayedAudioTurnIdRef.current = null;
        }
        setIsSpeaking(playing);
      },
      onError: (err) => {
        console.warn("[App] PcmAudioPlayer error:", err.message);
        setVoiceError(err.message);
      },
    });

    const recorder = new PcmMicRecorder({
      chunkBytes: PCM_20MS_BYTES,
      targetSampleRate: PCM_SAMPLE_RATE,
      onChunk: (chunk) => {
        if (uplinkStreamOpenRef.current) {
          client.sendBinary(chunk);
        }
      },
      onRecordingChange: (recording) => {
        setIsRecording(recording);
      },
      onError: (err) => {
        console.warn("[App] PcmMicRecorder error:", err.message);
        setVoiceError(err.message);
      },
    });

    audioPlayerRef.current = player;
    micRecorderRef.current = recorder;

    return () => {
      voiceCaptureActiveRef.current = false;
      lastPlayedAudioTurnIdRef.current = null;
      captureAttemptSeqRef.current += 1;
      recorder.dispose();
      if (uplinkStreamOpenRef.current) {
        uplinkStreamOpenRef.current = false;
        client.sendAudioEnd({ turn_id: null, reason: "aborted" });
      }
      player.dispose();
      if (audioPlayerRef.current === player) {
        audioPlayerRef.current = null;
      }
      if (micRecorderRef.current === recorder) {
        micRecorderRef.current = null;
      }
      setIsRecording(false);
      setIsSpeaking(false);
    };
  }, [client]);

  // 1b. Manage PetWsClient subscriptions & connection lifecycle
  useEffect(() => {
    setConnectionStatus(client.getStatus());
    setLogs(client.getLogs().slice(-MAX_LOG_ENTRIES));

    const unsubStatus = client.onStatusChange((status) => {
      setConnectionStatus(status);
      // Clear any stalled in-flight L2 stream & flush audio if transport drops mid-turn.
      if (status === "disconnected" || status === "reconnecting") {
        lastPlayedAudioTurnIdRef.current = null;
        audioPlayerRef.current?.flushAndStop();
        if (voiceCaptureActiveRef.current || uplinkStreamOpenRef.current) {
          voiceCaptureActiveRef.current = false;
          uplinkStreamOpenRef.current = false;
          captureAttemptSeqRef.current += 1;
          micRecorderRef.current?.stop();
        }

        const current = intentStateRef.current;
        if (current.activeL2TurnId !== null || current.isStreaming) {
          const { state: abortedState } = applyLocalAbort(current);
          const nextState: IntentTurnState = {
            ...abortedState,
            emotion:
              abortedState.emotion === "thinking" ? "idle" : abortedState.emotion,
          };
          intentStateRef.current = nextState;
          setIntentState(nextState);
        }
      }
    });

    const syncSnapshot = (snapshot: PetStateSnapshot) => {
      petStateRef.current = snapshot;
      setPetState(snapshot);
      if (snapshot.dnd_mode) {
        lastPlayedAudioTurnIdRef.current = null;
        audioPlayerRef.current?.flushAndStop();
      }
      // Only let hello_ack / state_sync update live emotion while no L2 turn is streaming.
      const current = intentStateRef.current;
      if (
        current.activeL2TurnId === null &&
        current.emotion !== snapshot.current_emotion
      ) {
        const nextState: IntentTurnState = {
          ...current,
          emotion: snapshot.current_emotion,
        };
        intentStateRef.current = nextState;
        setIntentState(nextState);
      }
    };

    const unsubHelloAck = client.onHelloAck((frame) => {
      syncSnapshot(extractStateSnapshot(frame));
    });

    const unsubStateSync = client.onStateSync((frame) => {
      syncSnapshot(extractStateSnapshot(frame));
    });

    const unsubIntent = client.onIntent((frame) => {
      const prev = intentStateRef.current;
      const result = applyIntentFrame(prev, frame);
      if (result.ignored) {
        return;
      }

      if (result.shouldFlushAudio || Boolean(frame.aborted)) {
        lastPlayedAudioTurnIdRef.current = null;
        audioPlayerRef.current?.flushAndStop();
      }

      intentStateRef.current = result.state;
      setIntentState(result.state);

      const sourceLayer = frame.source_layer ?? "L2";
      const isL1IdleSpeech =
        sourceLayer === "L1" &&
        prev.activeL2TurnId === null &&
        frame.speech_text.length > 0;
      const isNewNonL1Turn = result.shouldFlushAudio;

      if (isL1IdleSpeech || isNewNonL1Turn) {
        setBubbleMessageKey((key) => key + 1);
      }
    });

    const unsubBinaryAudio = client.onBinaryAudio((data, turnId) => {
      if (petStateRef.current.dnd_mode) {
        return;
      }
      if (
        turnId === null ||
        intentStateRef.current.abortedTurnIds.includes(turnId) ||
        client.isTurnAborted(turnId)
      ) {
        return;
      }
      if (audioPlayerRef.current?.enqueuePcm16k(data)) {
        lastPlayedAudioTurnIdRef.current = turnId;
      }
    });

    const unsubAudioEnd = client.onAudioEnd((frame) => {
      if (
        shouldFlushOnAudioEnd(frame, {
          activeAudioTurnId: client.getActiveAudioTurnId(),
          activeL2TurnId: intentStateRef.current.activeL2TurnId,
          lastPlayedAudioTurnId: lastPlayedAudioTurnIdRef.current,
        })
      ) {
        lastPlayedAudioTurnIdRef.current = null;
        audioPlayerRef.current?.flushAndStop();
      }
    });

    const unsubLog = client.onLog((entry) => {
      setLogs((prev) => {
        if (prev.length >= MAX_LOG_ENTRIES) {
          return [...prev.slice(prev.length - MAX_LOG_ENTRIES + 1), entry];
        }
        return [...prev, entry];
      });
    });

    const unsubError = client.onError((frame) => {
      console.warn(`[PetWsClient] Server error (${frame.code}): ${frame.message}`);
      if (
        frame.code === "ASR_ERROR" ||
        frame.code === "TTS_ERROR" ||
        frame.code === "UNSUPPORTED_CODEC"
      ) {
        setVoiceError(`${frame.code}: ${frame.message}`);
      }
    });

    client.connect();

    return () => {
      unsubStatus();
      unsubHelloAck();
      unsubStateSync();
      unsubIntent();
      unsubBinaryAudio();
      unsubAudioEnd();
      unsubLog();
      unsubError();
      client.disconnect();
    };
  }, [client]);

  // 2a. Subscribe to Tauri system tray click-through lock events
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;

    void tauriBridge
      .listenPlatformEvent<PlatformClickThroughLockPayload>(
        PET_PLATFORM_EVENTS.CLICK_THROUGH_LOCK_CHANGED,
        (payload) => {
          if (disposed) {
            return;
          }
          const locked = Boolean(payload?.locked);
          setClickThroughLocked(locked);
          if (locked) {
            setContextMenu(null);
            setIsHoveringContextMenu(false);
          }
        },
      )
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlisten = fn;
        }
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // 2b. Subscribe to P1 Rust env_monitor events (pet://dnd_changed & pet://system_idle)
  useEffect(() => bindOsMonitorEvents(client, tauriBridge), [client]);

  // Reset hover flags when overlays unmount so hover state can never get stuck.
  useEffect(() => {
    if (!isDebugPanelOpen) {
      setIsHoveringDebugPanel(false);
    }
  }, [isDebugPanelOpen]);

  useEffect(() => {
    if (contextMenu === null) {
      setIsHoveringContextMenu(false);
    }
  }, [contextMenu]);

  // 3. Synchronize OS click-through state safely with Tauri host
  // In Tauri runtime, Rust's precision HitRect poller manages pass-through
  // automatically (and respects tray ClickThroughLockState) so we must NOT
  // overwrite it with `setClickThrough(false)` from the frontend.
  const shouldIgnoreCursor = computeClickThroughIgnore({
    clickThroughLocked,
    isHoveringCharacter,
    isHoveringBubble,
    isHoveringDebugPanel,
    isHoveringContextMenu,
    isHoveringStatusBadge,
    isContextMenuOpen: contextMenu !== null,
    isDebugPanelOpen,
  });

  useEffect(() => {
    if (tauriBridge.isTauriRuntime()) {
      return;
    }
    if (lastAppliedClickThroughRef.current === shouldIgnoreCursor) {
      return;
    }
    lastAppliedClickThroughRef.current = shouldIgnoreCursor;
    void tauriBridge.setClickThrough(shouldIgnoreCursor);
  }, [shouldIgnoreCursor]);

  // Keep the floating pet non-focus-stealing (WS_EX_NOACTIVATE) unless the
  // user explicitly opens the inline quick-chat input to type a message.
  useEffect(() => {
    if (!tauriBridge.isTauriRuntime()) {
      return;
    }
    void tauriBridge.setWindowFocusable(isQuickChatOpen);
  }, [isQuickChatOpen]);

  // 4. Dismiss context menu on outside pointerdown, Escape, or window blur
  useEffect(() => {
    if (contextMenu === null) {
      return;
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        contextMenuRef.current &&
        target instanceof Node &&
        contextMenuRef.current.contains(target)
      ) {
        return;
      }
      setContextMenu(null);
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setContextMenu(null);
      }
    };

    const handleBlur = () => {
      setContextMenu(null);
    };

    window.addEventListener("pointerdown", handlePointerDown, true);
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", handleBlur);

    return () => {
      window.removeEventListener("pointerdown", handlePointerDown, true);
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", handleBlur);
    };
  }, [contextMenu]);

  // 5. Global keyboard shortcuts to toggle DebugPanel without disrupting text inputs
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) {
        return;
      }
      const key = event.key.toLowerCase();
      const isCtrlShiftD =
        (event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey && key === "d";
      const isAltD =
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        key === "d" &&
        !isEditableElement(event.target);

      if (isCtrlShiftD || isAltD) {
        event.preventDefault();
        setIsDebugPanelOpen((prev) => !prev);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  /* ------------------------------------------------------------------------
     User Interaction & Hardware Simulator Handlers
     ------------------------------------------------------------------------ */

  const [interactionTick, setInteractionTick] = useState(0);
  const markUserInteraction = useCallback(() => {
    setInteractionTick((n) => n + 1);
  }, []);

  const handlePetHead = useCallback(
    (intensity: number) => {
      markUserInteraction();
      if (client.isConnected()) {
        client.sendEvent("pet_head", "mouse_click", {
          intensity,
          text: null,
        });
      } else {
        localBrainRef.current?.handleEvent("pet_head", "mouse_click", {
          intensity,
          text: null,
        });
      }
    },
    [client, markUserInteraction],
  );

  const [isDraggingPet, setIsDraggingPet] = useState(false);
  const [dragPose, setDragPose] = useState<DragPose>("scruff");
  const dragPoseRef = useRef<DragPose>("scruff");
  const [edgePeek, setEdgePeek] = useState<PetEdgePeekState | null>(null);
  const edgePeekRef = useRef<PetEdgePeekState | null>(null);
  edgePeekRef.current = edgePeek;
  const edgePeekTimersRef = useRef<number[]>([]);
  const lastWalkedAtMsRef = useRef<number>(0);
  const [feedTriggerKey, setFeedTriggerKey] = useState(0);

  const clearEdgePeekTimers = useCallback(() => {
    for (const id of edgePeekTimersRef.current) {
      window.clearTimeout(id);
    }
    edgePeekTimersRef.current = [];
  }, []);

  useEffect(() => {
    return () => {
      clearEdgePeekTimers();
    };
  }, [clearEdgePeekTimers]);

  const emitPlayfulReaction = useCallback(
    (
      emotion: PetStateSnapshot["current_emotion"],
      action: "none" | "nod" | "shake_head" | "bounce" | "wiggle" | "sleep_curl",
      text: string,
    ) => {
      const { state: next } = applyIntentFrame(intentStateRef.current, {
        type: "intent",
        turn_id: `local-touch-${Date.now()}`,
        source_layer: "L1",
        emotion,
        action,
        speech_text: text,
        is_final: true,
      });
      intentStateRef.current = next;
      setIntentState(next);
      setBubbleMessageKey((seq) => seq + 1);
    },
    [],
  );

  const returnFromEdgePeek = useCallback(
    (byUserClick: boolean) => {
      const current = edgePeekRef.current;
      clearEdgePeekTimers();
      setEdgePeek(null);
      setShowEdgeDndPrompt(false);
      if (current) {
        if (current.side === "bottom") {
          void tauriBridge.detachWindowPerch();
        } else {
          void tauriBridge.moveToScreenEdge(current.side, -0.35);
        }
      }
      emitPlayfulReaction(
        "happy",
        "bounce",
        byUserClick
          ? "好吧…看在你主动叫本喵的份上，回来陪你啦喵！🐾"
          : "确认安全！本喵重新登台喵~ 🐾",
      );
    },
    [clearEdgePeekTimers, emitPlayfulReaction],
  );

  const triggerFlailEscapeAndPeek = useCallback(
    (preferredSide: "left" | "right" | "nearest" = "nearest") => {
      clearEdgePeekTimers();
      emitPlayfulReaction("surprised", "wiggle", "哼！本喵溜啦！！");
      void tauriBridge.moveToScreenEdge(preferredSide, 1.06).then((resolvedSide) => {
        const t1 = window.setTimeout(() => {
          void tauriBridge.moveToScreenEdge(resolvedSide, 0.04);
          setEdgePeek({ side: resolvedSide, pose: "timid" });
          emitPlayfulReaction("shy", "none", "悄悄瞄一眼…安全了吗喵？");
          const t2 = window.setTimeout(() => {
            if (edgePeekRef.current) {
              returnFromEdgePeek(false);
            }
          }, 6500);
          edgePeekTimersRef.current.push(t2);
        }, 1200);
        edgePeekTimersRef.current.push(t1);
      });
    },
    [clearEdgePeekTimers, emitPlayfulReaction, returnFromEdgePeek],
  );

  const handleDragStart = useCallback(() => {
    markUserInteraction();
    setContextMenu(null);
    if (edgePeekRef.current) {
      clearEdgePeekTimers();
      setEdgePeek(null);
    }
    const wasWalkingOrSide =
      roamStateRef.current.mode === "walking" ||
      Date.now() - lastWalkedAtMsRef.current < 1600;
    const reaction = selectDragReaction(wasWalkingOrSide, Math.random(), {
      currentEmotion: intentStateRef.current.emotion,
      sleepStage:
        intentStateRef.current.emotion === "sleepy" ? "drowsy" : "awake",
    });
    dragPoseRef.current = reaction.pose;
    setDragPose(reaction.pose);
    setIsDraggingPet(true);
    emitPlayfulReaction(reaction.emotion, reaction.action, reaction.text);
    void tauriBridge.startWindowDrag();
  }, [clearEdgePeekTimers, emitPlayfulReaction, markUserInteraction]);

  const handleTouchZone = useCallback(
    (zone: PetBodyZone, isDoubleTap: boolean) => {
      if (zone === "head") {
        // Head pats are already handled via onPetHead (L1/L2 pipeline).
        return;
      }
      markUserInteraction();
      if (zone === "ears") {
        emitPlayfulReaction(
          isDoubleTap ? "happy" : "shy",
          "wiggle",
          isDoubleTap
            ? "耳朵要起飞啦喵~ 呼呼~ ✨"
            : "哎呀别捏我耳朵啦，痒痒的喵~ ✨",
        );
      } else if (zone === "bell") {
        emitPlayfulReaction(
          "listening",
          "wiggle",
          isDoubleTap ? "叮铃叮铃~ 我一直在听呢喵！🔔" : "叮铃~ 叫我有事吗喵？🔔",
        );
      } else if (zone === "belly") {
        emitPlayfulReaction(
          isDoubleTap ? "shy" : "surprised",
          "bounce",
          isDoubleTap ? "呜呜肚皮不能一直挠啦，好痒喵！" : "哇！肚皮好痒别乱戳喵~",
        );
      } else if (zone === "tail") {
        emitPlayfulReaction(
          "surprised",
          "wiggle",
          "尾巴是猫咪的开关，不许随便捏喵！",
        );
      }
    },
    [emitPlayfulReaction, markUserInteraction],
  );

  const handleRubHead = useCallback(() => {
    markUserInteraction();
    emitPlayfulReaction("shy", "wiggle", "呼噜呼噜~ 铲屎官手法真好喵 ♥");
  }, [emitPlayfulReaction, markUserInteraction]);

  const handleFeedFish = useCallback(() => {
    markUserInteraction();
    setContextMenu(null);
    setFeedTriggerKey((k) => k + 1);
    const lines = [
      "咔嚓咔嚓~ 小鱼干真香喵！🐟",
      "谢谢铲屎官投喂！亲密度 +1 ♥",
      "好吃到耳朵起飞~ 再来一条喵！🐟",
    ];
    const line = lines[Math.floor(Math.random() * lines.length)] ?? lines[0];
    emitPlayfulReaction("happy", "bounce", line);
  }, [emitPlayfulReaction, markUserInteraction]);

  const handleFilesDropped = useCallback(
    (fileNames: string[]) => {
      if (fileNames.length === 0) {
        return;
      }
      markUserInteraction();
      const first = fileNames[0];
      const ext = first.split(".").pop()?.toLowerCase() ?? "";
      let reply = `哇，这是「${first}」吗？我帮你看着喵~`;
      if (["ts", "tsx", "js", "py", "rs", "cpp", "c", "h", "go", "java"].includes(ext)) {
        reply = `让我瞅瞅「${first}」有没有 Bug 喵~ 🧐`;
      } else if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext)) {
        reply = `哇，好看的图片「${first}」喵！🖼️`;
      } else if (["md", "txt", "pdf", "doc", "docx"].includes(ext)) {
        reply = `好多字呀「${first}」，需要我陪你一起看吗喵？📄`;
      } else if (fileNames.length > 1) {
        reply = `一口气扔给我 ${fileNames.length} 个文件，猫爪接不过来啦喵~`;
      }
      emitPlayfulReaction("thinking", "nod", reply);
    },
    [emitPlayfulReaction, markUserInteraction],
  );

  const handleOpenContextMenu = useCallback((pos: ContextMenuPosition) => {
    const viewportW =
      typeof window !== "undefined" ? window.innerWidth : 280;
    const viewportH =
      typeof window !== "undefined" ? window.innerHeight : 310;
    setContextMenu(clampMenuPosition(pos.x, pos.y, viewportW, viewportH));
  }, []);

  const handleStatusBadgeContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      event.preventDefault();
      event.stopPropagation();
      handleOpenContextMenu({ x: event.clientX, y: event.clientY });
    },
    [handleOpenContextMenu],
  );

  const handleToggleDebugPanel = useCallback(() => {
    if (tauriBridge.isTauriRuntime()) {
      void tauriBridge.openSettingsWindow();
      return;
    }
    setIsDebugPanelOpen((prev) => !prev);
  }, []);

  const handleCloseDebugPanel = useCallback(() => {
    setIsDebugPanelOpen(false);
  }, []);

  const handleReconnect = useCallback(() => {
    client.disconnect();
    client.connect();
  }, [client]);

  const handleSaveAppSettings = useCallback(
    (next: PetAppSettings) => {
      setAppSettings(next);
      savePetAppSettings(next);
      localBrainRef.current?.updateSettings(next);
      localTtsRef.current?.updateSettings(next.voice, {
        baseUrl: next.llmBaseUrl,
        apiKey: next.llmApiKey,
      });
      void tauriBridge.broadcastSettingsUpdated();
      if (!injectedClient && next.wsUrl !== client.url) {
        client.disconnect();
        setClient(
          new PetWsClient({
            url: next.wsUrl,
            maxLogEntries: MAX_LOG_ENTRIES,
          }),
        );
      }
    },
    [client, injectedClient],
  );

  // Keep LocalSpeechSynthesizer synchronized with initial and cross-window updated voice settings
  useEffect(() => {
    localTtsRef.current?.updateSettings(appSettings.voice, {
      baseUrl: appSettings.llmBaseUrl,
      apiKey: appSettings.llmApiKey,
    });
  }, [appSettings]);

  const handleClearLogs = useCallback(() => {
    client.clearLogs();
    setLogs([]);
  }, [client]);

  const handleSendEvent = useCallback(
    (name: EventName, source: string, payload?: EventPayload) => {
      if (client.isConnected()) {
        client.sendEvent(name, source, payload);
      } else {
        localBrainRef.current?.handleEvent(name, source, payload);
      }
    },
    [client],
  );

  const handleSendText = useCallback(
    (text: string) => {
      markUserInteraction();
      void audioPlayerRef.current?.resume();
      if (client.isConnected()) {
        client.sendTextInput(text, "debug_panel");
      } else {
        localBrainRef.current?.handleEvent("text_input", "debug_panel", {
          text,
        });
      }
    },
    [client, markUserInteraction],
  );

  const triggerLocalBargeIn = useCallback(
    (reason: AbortReason = "user_barge_in"): string | null => {
      // 1. Synchronous <10ms local Web Audio & Web Speech TTS mute before any round-trip.
      lastPlayedAudioTurnIdRef.current = null;
      audioPlayerRef.current?.flushAndStop();
      localTtsRef.current?.stop();
      setIsSpeaking(false);

      // 2. Capture active turn from either L2 intent stream or downlink audio stream.
      const activeIntentTurnId = intentStateRef.current.activeL2TurnId;
      const activeAudioTurnId = client.getActiveAudioTurnId();
      const targetTurnId = activeIntentTurnId ?? activeAudioTurnId;

      if (activeAudioTurnId !== null && activeAudioTurnId !== targetTurnId) {
        client.markTurnAborted(activeAudioTurnId);
      }

      // 3. Synchronously update intent reducer BEFORE emitting `abort` to prevent in-flight races.
      const { state: nextState } = applyLocalAbort(
        intentStateRef.current,
        targetTurnId,
      );
      intentStateRef.current = nextState;
      setIntentState(nextState);

      // 4. Mark turn aborted in client & emit `abort` frame (or cancel local brain turn).
      if (client.isConnected()) {
        client.sendAbort(targetTurnId, reason);
      } else {
        localBrainRef.current?.abortActiveTurn(reason);
      }
      return targetTurnId;
    },
    [client],
  );

  const handleAbort = useCallback(() => {
    triggerLocalBargeIn("user_barge_in");
  }, [triggerLocalBargeIn]);

  const handleStopVoiceCapture = useCallback(() => {
    if (localSttRef.current?.isActive) {
      voiceCaptureActiveRef.current = false;
      localSttRef.current.stop();
      setIsRecording(false);
      return;
    }

    if (
      !voiceCaptureActiveRef.current &&
      !uplinkStreamOpenRef.current &&
      !micRecorderRef.current?.isRecording
    ) {
      return;
    }

    captureAttemptSeqRef.current += 1;
    voiceCaptureActiveRef.current = false;

    // Stop mic first so any buffered remainder flushes via onChunk -> sendBinary before audio_end.
    micRecorderRef.current?.stop();

    if (uplinkStreamOpenRef.current) {
      uplinkStreamOpenRef.current = false;
      client.sendAudioEnd({ turn_id: null, reason: "speech_end" });
    }
  }, [client]);

  const handleStartVoiceCapture = useCallback(() => {
    if (voiceCaptureActiveRef.current) {
      return;
    }

    markUserInteraction();
    setVoiceError(null);
    // Immediate <10ms barge-in mute before starting a new uplink voice turn.
    triggerLocalBargeIn("user_barge_in");
    void audioPlayerRef.current?.resume();

    // Standalone / Direct AI mode: use browser/WebView Web Speech API STT when pet-core is offline.
    if (!client.isConnected()) {
      const stt = localSttRef.current;
      if (!stt) {
        setVoiceError("本地语音识别尚未就绪");
        return;
      }
      voiceCaptureActiveRef.current = true;
      const started = stt.start({
        onStart: () => {
          setIsRecording(true);
          const listeningState: IntentTurnState = {
            ...intentStateRef.current,
            emotion: "listening",
          };
          intentStateRef.current = listeningState;
          setIntentState(listeningState);
        },
        onResult: (transcript) => {
          voiceCaptureActiveRef.current = false;
          setIsRecording(false);
          localBrainRef.current?.handleEvent("text_input", "voice_ptt", {
            text: transcript,
          });
        },
        onError: (msg) => {
          voiceCaptureActiveRef.current = false;
          setIsRecording(false);
          setVoiceError(msg);
          if (intentStateRef.current.emotion === "listening") {
            const idleState: IntentTurnState = {
              ...intentStateRef.current,
              emotion: "idle",
            };
            intentStateRef.current = idleState;
            setIntentState(idleState);
          }
        },
        onEnd: () => {
          voiceCaptureActiveRef.current = false;
          setIsRecording(false);
          if (intentStateRef.current.emotion === "listening") {
            const idleState: IntentTurnState = {
              ...intentStateRef.current,
              emotion: "idle",
            };
            intentStateRef.current = idleState;
            setIntentState(idleState);
          }
        },
      });
      if (!started) {
        voiceCaptureActiveRef.current = false;
        setIsRecording(false);
      }
      return;
    }

    const recorder = micRecorderRef.current;
    if (!recorder) {
      const msg = "麦克风录制器尚未就绪";
      console.warn(`[App] ${msg}`);
      setVoiceError(msg);
      return;
    }

    const attemptSeq = ++captureAttemptSeqRef.current;
    voiceCaptureActiveRef.current = true;

    const negotiated = client.getNegotiatedAudio();
    const frameMs = negotiated?.frame_ms === 60 ? 60 : 20;
    const startedFrame = client.sendAudioStart({
      turn_id: null,
      codec: "pcm_16k",
      sample_rate: PCM_SAMPLE_RATE,
      channels: PCM_CHANNELS,
      frame_ms: frameMs,
    });

    if (!startedFrame) {
      voiceCaptureActiveRef.current = false;
      setVoiceError("发送 audio_start 失败，请检查 WebSocket 连接");
      return;
    }

    uplinkStreamOpenRef.current = true;

    void recorder.start().then((started) => {
      if (started) {
        return;
      }
      // Close uplink stream cleanly if mic startup failed while user was still holding PTT.
      if (captureAttemptSeqRef.current === attemptSeq) {
        voiceCaptureActiveRef.current = false;
        if (uplinkStreamOpenRef.current) {
          uplinkStreamOpenRef.current = false;
          client.sendAudioEnd({ turn_id: null, reason: "error" });
        }
        setVoiceError(
          (prev) => prev ?? "麦克风不可用，请检查权限或使用“模拟语音输入”",
        );
      }
    });
  }, [client, markUserInteraction, triggerLocalBargeIn]);

  const handleSimulateVoiceInput = useCallback(() => {
    markUserInteraction();
    if (voiceCaptureActiveRef.current || uplinkStreamOpenRef.current) {
      handleStopVoiceCapture();
    }

    setVoiceError(null);
    // Immediate <10ms barge-in mute before emitting simulated uplink audio.
    triggerLocalBargeIn("user_barge_in");
    void audioPlayerRef.current?.resume();

    if (!client.isConnected()) {
      localBrainRef.current?.handleEvent("text_input", "voice_sim", {
        text: "你好，今天天气真不错",
      });
      return;
    }

    const syntheticPcm = generateSyntheticTestSpeechPcm(
      SIMULATED_SPEECH_DURATION_MS,
    );
    const frames = slicePcmIntoFrames(syntheticPcm, PCM_20MS_BYTES);

    const started = client.sendAudioStart({
      turn_id: null,
      codec: "pcm_16k",
      sample_rate: PCM_SAMPLE_RATE,
      channels: PCM_CHANNELS,
      frame_ms: 20,
    });
    if (!started) {
      setVoiceError("发送模拟语音 audio_start 失败");
      return;
    }

    for (const frame of frames) {
      client.sendBinary(frame);
    }

    client.sendAudioEnd({
      turn_id: null,
      reason: "speech_end",
    });
  }, [client, handleStopVoiceCapture, markUserInteraction, triggerLocalBargeIn]);

  const handleMenuToggleAlwaysOnTop = useCallback(() => {
    setContextMenu(null);
    setAlwaysOnTop((prev) => {
      const next = !prev;
      void tauriBridge.setAlwaysOnTop(next);
      return next;
    });
  }, []);

  const isSleepy = intentState.emotion === "sleepy";

  const handleToggleSleep = useCallback(() => {
    setContextMenu(null);
    if (isSleepy) {
      markUserInteraction();
      handleSendEvent("dnd_changed", "quick_dock", {
        enabled: false,
        reason: "wake_from_sleep",
      });
      handleSendEvent("system_idle", "quick_dock", {
        enabled: false,
        idle_seconds: 0,
      });
    } else {
      handleSendEvent("dnd_changed", "quick_dock", {
        enabled: true,
        reason: "sleep_quiet_mode",
      });
      handleSendEvent("system_idle", "quick_dock", {
        enabled: true,
        idle_seconds: 900,
      });
    }
  }, [handleSendEvent, isSleepy, markUserInteraction]);

  // 6a. Auto-decay transient emotions back to "idle" once streaming/voice/drag settles.
  useEffect(() => {
    const decayMs = getEmotionDecayMs(intentState.emotion);
    if (
      decayMs === null ||
      intentState.isStreaming ||
      isSpeaking ||
      isRecording ||
      isDraggingPet
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      const current = intentStateRef.current;
      if (current.isStreaming || current.emotion !== intentState.emotion) {
        return;
      }
      const nextState: IntentTurnState = {
        ...current,
        emotion: "idle",
      };
      intentStateRef.current = nextState;
      setIntentState(nextState);
    }, decayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    intentState.emotion,
    intentState.actionSeq,
    intentState.isStreaming,
    isSpeaking,
    isRecording,
    isDraggingPet,
    interactionTick,
  ]);

  // 6b. Auto-nap: softly drift into "sleepy" after 3 minutes of zero interaction.
  useEffect(() => {
    if (
      intentState.emotion !== "idle" ||
      petState.dnd_mode ||
      intentState.isStreaming ||
      isSpeaking ||
      isRecording ||
      isDraggingPet ||
      isQuickChatOpen
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      const current = intentStateRef.current;
      if (
        current.isStreaming ||
        current.emotion !== "idle" ||
        petStateRef.current.dnd_mode
      ) {
        return;
      }
      const nextState: IntentTurnState = {
        ...current,
        emotion: "sleepy",
      };
      intentStateRef.current = nextState;
      setIntentState(nextState);
    }, AUTO_NAP_IDLE_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    intentState.emotion,
    intentState.isStreaming,
    petState.dnd_mode,
    isSpeaking,
    isRecording,
    isDraggingPet,
    isQuickChatOpen,
    interactionTick,
  ]);

  // 6b-2. Two-stage sleep progression: Stage 1 sitting drowsy -> Stage 2 lying deep sleep (curl / loaf)
  const [sleepStage, setSleepStage] = useState<SleepStage>("awake");
  const [deepSleepPose, setDeepSleepPose] = useState<DeepSleepPose>(() =>
    selectDeepSleepPose(),
  );

  useEffect(() => {
    if (intentState.emotion !== "sleepy") {
      setSleepStage("awake");
      return;
    }
    setSleepStage("drowsy");
    const timer = window.setTimeout(() => {
      if (intentStateRef.current.emotion !== "sleepy") {
        return;
      }
      setDeepSleepPose(selectDeepSleepPose());
      setSleepStage("deep");
      if (resolveCostumePreset(appSettings.costume) !== "classic") {
        emitPlayfulReaction(
          "sleepy",
          "sleep_curl",
          "先把礼服和帽子脱下来收好，舒舒服服趴下睡一觉喵~ 💤",
        );
      }
    }, DEEP_SLEEP_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [appSettings.costume, emitPlayfulReaction, intentState.emotion]);

  const handleCycleSleepPose = useCallback(() => {
    setContextMenu(null);
    if (intentStateRef.current.emotion !== "sleepy") {
      return;
    }
    if (sleepStage !== "deep") {
      setDeepSleepPose(selectDeepSleepPose());
      setSleepStage("deep");
      if (resolveCostumePreset(appSettings.costume) !== "classic") {
        emitPlayfulReaction(
          "sleepy",
          "sleep_curl",
          "先把礼服和帽子脱下来收好，舒舒服服趴下睡一觉喵~ 💤",
        );
      }
    } else {
      setDeepSleepPose((prev) => (prev === "curl" ? "loaf" : "curl"));
    }
  }, [appSettings.costume, emitPlayfulReaction, sleepStage]);

  // 6c. Passive bottom/side screen-edge dock & window-rim perching (with Yes/No DND confirm prompt)
  const [isPerchedOnWindow, setIsPerchedOnWindow] = useState(false);
  const [showEdgeDndPrompt, setShowEdgeDndPrompt] = useState(false);

  const edgeDndPromptActions: readonly SpeechBubbleAction[] | undefined =
    showEdgeDndPrompt
      ? [
          {
            id: "dnd-yes",
            label: "是",
            primary: true,
            onClick: () => {
              setShowEdgeDndPrompt(false);
              handleSendEvent("dnd_changed", "edge_dock_prompt", {
                enabled: true,
                reason: "edge_dock_confirm",
              });
              emitPlayfulReaction(
                "listening",
                "none",
                "好哒，本喵开启免打扰安静陪着你，有事随时叫我喵~",
              );
            },
          },
          {
            id: "dnd-no",
            label: "否",
            onClick: () => {
              setShowEdgeDndPrompt(false);
              emitPlayfulReaction(
                "happy",
                "none",
                "收到！那我就在边上好奇陪你聊天喵~",
              );
            },
          },
        ]
      : undefined;

  useEffect(() => {
    void tauriBridge.setWindowPerchEnabled(true);
    let disposed = false;
    let unlistenPerch: UnlistenFn | null = null;
    let unlistenEdgeDock: UnlistenFn | null = null;

    void tauriBridge
      .listenPlatformEvent<WindowPerchChangedPayload>(
        PET_PLATFORM_EVENTS.WINDOW_PERCH_CHANGED,
        (payload) => {
          if (disposed || !payload) {
            return;
          }
          const perched = Boolean(payload.perched);
          setIsPerchedOnWindow(perched);
          if (!perched) {
            setShowEdgeDndPrompt(false);
          } else {
            const title = payload.window_title?.trim() ?? "";
            // Bottom-of-screen docking is handled with its own DND confirm prompt via SCREEN_EDGE_DOCKED
            if (title !== "屏幕底部") {
              emitPlayfulReaction(
                "happy",
                "bounce",
                "正好趴在窗口边缘看你忙活喵~ 🐾",
              );
            }
          }
        },
      )
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenPerch = fn;
        }
      });

    void tauriBridge
      .listenPlatformEvent<ScreenEdgeDockedPayload>(
        PET_PLATFORM_EVENTS.SCREEN_EDGE_DOCKED,
        (payload) => {
          if (disposed || !payload) {
            return;
          }
          clearEdgePeekTimers();
          setEdgePeek({ side: payload.edge, pose: "normal" });
          if (!petStateRef.current.dnd_mode) {
            setShowEdgeDndPrompt(true);
            emitPlayfulReaction(
              "listening",
              "none",
              payload.edge === "bottom"
                ? "我两只爪爪扒在屏幕底边好奇看你~ 要开启免打扰吗喵？"
                : "我躲到屏边探头看你啦~ 要开启免打扰吗喵？",
            );
          } else {
            emitPlayfulReaction(
              "listening",
              "none",
              payload.edge === "bottom"
                ? "本喵乖乖扒在屏幕底边安静陪你喵~"
                : "本喵乖乖在屏边安静探头陪你喵~",
            );
          }
        },
      )
      .then((fn) => {
        if (disposed) {
          fn();
        } else {
          unlistenEdgeDock = fn;
        }
      });

    return () => {
      disposed = true;
      unlistenPerch?.();
      unlistenEdgeDock?.();
    };
  }, [clearEdgePeekTimers, emitPlayfulReaction]);

  // 6d. Phase 2 autonomous desktop roaming (native 60Hz smooth Rust movement + 4-frame walk cycle)
  const roamingEnabled = appSettings.roamingEnabled !== false;
  const roamStateRef = useRef<RoamState>(createInitialRoamState(40));
  const lastSentRoamVxRef = useRef(0);
  const [roamUi, setRoamUi] = useState<{
    isWalking: boolean;
    facing: -1 | 1;
    walkPhaseRad: number;
    previewOffsetX: number;
  }>({
    isWalking: false,
    facing: 1,
    walkPhaseRad: 0,
    previewOffsetX: 0,
  });

  const canRoamNow =
    roamingEnabled &&
    !isPerchedOnWindow &&
    edgePeek === null &&
    intentState.emotion === "idle" &&
    !petState.dnd_mode &&
    !intentState.isStreaming &&
    !isSpeaking &&
    !isRecording &&
    !isDraggingPet &&
    !isHoveringCharacter &&
    !isHoveringDock &&
    !isQuickChatOpen &&
    !isDebugPanelOpen &&
    contextMenu === null;
  const canRoamRef = useRef(canRoamNow);
  canRoamRef.current = canRoamNow;

  useEffect(() => {
    let disposed = false;
    let unlistenEdge: UnlistenFn | null = null;
    if (tauriBridge.isTauriRuntime()) {
      void tauriBridge
        .listenPlatformEvent<RoamEdgeHitPlatformPayload>(
          PET_PLATFORM_EVENTS.ROAM_EDGE_HIT,
          (payload) => {
            if (disposed || !payload) {
              return;
            }
            const nextFacing: -1 | 1 = payload.facing < 0 ? -1 : 1;
            // 35% natural chance to pause at the screen edge and peek playfully before returning
            if (canRoamRef.current && Math.random() < 0.35) {
              const side: "left" | "right" = nextFacing > 0 ? "left" : "right";
              const pose = Math.random() < 0.65 ? "normal" : "timid";
              roamStateRef.current = createInitialRoamState(55);
              lastSentRoamVxRef.current = 0;
              void tauriBridge.setRoamVelocity(0);
              setRoamUi((prev) => ({ ...prev, isWalking: false, facing: nextFacing }));
              void tauriBridge.moveToScreenEdge(side, 0.04);
              setEdgePeek({ side, pose });
              emitPlayfulReaction(
                pose === "timid" ? "shy" : "listening",
                "none",
                pose === "timid"
                  ? "走到屏边啦…悄悄瞄一眼你在干嘛喵？"
                  : "散步到屏边，探个头陪你呀喵~",
              );
              clearEdgePeekTimers();
              const autoReturn = window.setTimeout(() => {
                returnFromEdgePeek(false);
              }, 6500);
              edgePeekTimersRef.current.push(autoReturn);
              return;
            }
            roamStateRef.current = {
              ...roamStateRef.current,
              facing: nextFacing,
            };
            lastSentRoamVxRef.current =
              nextFacing * roamStateRef.current.speedPxPerSec;
            setRoamUi((prev) => ({
              ...prev,
              facing: nextFacing,
            }));
          },
        )
        .then((fn) => {
          if (disposed) {
            fn();
          } else {
            unlistenEdge = fn;
          }
        });
    }

    let lastMs = Date.now();
    const timer = window.setInterval(() => {
      const now = Date.now();
      const dtSec = Math.min(0.1, Math.max(0.01, (now - lastMs) / 1000));
      lastMs = now;

      const { state: next, deltaX } = stepRoamState(
        roamStateRef.current,
        dtSec,
        canRoamRef.current,
      );
      roamStateRef.current = next;

      if (next.mode === "walking") {
        lastWalkedAtMsRef.current = now;
        if (tauriBridge.isTauriRuntime()) {
          const targetVx = next.facing * next.speedPxPerSec;
          if (lastSentRoamVxRef.current !== targetVx) {
            lastSentRoamVxRef.current = targetVx;
            void tauriBridge.setRoamVelocity(targetVx);
          }
          setRoamUi((prev) => ({
            ...prev,
            isWalking: true,
            facing: roamStateRef.current.facing,
            walkPhaseRad: next.walkPhaseRad,
          }));
        } else {
          // Pure browser preview: patrol smoothly within [-96, +96] px
          setRoamUi((prev) => {
            const rawX = prev.previewOffsetX + deltaX;
            const hitLeft = rawX <= -96;
            const hitRight = rawX >= 96;
            if (hitLeft || hitRight) {
              roamStateRef.current = bounceRoamEdge(
                roamStateRef.current,
                hitLeft,
                hitRight,
              );
            }
            return {
              isWalking: true,
              facing: roamStateRef.current.facing,
              walkPhaseRad: next.walkPhaseRad,
              previewOffsetX: Math.max(-96, Math.min(96, rawX)),
            };
          });
        }
      } else {
        if (tauriBridge.isTauriRuntime() && lastSentRoamVxRef.current !== 0) {
          lastSentRoamVxRef.current = 0;
          void tauriBridge.setRoamVelocity(0);
        }
        setRoamUi((prev) =>
          prev.isWalking || prev.walkPhaseRad !== 0
            ? {
                ...prev,
                isWalking: false,
                facing: next.facing,
                walkPhaseRad: 0,
              }
            : prev,
        );
      }
    }, 33);

    return () => {
      disposed = true;
      unlistenEdge?.();
      window.clearInterval(timer);
      if (tauriBridge.isTauriRuntime() && lastSentRoamVxRef.current !== 0) {
        lastSentRoamVxRef.current = 0;
        void tauriBridge.setRoamVelocity(0);
      }
    };
  }, []);

  const activeCostumePreset = resolveCostumePreset(appSettings.costume);

  const handleSelectCostumePreset = useCallback(
    (nextPreset: Exclude<PetCostumePreset, "custom">) => {
      setContextMenu(null);
      markUserInteraction();
      const nextCostume = { ...COSTUME_PRESETS[nextPreset] };
      handleSaveAppSettings({
        ...appSettings,
        costume: nextCostume,
      });
      const line =
        nextPreset === "nova_gentleman"
          ? "戴上绯红礼帽与单片眼镜，本喵现在是 NOVA 剧场绅士喵！🎩"
          : nextPreset === "nova_lady"
            ? "换上维多利亚短披肩和玫瑰羽帽，今天优雅登场喵~ 🌹"
            : "换回经典蝙蝠侠奶牛猫造型啦，轻松自在喵！🐱";
      emitPlayfulReaction("happy", "bounce", line);
    },
    [appSettings, emitPlayfulReaction, handleSaveAppSettings, markUserInteraction],
  );

  // Subscribe to Rust drag-shake, drag-end, native file-drop, and cross-window settings sync events
  useEffect(() => {
    let disposed = false;
    const unlisteners: UnlistenFn[] = [];

    const register = async () => {
      const u1 = await tauriBridge.listenPlatformEvent<void>(
        PET_PLATFORM_EVENTS.WINDOW_SHAKEN,
        () => {
          if (!disposed) {
            emitPlayfulReaction("dizzy", "wiggle", "哇哇哇晃得头好晕喵~ 😵‍💫");
          }
        },
      );
      const u2 = await tauriBridge.listenPlatformEvent<void>(
        PET_PLATFORM_EVENTS.WINDOW_DRAG_ENDED,
        () => {
          if (!disposed) {
            setIsDraggingPet(false);
            const current = intentStateRef.current;
            if (current.emotion === "dizzy") {
              return;
            }
            if (dragPoseRef.current === "flail") {
              triggerFlailEscapeAndPeek("nearest");
            } else if (dragPoseRef.current === "pout") {
              emitPlayfulReaction("shy", "none", "哼，下次不许随便拎本喵啦！");
            } else {
              emitPlayfulReaction("happy", "bounce", "安全着陆喵~ 🐾");
            }
          }
        },
      );
      const u3 = await tauriBridge.listenPlatformEvent<FilesDroppedPlatformPayload>(
        PET_PLATFORM_EVENTS.FILES_DROPPED,
        (payload) => {
          if (!disposed && payload && Array.isArray(payload.files)) {
            handleFilesDropped(payload.files);
          }
        },
      );
      const u4 = await tauriBridge.listenPlatformEvent<void>(
        PET_PLATFORM_EVENTS.SETTINGS_UPDATED,
        () => {
          if (!disposed) {
            const reloaded = loadPetAppSettings();
            setAppSettings(reloaded);
            localBrainRef.current?.updateSettings(reloaded);
            if (!injectedClient && reloaded.wsUrl !== client.url) {
              client.disconnect();
              setClient(
                new PetWsClient({
                  url: reloaded.wsUrl,
                  maxLogEntries: MAX_LOG_ENTRIES,
                }),
              );
            }
          }
        },
      );

      if (disposed) {
        u1();
        u2();
        u3();
        u4();
      } else {
        unlisteners.push(u1, u2, u3, u4);
      }
    };

    void register();
    return () => {
      disposed = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [
    client,
    emitPlayfulReaction,
    handleFilesDropped,
    injectedClient,
    triggerFlailEscapeAndPeek,
  ]);

  // Safety auto-clear for isDraggingPet:
  // - In any runtime (including Tauri), if the user releases the mouse or moves with
  //   left button unpressed, immediately clear isDraggingPet so it can never get stuck.
  // - In non-Tauri browser preview (no native drag-end event), also auto-clear after 900ms.
  useEffect(() => {
    if (!isDraggingPet) {
      return;
    }
    const clearDrag = () => setIsDraggingPet(false);
    const handlePointerMoveGuard = (event: PointerEvent) => {
      if ((event.buttons & 1) === 0) {
        setIsDraggingPet(false);
      }
    };
    window.addEventListener("pointerup", clearDrag);
    window.addEventListener("mouseup", clearDrag);
    window.addEventListener("pointermove", handlePointerMoveGuard);
    const timer = tauriBridge.isTauriRuntime()
      ? null
      : window.setTimeout(clearDrag, 900);
    return () => {
      window.removeEventListener("pointerup", clearDrag);
      window.removeEventListener("mouseup", clearDrag);
      window.removeEventListener("pointermove", handlePointerMoveGuard);
      if (timer !== null) {
        window.clearTimeout(timer);
      }
    };
  }, [isDraggingPet]);

  const handleHtmlDragOver = useCallback((event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault();
  }, []);

  const handleHtmlDrop = useCallback(
    (event: ReactDragEvent<HTMLDivElement>) => {
      event.preventDefault();
      const files = Array.from(event.dataTransfer?.files ?? []).map((f) => f.name);
      if (files.length > 0) {
        handleFilesDropped(files);
      }
    },
    [handleFilesDropped],
  );

  const isLocalMode =
    connectionStatus === "reconnecting" || connectionStatus === "disconnected";

  // Keep QuickActionDock open with a 650ms grace delay so users can move smoothly
  // from the pet down onto any toolbar button without it vanishing mid-motion.
  const isDockHovered =
    isHoveringCharacter || isHoveringDock || isHoveringBubble;
  const [isDockVisible, setIsDockVisible] = useState(false);

  useEffect(() => {
    if (isDockHovered || isQuickChatOpen || isRecording || intentState.isStreaming || isSpeaking) {
      setIsDockVisible(true);
      return;
    }
    const timer = window.setTimeout(() => {
      setIsDockVisible(false);
    }, 650);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    isDockHovered,
    isQuickChatOpen,
    isRecording,
    intentState.isStreaming,
    isSpeaking,
  ]);

  const isSettingsWindow =
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("window") === "settings";

  // Report tight interactive bounding rects to Rust for precision transparent click-through
  useEffect(() => {
    if (!tauriBridge.isTauriRuntime() || isSettingsWindow) {
      return;
    }

    const syncHitRects = () => {
      const rects: HitRect[] = [];

      // Tight pet silhouette box inside PetCanvas (avoids blocking clicks on transparent margins)
      const canvasEl = document.querySelector<HTMLElement>('[data-testid="pet-canvas"]');
      if (canvasEl) {
        const r = canvasEl.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          const insetX = r.width * 0.14;
          const insetY = r.height * 0.08;
          rects.push({
            x: r.left + insetX,
            y: r.top + insetY,
            width: Math.max(20, r.width - insetX * 2),
            height: Math.max(20, r.height - insetY * 1.4),
          });
        }
      }

      // Active visible UI overlays (bubble, dock, chat bar, status pill, context menu)
      const nodes = document.querySelectorAll<HTMLElement>('[data-pet-interactive="true"]');
      nodes.forEach((node) => {
        const r = node.getBoundingClientRect();
        if (r.width > 1 && r.height > 1) {
          rects.push({
            x: r.left,
            y: r.top,
            width: r.width,
            height: r.height,
          });
        }
      });

      void tauriBridge.updateHitRects(rects);
    };

    const raf = window.requestAnimationFrame(syncHitRects);
    const timer = window.setInterval(syncHitRects, 250);
    window.addEventListener("resize", syncHitRects);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearInterval(timer);
      window.removeEventListener("resize", syncHitRects);
    };
  }, [
    contextMenu,
    intentState.bubbleText,
    intentState.isStreaming,
    isDebugPanelOpen,
    isDockVisible,
    isQuickChatOpen,
    isSettingsWindow,
  ]);

  const displayPetState = useMemo<PetStateSnapshot>(
    () => ({
      ...petState,
      current_emotion: intentState.emotion,
    }),
    [petState, intentState.emotion],
  );

  const isThinking =
    intentState.isStreaming && intentState.emotion === "thinking";
  const canvasWidth = isDebugPanelOpen
    ? COMPACT_CANVAS_WIDTH
    : tauriBridge.isTauriRuntime()
      ? 164
      : DEFAULT_PET_CANVAS_WIDTH;
  const canvasHeight = isDebugPanelOpen
    ? COMPACT_CANVAS_HEIGHT
    : tauriBridge.isTauriRuntime()
      ? 154
      : DEFAULT_PET_CANVAS_HEIGHT;

  return (
    <div
      className="pet-app"
      data-testid="pet-app"
      onDragOver={handleHtmlDragOver}
      onDrop={handleHtmlDrop}
    >
      {/* Subtle Top-Left Connection Status Pill (hidden by default in desktop overlay for a clean look) */}
      {(!tauriBridge.isTauriRuntime() || isRecording || clickThroughLocked) && (
        <button
          type="button"
          className="pet-status-badge"
          style={STATUS_BADGE_BUTTON_STYLE}
          title="点击打开桌宠设置（右键呼出菜单，快捷键 Ctrl+Shift+D）"
          data-testid="pet-status-badge"
          data-pet-interactive="true"
          onClick={handleToggleDebugPanel}
          onContextMenu={handleStatusBadgeContextMenu}
          onMouseEnter={() => setIsHoveringStatusBadge(true)}
          onMouseLeave={() => setIsHoveringStatusBadge(false)}
        >
          <span
            className={`pet-status-dot ${isLocalMode ? "is-connected" : `is-${connectionStatus}`}`}
            aria-hidden="true"
          />
          <span>
            {isLocalMode
              ? appSettings.llmApiKey.length > 0
                ? "直连 AI"
                : "本地模式"
              : CONNECTION_STATUS_LABELS[connectionStatus]}
          </span>
          {isRecording && <span data-testid="pet-recording-badge">· 🎙️ 录音中</span>}
          {isSpeaking && <span data-testid="pet-speaking-badge">· 🔊 播放中</span>}
          {clickThroughLocked && (
            <span style={STATUS_LOCK_TAG_STYLE} data-testid="pet-lock-indicator">
              · 穿透锁定
            </span>
          )}
        </button>
      )}

      {/* Transparent Floating Pet Stage */}
      <main
        className="pet-stage"
        data-testid="pet-stage"
        style={
          !tauriBridge.isTauriRuntime() && roamUi.previewOffsetX !== 0
            ? { transform: `translateX(${roamUi.previewOffsetX.toFixed(1)}px)` }
            : undefined
        }
      >
        <SpeechBubble
          text={intentState.bubbleText}
          emotion={intentState.emotion}
          isThinking={isThinking}
          isStreaming={intentState.isStreaming}
          sourceLayer={intentState.bubbleSourceLayer}
          aborted={intentState.lastTurnAborted}
          messageKey={bubbleMessageKey}
          autoFadeMs={showEdgeDndPrompt ? 9500 : undefined}
          promptActions={edgeDndPromptActions}
          onDismiss={() => setShowEdgeDndPrompt(false)}
          onHoverChange={setIsHoveringBubble}
        />

        <div
          className="pet-interactive-cluster"
          onMouseEnter={() => setIsHoveringDock(true)}
          onMouseLeave={() => setIsHoveringDock(false)}
        >
          <PetCanvas
            emotion={intentState.emotion}
            action={intentState.lastAction}
            actionTriggerKey={intentState.actionSeq}
            dndMode={petState.dnd_mode}
            connected={connectionStatus === "connected" || isLocalMode}
            isStreaming={intentState.isStreaming}
            isDragging={isDraggingPet}
            dragPose={dragPose}
            edgePeek={edgePeek}
            costume={normalizeCostumeSettings(appSettings.costume)}
            isWalking={roamUi.isWalking}
            isPerched={isPerchedOnWindow}
            sleepStage={sleepStage}
            deepSleepPose={deepSleepPose}
            facingDir={roamUi.facing}
            walkPhaseRad={roamUi.walkPhaseRad}
            feedTriggerKey={feedTriggerKey}
            width={canvasWidth}
            height={canvasHeight}
            onPetHead={handlePetHead}
            onTouchZone={handleTouchZone}
            onRubHead={handleRubHead}
            onDragStart={handleDragStart}
            onContextMenu={handleOpenContextMenu}
            onHoverCharacterChange={setIsHoveringCharacter}
          />

          {!isDebugPanelOpen && (
            <QuickActionDock
              visible={isDockVisible}
              isChatOpen={isQuickChatOpen}
              onToggleChat={() => setIsQuickChatOpen((prev) => !prev)}
              onCloseChat={() => setIsQuickChatOpen(false)}
              onSendText={handleSendText}
              isStreaming={intentState.isStreaming}
              isSpeaking={isSpeaking}
              isRecording={isRecording}
              onStartVoiceCapture={handleStartVoiceCapture}
              onStopVoiceCapture={handleStopVoiceCapture}
              onAbort={handleAbort}
              isSleepy={isSleepy}
              onToggleSleep={handleToggleSleep}
              onFeedFish={handleFeedFish}
              onOpenPanel={() => {
                setIsQuickChatOpen(false);
                handleToggleDebugPanel();
              }}
            />
          )}
        </div>
      </main>

      {/* Collapsible Desktop Control Panel (Inline fallback for browser / tests) */}
      {isDebugPanelOpen && (
        <div
          style={DEBUG_PANEL_HOST_STYLE}
          data-pet-interactive="true"
          onMouseEnter={() => setIsHoveringDebugPanel(true)}
          onMouseLeave={() => setIsHoveringDebugPanel(false)}
        >
          <DebugPanel
            isOpen={isDebugPanelOpen}
            onClose={handleCloseDebugPanel}
            connectionStatus={connectionStatus}
            wsUrl={client.url}
            onReconnect={handleReconnect}
            petState={displayPetState}
            activeL2TurnId={intentState.activeL2TurnId}
            logs={logs}
            onClearLogs={handleClearLogs}
            onSendEvent={handleSendEvent}
            onSendText={handleSendText}
            onAbort={handleAbort}
            onStartVoiceCapture={handleStartVoiceCapture}
            onStopVoiceCapture={handleStopVoiceCapture}
            onSimulateVoiceInput={handleSimulateVoiceInput}
            isRecording={isRecording}
            isSpeaking={isSpeaking}
            voiceError={voiceError}
            isLocalMode={isLocalMode}
            appSettings={appSettings}
            onSaveAppSettings={handleSaveAppSettings}
          />
        </div>
      )}

      {/* Right-Click Context Menu (Ultra-minimal: 3-outfit switcher + window always-on-top) */}
      {contextMenu !== null && (
        <div
          ref={contextMenuRef}
          className="context-menu"
          role="menu"
          aria-label="桌面宠物快捷菜单"
          data-testid="pet-context-menu"
          data-pet-interactive="true"
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          onMouseEnter={() => setIsHoveringContextMenu(true)}
          onMouseLeave={() => setIsHoveringContextMenu(false)}
          onContextMenu={(event) => event.preventDefault()}
        >
          <div className="context-menu__section-label">NOVA 装扮</div>
          <div
            className="context-menu__costume-row"
            role="group"
            aria-label="切换装扮预设"
            data-testid="menu-costume-switcher"
          >
            {(
              [
                { id: "classic", label: "原版" },
                { id: "nova_gentleman", label: "绅士" },
                { id: "nova_lady", label: "淑女" },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                role="menuitemradio"
                aria-checked={activeCostumePreset === item.id}
                className={`context-menu__pill${
                  activeCostumePreset === item.id ? " is-active" : ""
                }`}
                data-testid={`menu-costume-${item.id}`}
                onClick={() => handleSelectCostumePreset(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          {edgePeek !== null && (
            <button
              type="button"
              role="menuitem"
              className="context-menu__item context-menu__item--active"
              data-testid="menu-edge-peek"
              onClick={() => {
                setContextMenu(null);
                markUserInteraction();
                returnFromEdgePeek(true);
              }}
            >
              <span>叫它回到桌面</span>
              <span className="context-menu__shortcut">回来</span>
            </button>
          )}

          {isSleepy && (
            <button
              type="button"
              role="menuitem"
              className="context-menu__item"
              data-testid="menu-cycle-sleep-pose"
              onClick={handleCycleSleepPose}
            >
              <span>
                {sleepStage === "deep"
                  ? deepSleepPose === "curl"
                    ? "换趴平睡姿"
                    : "换蜷球睡姿"
                  : "趴下熟睡"}
              </span>
              <span className="context-menu__shortcut">睡姿</span>
            </button>
          )}

          <div className="context-menu__divider" role="separator" />

          <button
            type="button"
            role="menuitem"
            className={`context-menu__item${
              alwaysOnTop ? " context-menu__item--active" : ""
            }`}
            data-testid="menu-toggle-always-on-top"
            onClick={handleMenuToggleAlwaysOnTop}
          >
            <span>窗口置顶</span>
            <span className="context-menu__shortcut">
              {alwaysOnTop ? "开" : "关"}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

export default App;
