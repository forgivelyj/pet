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
  type FishChaseStatePayload,
  type HitRect,
  type PlatformClickThroughLockPayload,
  type RoamEdgeHitPlatformPayload,
  type ScreenEdgeDockedPayload,
  type WindowDragEndedPayload,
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
  ENABLE_WARDROBE_OUTFITS,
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

/**
 * Selects a deterministic context- and body-zone-aware lifted/dragged pose:
 * - Caught while walking, chasing Teaser Wand, or perched/clinging on screen edge -> scruff-lift ("别拎我后颈皮")
 * - Dragged from lower body while sitting (belly / paws / hind_paws / tail) -> flailing claws ("张牙舞爪")
 * - Dragged from upper body while sitting (head / ears / face / collar) -> lifted pout ("抱起傲娇")
 */
export function selectDragReaction(
  isScruffContext: boolean,
  grabZone?: PetBodyZone | null,
): DragReaction {
  if (isScruffContext) {
    return {
      pose: "scruff",
      emotion: "surprised",
      action: "wiggle",
      text: "哎呀别拎我后颈皮喵~！",
    };
  }
  const isLowerBody =
    grabZone === "belly" ||
    grabZone === "paws" ||
    grabZone === "hind_paws" ||
    grabZone === "tail";
  if (isLowerBody) {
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

  const [isDrinking, setIsDrinking] = useState(false);
  const [interactionTick, setInteractionTick] = useState(0);
  const markUserInteraction = useCallback(() => {
    setIsDrinking(false);
    setInteractionTick((n) => n + 1);
  }, []);

  const [isSulking, setIsSulking] = useState(false);
  const sulkRef = useRef<{
    active: boolean;
    coaxCount: number;
    timerId: number | null;
  }>({ active: false, coaxCount: 0, timerId: null });

  const clearSulk = useCallback(() => {
    if (sulkRef.current.timerId !== null) {
      window.clearTimeout(sulkRef.current.timerId);
    }
    sulkRef.current = { active: false, coaxCount: 0, timerId: null };
    setIsSulking(false);
  }, []);

  const enterSulk = useCallback(
    (durationMs = 12_000) => {
      if (sulkRef.current.timerId !== null) {
        window.clearTimeout(sulkRef.current.timerId);
      }
      sulkRef.current.active = true;
      sulkRef.current.coaxCount = 0;
      setIsSulking(true);
      sulkRef.current.timerId = window.setTimeout(() => {
        sulkRef.current = { active: false, coaxCount: 0, timerId: null };
        setIsSulking(false);
      }, durationMs);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (sulkRef.current.timerId !== null) {
        window.clearTimeout(sulkRef.current.timerId);
      }
    };
  }, []);

  const [isDraggingPet, setIsDraggingPet] = useState(false);
  const [dragPose, setDragPose] = useState<DragPose>("scruff");
  const dragPoseRef = useRef<DragPose>("scruff");
  const [edgePeek, setEdgePeek] = useState<PetEdgePeekState | null>(null);
  const edgePeekRef = useRef<PetEdgePeekState | null>(null);
  edgePeekRef.current = edgePeek;
  const edgePeekTimersRef = useRef<number[]>([]);
  const escapeSprintRef = useRef<{
    active: boolean;
    isRunning: boolean;
    facing: -1 | 1;
    phaseRad: number;
    cadenceRadPerSec: number;
  }>({ active: false, isRunning: false, facing: 1, phaseRad: 0, cadenceRadPerSec: 8.6 });
  const lastWalkedAtMsRef = useRef<number>(0);
  const [feedTriggerKey, setFeedTriggerKey] = useState(0);
  const [tailThumpTriggerKey, setTailThumpTriggerKey] = useState(0);
  const [grumpyPoutTriggerKey, setGrumpyPoutTriggerKey] = useState(0);
  const [isFocusStudy, setIsFocusStudy] = useState(false);
  const isFocusStudyRef = useRef(false);
  isFocusStudyRef.current = isFocusStudy;
  const [studyMilestoneTriggerKey, setStudyMilestoneTriggerKey] = useState(0);

  const clearEdgePeekTimers = useCallback(() => {
    for (const id of edgePeekTimersRef.current) {
      window.clearTimeout(id);
    }
    edgePeekTimersRef.current = [];
    escapeSprintRef.current.active = false;
    escapeSprintRef.current.isRunning = false;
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
      setShowEdgeDndPrompt(false);

      if (current?.side === "bottom_peek") {
        // 1) Brief 110ms crouch behind the bottom rim (driven by Rust detach_window_perch)
        // 2) Pop into sitting pose with an upward hop & soft landing
        void tauriBridge.detachWindowPerch();
        const tHop = window.setTimeout(() => {
          setEdgePeek(null);
          emitPlayfulReaction("happy", "bounce", "咻——本喵从底边蹦上来陪你啦喵~ 🐾");
        }, 110);
        edgePeekTimersRef.current.push(tHop);
        return;
      }

      if (current?.side === "top") {
        // 1) Tuck upside-down head back behind top monitor edge (200ms) + turn around (130ms)
        // 2) Switch to upright sitting pose & hop down onto desktop with soft bounce
        void tauriBridge.detachWindowPerch();
        const tDrop = window.setTimeout(() => {
          setEdgePeek(null);
          emitPlayfulReaction("happy", "bounce", "噗通！本喵从上面跳下来陪你啦喵~ 🐾");
        }, 330);
        edgePeekTimersRef.current.push(tDrop);
        return;
      }

      if (!current || current.side === "bottom") {
        setEdgePeek(null);
        if (current?.side === "bottom") {
          void tauriBridge.detachWindowPerch();
        }
        emitPlayfulReaction(
          "happy",
          "bounce",
          byUserClick
            ? "好吧…看在你主动叫本喵的份上，回来陪你啦喵！🐾"
            : "确认安全！本喵重新登台喵~ 🐾",
        );
        return;
      }

      // Side-edge cinematic return:
      // 1) Tuck head back behind the screen border (300ms)
      // 2) Switch to full-body side-view walking pose & slowly stroll back onto the desktop (920ms)
      const side = current.side;
      const walkInFacing: -1 | 1 = side === "left" ? 1 : -1;
      void tauriBridge.moveToScreenEdge(side, 1.06, 300);

      const tEmerge = window.setTimeout(() => {
        setEdgePeek(null);
        escapeSprintRef.current = {
          active: true,
          isRunning: false,
          facing: walkInFacing,
          phaseRad: 0,
          cadenceRadPerSec: 5.8,
        };
        setRoamUi((prev) => ({
          ...prev,
          isWalking: true,
          isRunning: false,
          facing: walkInFacing,
        }));
        void tauriBridge.moveToScreenEdge(side, -0.35, 920);

        const tArrive = window.setTimeout(() => {
          escapeSprintRef.current.active = false;
          escapeSprintRef.current.isRunning = false;
          setRoamUi((prev) => ({
            ...prev,
            isWalking: false,
            isRunning: false,
            facing: walkInFacing,
            walkPhaseRad: 0,
          }));
          emitPlayfulReaction(
            "happy",
            "bounce",
            byUserClick
              ? "好吧…看在你主动叫本喵的份上，慢慢走回来陪你啦喵！🐾"
              : "确认安全！本喵慢慢走回来啦喵~ 🐾",
          );
        }, 920);
        edgePeekTimersRef.current.push(tArrive);
      }, 340);
      edgePeekTimersRef.current.push(tEmerge);
    },
    [clearEdgePeekTimers, emitPlayfulReaction],
  );

  const triggerWalkAway = useCallback(
    (line: string) => {
      clearEdgePeekTimers();
      const activeEdge = edgePeekRef.current;
      if (activeEdge?.side === "bottom") {
        setEdgePeek(null);
        edgePeekRef.current = null;
        setShowEdgeDndPrompt(false);
        void tauriBridge.detachWindowPerch();
      } else if (isPerchedOnWindowRef.current) {
        setIsPerchedOnWindow(false);
        void tauriBridge.detachWindowPerch();
      }

      const walkDir: -1 | 1 = Math.random() < 0.5 ? -1 : 1;
      const walkMs = 2100;
      escapeSprintRef.current = {
        active: true,
        isRunning: false,
        facing: walkDir,
        phaseRad: 0,
        cadenceRadPerSec: 5.6,
      };
      setRoamUi((prev) => ({
        ...prev,
        isWalking: true,
        isRunning: false,
        facing: walkDir,
      }));
      if (tauriBridge.isTauriRuntime()) {
        lastSentRoamVxRef.current = walkDir * 72;
        void tauriBridge.setRoamVelocity(walkDir * 72);
      }
      emitPlayfulReaction("idle", "none", line);

      const tStop = window.setTimeout(() => {
        escapeSprintRef.current.active = false;
        escapeSprintRef.current.isRunning = false;
        if (tauriBridge.isTauriRuntime()) {
          lastSentRoamVxRef.current = 0;
          void tauriBridge.setRoamVelocity(0);
        }
        setRoamUi((prev) => ({
          ...prev,
          isWalking: false,
          isRunning: false,
          walkPhaseRad: 0,
        }));
      }, walkMs);
      edgePeekTimersRef.current.push(tStop);
    },
    [clearEdgePeekTimers, emitPlayfulReaction],
  );

  const triggerFlailEscapeAndPeek = useCallback(
    (preferredSide: "left" | "right" | "nearest" = "nearest") => {
      clearEdgePeekTimers();
      const sprintMs = 1050;
      emitPlayfulReaction("surprised", "wiggle", "哼！本喵迈开小短腿溜啦！！");
      void tauriBridge
        .moveToScreenEdge(preferredSide, 1.06, sprintMs)
        .then((resolvedSide) => {
          const sprintFacing: -1 | 1 = resolvedSide === "left" ? -1 : 1;
          escapeSprintRef.current = {
            active: true,
            isRunning: true,
            facing: sprintFacing,
            phaseRad: 0,
            cadenceRadPerSec: 9.8,
          };
          setRoamUi((prev) => ({
            ...prev,
            isWalking: true,
            isRunning: true,
            facing: sprintFacing,
          }));

          const tSprintEnd = window.setTimeout(() => {
            escapeSprintRef.current.active = false;
            escapeSprintRef.current.isRunning = false;
            setRoamUi((prev) => ({
              ...prev,
              isWalking: false,
              isRunning: false,
              walkPhaseRad: 0,
            }));
          }, sprintMs);
          edgePeekTimersRef.current.push(tSprintEnd);

          // Beat 1: slowly peek half a head (440ms) -> pause (380ms) -> briskly reveal full head (340ms)
          const tHalfPeek = window.setTimeout(() => {
            setEdgePeek({ side: resolvedSide, pose: "timid" });
            void tauriBridge.moveToScreenEdge(resolvedSide, 0.44, 440);
            emitPlayfulReaction("listening", "none", "悄悄探半个小脑袋…安全了吗喵？");
          }, sprintMs + 780);
          edgePeekTimersRef.current.push(tHalfPeek);

          const tFullPeek = window.setTimeout(() => {
            if (!edgePeekRef.current) {
              return;
            }
            void tauriBridge.moveToScreenEdge(resolvedSide, 0.04, 340);
            const peekHoldMs = Math.round(10000 + Math.random() * 20000);
            const tReturn = window.setTimeout(() => {
              if (edgePeekRef.current) {
                returnFromEdgePeek(false);
              }
            }, peekHoldMs);
            edgePeekTimersRef.current.push(tReturn);
          }, sprintMs + 780 + 440 + 380);
          edgePeekTimersRef.current.push(tFullPeek);
        });
    },
    [clearEdgePeekTimers, emitPlayfulReaction, returnFromEdgePeek],
  );

  const isPerchedOnWindowRef = useRef(false);
  const sleepStageRef = useRef<SleepStage>("awake");
  const handleToggleSleepRef = useRef<() => void>(() => {});

  const exitDndIfActive = useCallback(() => {
    if (
      !petStateRef.current.dnd_mode &&
      !manualSleepActiveRef.current &&
      !isFocusStudyRef.current
    ) {
      return;
    }
    manualSleepActiveRef.current = false;
    isFocusStudyRef.current = false;
    setIsFocusStudy(false);
    setShowEdgeDndPrompt(false);
    setSleepStage("awake");
    setSleepPhase("none");
    petStateRef.current = {
      ...petStateRef.current,
      dnd_mode: false,
      current_emotion: "idle",
    };
    setPetState((prev) => ({
      ...prev,
      dnd_mode: false,
      current_emotion: "idle",
    }));
    if (client.isConnected()) {
      client.sendEvent("dnd_changed", "quick_dock", {
        enabled: false,
        reason: "user_interaction",
      });
      client.sendEvent("system_idle", "quick_dock", {
        enabled: false,
        idle_seconds: 0,
      });
    } else {
      localBrainRef.current?.handleEvent("dnd_changed", "quick_dock", {
        enabled: false,
        reason: "user_interaction",
      });
    }
  }, [client]);

  const tryCoaxSulk = useCallback((): boolean => {
    if (!sulkRef.current.active) {
      return false;
    }
    if (sulkRef.current.coaxCount === 0) {
      sulkRef.current.coaxCount = 1;
      if (sulkRef.current.timerId !== null) {
        window.clearTimeout(sulkRef.current.timerId);
      }
      sulkRef.current.timerId = window.setTimeout(() => {
        sulkRef.current = { active: false, coaxCount: 0, timerId: null };
        setIsSulking(false);
      }, 10_000);
      emitPlayfulReaction(
        "idle",
        "none",
        "哼…摸一下就想糊弄过去吗？再哄哄本喵…",
      );
      return true;
    }
    clearSulk();
    emitPlayfulReaction(
      "happy",
      "wiggle",
      "好吧好吧，看在你这么诚心哄本喵的份上，原谅你啦喵 ♥",
    );
    return true;
  }, [clearSulk, emitPlayfulReaction]);

  const handlePetHead = useCallback(
    (intensity: number) => {
      if (
        petStateRef.current.dnd_mode ||
        sleepStageRef.current === "deep" ||
        isFocusStudyRef.current
      ) {
        return;
      }
      markUserInteraction();
      if (tryCoaxSulk()) {
        return;
      }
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
    [client, markUserInteraction, tryCoaxSulk],
  );

  const handleDragStart = useCallback(
    (grabZone?: PetBodyZone | null) => {
      if (!isFocusStudyRef.current) {
        exitDndIfActive();
      }
      clearSulk();
      markUserInteraction();
      setContextMenu(null);
      if (isFocusStudyRef.current) {
        if (edgePeekRef.current) {
          clearEdgePeekTimers();
          setEdgePeek(null);
        }
        setIsDraggingPet(true);
        emitPlayfulReaction("idle", "none", "挪个角落继续安静陪你专注 📖");
        void tauriBridge.startWindowDrag();
        return;
      }
      const isScruffContext =
        roamStateRef.current.mode === "walking" ||
        Date.now() - lastWalkedAtMsRef.current < 2500 ||
        isFishTeaseRef.current ||
        isPerchedOnWindowRef.current ||
        edgePeekRef.current !== null;

      if (isFishTeaseRef.current) {
        isFishTeaseRef.current = false;
        setIsFishTeaseMode(false);
        setFishChaseState({ chasing: false, facing: 1, running: false });
        void tauriBridge.setFishTeaseMode(false);
      }
      if (edgePeekRef.current) {
        clearEdgePeekTimers();
        setEdgePeek(null);
      }

      const reaction = selectDragReaction(isScruffContext, grabZone);
      dragPoseRef.current = reaction.pose;
      setDragPose(reaction.pose);
      setIsDraggingPet(true);
      emitPlayfulReaction(reaction.emotion, reaction.action, reaction.text);
      void tauriBridge.startWindowDrag();
    },
    [clearEdgePeekTimers, clearSulk, emitPlayfulReaction, exitDndIfActive, markUserInteraction],
  );

  const bellyPokeRef = useRef<{ count: number; lastMs: number }>({
    count: 0,
    lastMs: 0,
  });
  const pawPokeRef = useRef<{ count: number; lastMs: number }>({
    count: 0,
    lastMs: 0,
  });
  const tailPokeRef = useRef<{ count: number; lastMs: number }>({
    count: 0,
    lastMs: 0,
  });
  const facePokeRef = useRef<{ count: number; lastMs: number }>({
    count: 0,
    lastMs: 0,
  });

  const handleTouchZone = useCallback(
    (zone: PetBodyZone, isDoubleTap: boolean) => {
      if (isFocusStudyRef.current) {
        if (isDoubleTap) {
          exitDndIfActive();
          markUserInteraction();
          emitPlayfulReaction(
            "happy",
            "none",
            "辛苦啦！摘下眼镜休息一下，本喵随时陪你玩 ☀",
          );
        } else {
          emitPlayfulReaction(
            "idle",
            "none",
            "嘘…本喵正在认真看书陪你专注呢，双击结束工作/学习模式 📖",
          );
        }
        return;
      }
      const isVisuallyDeepAsleep =
        sleepStageRef.current === "deep" ||
        (petStateRef.current.dnd_mode &&
          (isPerchedOnWindowRef.current || edgePeekRef.current?.side === "bottom"));
      if (isVisuallyDeepAsleep) {
        if (isDoubleTap) {
          handleToggleSleepRef.current();
        } else {
          emitPlayfulReaction(
            "sleepy",
            "none",
            "呼噜…别吵本喵做小鱼干美梦嘛…双击叫醒我喵 💤",
          );
        }
        return;
      }
      markUserInteraction();
      if (isFishTeaseRef.current) {
        isFishTeaseRef.current = false;
        setIsFishTeaseMode(false);
        setFishChaseState({ chasing: false, facing: 1, running: false });
        void tauriBridge.setFishTeaseMode(false);
        emitPlayfulReaction("happy", "bounce", "呼呼…抓到啦，逗猫棒收起来休息一下喵~ 🐟");
        return;
      }
      const activeEdge = edgePeekRef.current;

      // Double-clicking while peeking at a screen edge or perched on a window smoothly returns to sitting
      if (isDoubleTap && activeEdge) {
        returnFromEdgePeek(true);
        return;
      }
      if (isDoubleTap && isPerchedOnWindowRef.current) {
        void tauriBridge.detachWindowPerch();
        emitPlayfulReaction("happy", "none", "好哒，本喵跳回桌面坐好陪你啦喵~ 🐾");
        return;
      }

      // Edge peeking (left/right/top/bottom_peek): simple gentle blink + ask to return to desktop
      if (activeEdge && activeEdge.side !== "bottom") {
        emitPlayfulReaction(
          "idle",
          "none",
          "喵~ 回到桌面陪你玩吗？（双击我就跳回来啦！）",
        );
        return;
      }

      // Perched face taps (including head): simple gentle blink + ask to return to desktop (no weird ear twitch)
      const isPerchPose = activeEdge?.side === "bottom" || isPerchedOnWindowRef.current;
      if (
        isPerchPose &&
        (zone === "eye_left" ||
          zone === "eye_right" ||
          zone === "nose" ||
          zone === "ears" ||
          zone === "head")
      ) {
        emitPlayfulReaction(
          "idle",
          "none",
          "喵~ 回到桌面陪你玩吗？（双击我就跳回来啦！）",
        );
        return;
      }

      if (zone === "head") {
        // Head pats are already handled via onPetHead (L1/L2 pipeline).
        return;
      }

      if (zone === "eye_left" || zone === "eye_right") {
        const now = Date.now();
        const prev = facePokeRef.current;
        const nextCount = now - prev.lastMs <= 6000 ? prev.count + 1 : 1;
        if (!isPerchPose && (nextCount >= 3 || sulkRef.current.active)) {
          facePokeRef.current = { count: 0, lastMs: 0 };
          setGrumpyPoutTriggerKey((k) => k + 1);
          enterSulk(10_000);
          emitPlayfulReaction(
            "idle",
            "none",
            "哼，老戳本喵眼睛，有点不开心啦…（撇嘴）",
          );
        } else {
          facePokeRef.current = { count: nextCount, lastMs: now };
          emitPlayfulReaction(
            "idle",
            "none",
            isDoubleTap
              ? "别老戳眼皮呀，会晕的喵~"
              : "被你发现本喵的小放电技能啦喵~",
          );
        }
      } else if (zone === "nose") {
        const now = Date.now();
        const prev = facePokeRef.current;
        const nextCount = now - prev.lastMs <= 6000 ? prev.count + 1 : 1;
        if (!isPerchPose && (nextCount >= 3 || sulkRef.current.active)) {
          facePokeRef.current = { count: 0, lastMs: 0 };
          setGrumpyPoutTriggerKey((k) => k + 1);
          enterSulk(10_000);
          emitPlayfulReaction(
            "idle",
            "none",
            "哼，老戳本喵鼻尖，本喵要撇嘴生闷气啦…",
          );
        } else {
          facePokeRef.current = { count: nextCount, lastMs: now };
          noseSquintActiveRef.current = true;
          if (noseSquintTimerRef.current !== null) {
            window.clearTimeout(noseSquintTimerRef.current);
          }
          noseSquintTimerRef.current = window.setTimeout(() => {
            noseSquintActiveRef.current = false;
            noseSquintTimerRef.current = null;
            if (
              !manualSleepActiveRef.current &&
              !petStateRef.current.dnd_mode &&
              intentStateRef.current.emotion === "sleepy"
            ) {
              const nextState: IntentTurnState = {
                ...intentStateRef.current,
                emotion: "idle",
              };
              intentStateRef.current = nextState;
              setIntentState(nextState);
            }
          }, 1600);
          emitPlayfulReaction(
            "sleepy",
            "none",
            isDoubleTap
              ? "阿嚏~ 鼻尖好痒喵！"
              : "轻点戳鼻尖嘛喵！",
          );
        }
      } else if (zone === "mouth") {
        const now = Date.now();
        const prev = facePokeRef.current;
        const nextCount = now - prev.lastMs <= 6000 ? prev.count + 1 : 1;
        if (!isPerchPose && (nextCount >= 3 || sulkRef.current.active)) {
          facePokeRef.current = { count: 0, lastMs: 0 };
          setGrumpyPoutTriggerKey((k) => k + 1);
          enterSulk(10_000);
          emitPlayfulReaction(
            "idle",
            "none",
            "哼，老拨弄本喵嘴边胡须，有点郁闷啦…（撇嘴）",
          );
        } else {
          facePokeRef.current = { count: nextCount, lastMs: now };
          emitPlayfulReaction(
            "idle",
            "none",
            isDoubleTap
              ? "别总拨弄本喵的胡子啦，好痒喵~"
              : "碰到胡须好痒痒呀喵~",
          );
        }
      } else if (zone === "chin") {
        if (tryCoaxSulk()) {
          return;
        }
        emitPlayfulReaction(
          "happy",
          "none",
          isDoubleTap
            ? "咕噜咕噜~ 别停呀喵 ♥"
            : "呼噜呼噜…挠下巴最舒服了喵 ♥",
        );
      } else if (zone === "ears") {
        if (sulkRef.current.active) {
          enterSulk(10_000);
          emitPlayfulReaction("idle", "none", "哼，还在闹别扭呢，别捏本喵耳朵啦…");
          return;
        }
        emitPlayfulReaction(
          isDoubleTap ? "happy" : "listening",
          "none",
          isDoubleTap
            ? "耳朵要起飞啦喵~ 呼呼~ ✨"
            : "哎呀别捏我耳朵啦，痒痒的喵~ ✨",
        );
      } else if (zone === "chest") {
        if (sulkRef.current.active) {
          enterSulk(10_000);
          emitPlayfulReaction("idle", "none", "哼，还在闹别扭呢，别乱戳啦…");
          return;
        }
        emitPlayfulReaction(
          "surprised",
          "none",
          isDoubleTap
            ? "？干嘛老戳本喵这里呀，又不是铃铛喵~"
            : "？为什么戳我呀喵？",
        );
      } else if (zone === "back") {
        if (sulkRef.current.active) {
          enterSulk(10_000);
          emitPlayfulReaction("idle", "none", "哼，别光拍背，要哄本喵就乖乖摸额头或挠下巴啦…");
          return;
        }
        emitPlayfulReaction(
          "happy",
          "none",
          isDoubleTap
            ? "呼噜呼噜~ 帮本喵顺顺背最舒服啦喵 ♥"
            : "呼噜…摸背好舒服，尾巴都跟着开心晃起来啦喵 ♥",
        );
      } else if (zone === "bell") {
        if (sulkRef.current.active) {
          enterSulk(10_000);
          emitPlayfulReaction("idle", "none", "哼，摇铃铛也没用，本喵还在生闷气呢…");
          return;
        }
        const equippedNeckwear = ENABLE_WARDROBE_OUTFITS
          ? normalizeCostumeSettings(appSettings.costume).neckwear
          : "none";
        const neckLine =
          equippedNeckwear === "gentleman_coat"
            ? isDoubleTap
              ? "领结和马甲领口已经被你理得笔挺啦，本喵很满意喵~"
              : "帮本喵整理领结和衣领吗？真有绅士风度喵~"
            : equippedNeckwear === "lady_capelet"
              ? isDoubleTap
                ? "蝴蝶结和珍珠蕾丝披肩理得漂漂亮亮啦喵~"
                : "帮本喵整理领口蝴蝶结吗？要轻柔一点哦喵~"
              : isDoubleTap
                ? "叮铃叮铃~ 本喵一直在听呢喵！"
                : "叮铃~ 是在叫本喵吗喵？";
        emitPlayfulReaction("listening", "none", neckLine);
      } else if (zone === "paws") {
        const now = Date.now();
        const prev = pawPokeRef.current;
        const nextCount = now - prev.lastMs <= 7000 ? prev.count + 1 : 1;
        if (nextCount >= 3) {
          pawPokeRef.current = { count: 0, lastMs: 0 };
          clearSulk();
          triggerWalkAway("好啦好啦老碰我爪爪，本喵走开躲一会儿喵~ 🐾");
        } else {
          pawPokeRef.current = { count: nextCount, lastMs: now };
          if (sulkRef.current.active) {
            enterSulk(10_000);
          }
          emitPlayfulReaction(
            nextCount === 2 ? "surprised" : "idle",
            "none",
            nextCount === 2
              ? "再一直碰爪爪，本喵可要走开咯喵~"
              : "哎呀，小肉垫别乱捏嘛喵~",
          );
        }
      } else if (zone === "hind_paws") {
        if (activeEdge?.side === "bottom") {
          setEdgePeek(null);
          edgePeekRef.current = null;
          setShowEdgeDndPrompt(false);
        } else if (isPerchedOnWindowRef.current) {
          setIsPerchedOnWindow(false);
          void tauriBridge.detachWindowPerch();
        }
        const now = Date.now();
        const prev = pawPokeRef.current;
        const nextCount = now - prev.lastMs <= 7000 ? prev.count + 1 : 1;
        if (nextCount >= 3) {
          pawPokeRef.current = { count: 0, lastMs: 0 };
          clearSulk();
          triggerWalkAway("呜哇老戳爪爪，本喵走远一点凉快去啦喵~ 🐾");
        } else {
          pawPokeRef.current = { count: nextCount, lastMs: now };
          if (sulkRef.current.active) {
            enterSulk(10_000);
          }
          emitPlayfulReaction(
            "surprised",
            "bounce",
            nextCount === 2
              ? "呀呼！后爪超敏感，再戳本喵就要走开啦喵！"
              : "哇！戳到后爪吓得本喵原地起跳啦喵！",
          );
        }
      } else if (zone === "belly") {
        const now = Date.now();
        const prev = bellyPokeRef.current;
        const nextCount = now - prev.lastMs <= 8000 ? prev.count + 1 : 1;
        if (nextCount >= 3) {
          bellyPokeRef.current = { count: 0, lastMs: 0 };
          clearSulk();
          triggerFlailEscapeAndPeek();
          emitPlayfulReaction(
            "surprised",
            "bounce",
            "哼！肚皮禁区被连戳三次，本喵快跑逃走啦！",
          );
        } else {
          bellyPokeRef.current = { count: nextCount, lastMs: now };
          if (sulkRef.current.active) {
            enterSulk(10_000);
          }
          emitPlayfulReaction(
            "surprised",
            "bounce",
            nextCount === 2
              ? "呜…再戳肚皮本喵真的要生气跑掉啦喵！"
              : "哇！肚皮好痒别乱戳喵~",
          );
        }
      } else if (zone === "tail") {
        const now = Date.now();
        const prev = tailPokeRef.current;
        const nextCount = now - prev.lastMs <= 6000 ? prev.count + 1 : 1;
        if (!isPerchPose && (nextCount >= 3 || sulkRef.current.active)) {
          tailPokeRef.current = { count: 0, lastMs: 0 };
          setTailThumpTriggerKey((k) => k + 1);
          enterSulk(12_000);
          emitPlayfulReaction(
            "idle",
            "none",
            "哼，别老戳本喵尾巴啦…（啪、啪、啪）",
          );
        } else {
          tailPokeRef.current = { count: nextCount, lastMs: now };
          emitPlayfulReaction(
            "surprised",
            "none",
            nextCount === 2
              ? "再戳尾巴本喵真的要不开心拍尾巴咯喵…"
              : "别捏我尾巴啦~ 尾巴可敏感了，猛甩一下喵！",
          );
        }
      }
    },
    [
      appSettings.costume,
      clearSulk,
      emitPlayfulReaction,
      enterSulk,
      markUserInteraction,
      returnFromEdgePeek,
      triggerFlailEscapeAndPeek,
      triggerWalkAway,
      tryCoaxSulk,
    ],
  );

  const handleRubHead = useCallback(() => {
    exitDndIfActive();
    markUserInteraction();
    if (sulkRef.current.active) {
      clearSulk();
      emitPlayfulReaction("happy", "wiggle", "好吧好吧，手法还算不错，原谅你啦喵 ♥");
      return;
    }
    emitPlayfulReaction("happy", "wiggle", "呼噜呼噜~ 铲屎官手法真好喵 ♥");
  }, [clearSulk, emitPlayfulReaction, exitDndIfActive, markUserInteraction]);

  const fishFeedStreakRef = useRef<{ count: number; lastMs: number }>({
    count: 0,
    lastMs: 0,
  });

  const handleFeedFish = useCallback(() => {
    exitDndIfActive();
    markUserInteraction();
    setContextMenu(null);

    const now = Date.now();
    const isUpsetOrHiding =
      sulkRef.current.active ||
      bellyPokeRef.current.count > 0 ||
      pawPokeRef.current.count > 0 ||
      tailPokeRef.current.count > 0 ||
      facePokeRef.current.count > 0 ||
      intentStateRef.current.emotion === "surprised" ||
      intentStateRef.current.emotion === "dizzy" ||
      (edgePeekRef.current !== null && edgePeekRef.current.side !== "bottom");

    if (isUpsetOrHiding) {
      clearSulk();
      bellyPokeRef.current = { count: 0, lastMs: 0 };
      pawPokeRef.current = { count: 0, lastMs: 0 };
      tailPokeRef.current = { count: 0, lastMs: 0 };
      facePokeRef.current = { count: 0, lastMs: 0 };
      fishFeedStreakRef.current = { count: 1, lastMs: now };
      setFeedTriggerKey((k) => k + 1);
      if (edgePeekRef.current !== null && edgePeekRef.current.side !== "bottom") {
        returnFromEdgePeek(true);
      }
      emitPlayfulReaction(
        "happy",
        "bounce",
        "哼…看在小鱼干的面子上，勉强原谅你啦喵！🐟♥",
      );
      return;
    }

    const prev = fishFeedStreakRef.current;
    const nextCount = now - prev.lastMs < 28_000 ? prev.count + 1 : 1;
    fishFeedStreakRef.current = { count: nextCount, lastMs: now };

    if (nextCount >= 4) {
      emitPlayfulReaction(
        "sleepy",
        "wiggle",
        "嗝~ 肚子圆鼓鼓真的吃不下啦，过一会儿再喂我喵~ 🐟💤",
      );
      return;
    }

    setFeedTriggerKey((k) => k + 1);
    if (nextCount === 1) {
      emitPlayfulReaction("happy", "bounce", "咔嚓咔嚓~ 小鱼干真香喵！🐟");
    } else if (nextCount === 2) {
      emitPlayfulReaction("happy", "wiggle", "吃得眯起眼啦，好满足~ 还要再来一条吗？🐟♥");
    } else {
      emitPlayfulReaction("happy", "bounce", "三条小鱼干下肚，肚子圆鼓鼓的真幸福喵~ ✨");
    }
  }, [emitPlayfulReaction, markUserInteraction, returnFromEdgePeek]);

  const [isFishTeaseMode, setIsFishTeaseMode] = useState(false);
  const [fishChaseState, setFishChaseState] = useState<{
    chasing: boolean;
    facing: -1 | 1;
    running: boolean;
  }>({ chasing: false, facing: 1, running: false });
  const isFishTeaseRef = useRef(false);
  isFishTeaseRef.current = isFishTeaseMode;

  const stopFishTeaseMode = useCallback(
    (announce = false) => {
      if (!isFishTeaseRef.current) {
        return;
      }
      isFishTeaseRef.current = false;
      setIsFishTeaseMode(false);
      setFishChaseState({ chasing: false, facing: 1, running: false });
      void tauriBridge.setFishTeaseMode(false);
      if (announce) {
        emitPlayfulReaction("happy", "bounce", "呼呼…跑累啦，小鱼干逗猫游戏结束喵~ 🐟");
      }
    },
    [emitPlayfulReaction],
  );

  const handleToggleFishTease = useCallback(() => {
    markUserInteraction();
    setContextMenu(null);
    if (isFishTeaseRef.current) {
      stopFishTeaseMode(true);
      return;
    }
    exitDndIfActive();
    clearSulk();
    clearEdgePeekTimers();
    setEdgePeek(null);
    setShowEdgeDndPrompt(false);
    setIsFishTeaseMode(true);
    void tauriBridge.setFishTeaseMode(true);
    emitPlayfulReaction(
      "happy",
      "bounce",
      "小鱼干逗猫模式开启！快晃动鼠标，本喵要追上去啦喵~ 🐟✨",
    );
  }, [
    clearEdgePeekTimers,
    clearSulk,
    emitPlayfulReaction,
    exitDndIfActive,
    markUserInteraction,
    stopFishTeaseMode,
  ]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    if (tauriBridge.isTauriRuntime()) {
      void tauriBridge
        .listenPlatformEvent<FishChaseStatePayload>(
          PET_PLATFORM_EVENTS.FISH_CHASE_STATE,
          (payload) => {
            if (disposed || !payload) {
              return;
            }
            const nextFacing: -1 | 1 = payload.facing < 0 ? -1 : 1;
            setFishChaseState({
              chasing: Boolean(payload.chasing),
              facing: nextFacing,
              running: Boolean(payload.running),
            });
            if (payload.caught) {
              setFeedTriggerKey((k) => k + 1);
              emitPlayfulReaction(
                "happy",
                "bounce",
                "抓到小鱼干啦喵~ 好吃到耳朵起飞！快再晃远一点呀~ 🐟✨",
              );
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
    }
    return () => {
      disposed = true;
      unlisten?.();
      if (isFishTeaseRef.current) {
        void tauriBridge.setFishTeaseMode(false);
      }
    };
  }, [emitPlayfulReaction]);

  useEffect(() => {
    if (!isFishTeaseMode) {
      document.body.classList.remove("fish-tease-cursor");
      return;
    }
    document.body.classList.add("fish-tease-cursor");
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        stopFishTeaseMode(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.classList.remove("fish-tease-cursor");
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isFishTeaseMode, stopFishTeaseMode]);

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
      exitDndIfActive();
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
    [client, exitDndIfActive, markUserInteraction],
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

    exitDndIfActive();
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

  // Keep window always-on-top synced with Settings (default: true)
  const alwaysOnTopSetting = appSettings.alwaysOnTop !== false;
  useEffect(() => {
    void tauriBridge.setAlwaysOnTop(alwaysOnTopSetting);
  }, [alwaysOnTopSetting]);

  const noseSquintActiveRef = useRef(false);
  const noseSquintTimerRef = useRef<number | null>(null);
  const [sleepStage, setSleepStage] = useState<SleepStage>("awake");
  const [sleepPhase, setSleepPhase] = useState<
    "none" | "closing_eyes" | "undressing" | "settling" | "waking_up"
  >("none");
  const [deepSleepPose, setDeepSleepPose] = useState<DeepSleepPose>(() =>
    selectDeepSleepPose(),
  );
  const [idlePosture, setIdlePosture] = useState<"sit" | "crouch">("sit");
  const [isYawning, setIsYawning] = useState(false);
  const [isRestingEyes, setIsRestingEyes] = useState(false);
  const manualSleepActiveRef = useRef(false);
  const sleepSeqTimersRef = useRef<number[]>([]);

  const isSleepy =
    !isFocusStudy &&
    (petState.dnd_mode ||
      sleepStage !== "awake" ||
      sleepPhase === "closing_eyes" ||
      sleepPhase === "undressing" ||
      sleepPhase === "settling" ||
      (intentState.emotion === "sleepy" && !noseSquintActiveRef.current));

  const clearSleepSequenceTimers = useCallback(() => {
    for (const id of sleepSeqTimersRef.current) {
      window.clearTimeout(id);
    }
    sleepSeqTimersRef.current = [];
  }, []);

  useEffect(() => {
    return () => {
      clearSleepSequenceTimers();
      if (noseSquintTimerRef.current !== null) {
        window.clearTimeout(noseSquintTimerRef.current);
      }
    };
  }, [clearSleepSequenceTimers]);

  // Silent, non-disruptive Work/Study Easter Eggs every 30 min (zero voice/sound, gentle auto-fading bubble + sparkle)
  useEffect(() => {
    if (!isFocusStudy) {
      return;
    }
    let step = 0;
    let lastIdx = -1;
    const intervalId = window.setInterval(() => {
      if (!isFocusStudyRef.current) {
        return;
      }
      step += 1;
      const hoursVal = step * 0.5;
      const hoursLabel = Number.isInteger(hoursVal)
        ? String(hoursVal)
        : hoursVal.toFixed(1);
      const pool = [
        "智商 +10 📖",
        "本喵觉得自己离猫猫大学又近了一步 🎓",
        "书中自有黄金屋，书中自有小鱼干… 📖✨",
        "我不累，我还能继续专注…",
        `专注满 ${hoursLabel} 小时啦！记得悄悄喝口水润润喉哦 💧`,
        `专注满 ${hoursLabel} 小时啦！远眺放松一下眼睛、活动活动肩颈吧 🌿`,
        `已经认真专注 ${hoursLabel} 小时啦，继续保持好状态 📝`,
        "翻过一页新知识 ✨（本喵也在认真做笔记）",
        `专注满 ${hoursLabel} 小时啦！喝口水歇 10 秒再继续，效率更高 💧`,
      ];
      let idx = Math.floor(Math.random() * pool.length);
      if (idx === lastIdx) {
        idx = (idx + 1) % pool.length;
      }
      lastIdx = idx;
      setStudyMilestoneTriggerKey((k) => k + 1);
      emitPlayfulReaction("idle", "none", pool[idx]);
    }, 30 * 60 * 1000);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [emitPlayfulReaction, isFocusStudy]);

  const handleToggleFocusStudy = useCallback(() => {
    setContextMenu(null);
    clearSleepSequenceTimers();
    clearSulk();
    setShowEdgeDndPrompt(false);
    if (isFocusStudyRef.current) {
      exitDndIfActive();
      markUserInteraction();
      emitPlayfulReaction(
        "happy",
        "none",
        "辛苦啦！摘下眼镜休息一下，本喵随时陪你玩 ☀",
      );
      return;
    }
    stopFishTeaseMode(false);
    clearEdgePeekTimers();
    if (edgePeekRef.current !== null) {
      setEdgePeek(null);
    }
    if (isPerchedOnWindowRef.current) {
      void tauriBridge.detachWindowPerch();
    }
    manualSleepActiveRef.current = false;
    setSleepStage("awake");
    setSleepPhase("none");
    isFocusStudyRef.current = true;
    setIsFocusStudy(true);
    petStateRef.current = {
      ...petStateRef.current,
      dnd_mode: true,
      current_emotion: "idle",
    };
    setPetState((prev) => ({
      ...prev,
      dnd_mode: true,
      current_emotion: "idle",
    }));
    handleSendEvent("dnd_changed", "quick_dock", {
      enabled: true,
      reason: "focus_study_mode",
    });
    emitPlayfulReaction(
      "idle",
      "none",
      "眼镜戴好、书本摊开！进入工作/学习勿扰模式，本喵安静陪你专注 📖",
    );
  }, [
    clearEdgePeekTimers,
    clearSleepSequenceTimers,
    clearSulk,
    emitPlayfulReaction,
    exitDndIfActive,
    handleSendEvent,
    markUserInteraction,
    stopFishTeaseMode,
  ]);

  const handleToggleSleep = useCallback(() => {
    setContextMenu(null);
    clearSleepSequenceTimers();
    clearSulk();
    if (isFocusStudyRef.current) {
      isFocusStudyRef.current = false;
      setIsFocusStudy(false);
    }
    setShowEdgeDndPrompt(false);
    noseSquintActiveRef.current = false;
    if (noseSquintTimerRef.current !== null) {
      window.clearTimeout(noseSquintTimerRef.current);
      noseSquintTimerRef.current = null;
    }
    if (isSleepy) {
      manualSleepActiveRef.current = false;
      markUserInteraction();
      // Synchronously clear DND & sleep flags so Sun click can never stay stuck in quiet/sleep mode
      petStateRef.current = { ...petStateRef.current, dnd_mode: false, current_emotion: "idle" };
      setPetState((prev) => ({ ...prev, dnd_mode: false, current_emotion: "idle" }));
      handleSendEvent("dnd_changed", "quick_dock", {
        enabled: false,
        reason: "wake_from_sleep",
      });
      handleSendEvent("system_idle", "quick_dock", {
        enabled: false,
        idle_seconds: 0,
      });

      // Cozy wake-up stretch transition: hand-painted morning stretch pose -> bright awake!
      setSleepStage("awake");
      setSleepPhase("waking_up");
      emitPlayfulReaction(
        "idle",
        "none",
        ENABLE_WARDROBE_FOR_BASE_RELEASE
          ? "唔…伸个大懒腰，睡得好香呀喵~ 要不要帮本喵挑身衣服穿呢？☀"
          : "唔…伸个大懒腰，睡得好香呀喵~ 今天也要一起玩哦 ☀",
      );
      const tAwake = window.setTimeout(() => {
        setSleepPhase("none");
      }, 1250);
      sleepSeqTimersRef.current.push(tAwake);
    } else {
      manualSleepActiveRef.current = true;
      petStateRef.current = { ...petStateRef.current, dnd_mode: true, current_emotion: "sleepy" };
      setPetState((prev) => ({ ...prev, dnd_mode: true, current_emotion: "sleepy" }));
      handleSendEvent("dnd_changed", "quick_dock", {
        enabled: true,
        reason: "sleep_quiet_mode",
      });
      handleSendEvent("system_idle", "quick_dock", {
        enabled: true,
        idle_seconds: 900,
      });

      const isPerchedNow =
        isPerchedOnWindowRef.current || edgePeekRef.current?.side === "bottom";
      if (isPerchedNow) {
        setSleepPhase("none");
        setDeepSleepPose(selectDeepSleepPose());
        setSleepStage("deep");
        emitPlayfulReaction(
          "sleepy",
          "none",
          "本喵就在这儿闭眼打个盹，有事叫我喵~ 💤",
        );
        return;
      }

      // Calm eye-close (850ms) -> directly into lying deep sleep (crisp & natural, no clunky multi-step transition)
      const isDressed =
        ENABLE_WARDROBE_OUTFITS &&
        resolveCostumePreset(appSettings.costume) !== "classic";
      setSleepStage("drowsy");
      setSleepPhase("closing_eyes");
      emitPlayfulReaction(
        "sleepy",
        "none",
        isDressed
          ? "先把礼服收好，舒舒服服睡一觉喵~ 💤"
          : "找个暖和的姿势蜷起来，舒舒服服睡一觉喵~ 💤",
      );
      if (isDressed) {
        const tStrip = window.setTimeout(() => {
          if (!manualSleepActiveRef.current) {
            return;
          }
          handleSaveAppSettings({
            ...appSettings,
            costume: { ...COSTUME_PRESETS.classic },
          });
        }, 420);
        sleepSeqTimersRef.current.push(tStrip);
      }

      const tDeep = window.setTimeout(() => {
        if (!manualSleepActiveRef.current) {
          return;
        }
        setSleepPhase("none");
        setDeepSleepPose(selectDeepSleepPose());
        setSleepStage("deep");
      }, 2000);
      sleepSeqTimersRef.current.push(tDeep);
    }
  }, [
    appSettings,
    clearSleepSequenceTimers,
    emitPlayfulReaction,
    handleSaveAppSettings,
    handleSendEvent,
    isSleepy,
    markUserInteraction,
  ]);
  sleepStageRef.current = sleepStage;
  handleToggleSleepRef.current = handleToggleSleep;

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

  // 6b. Auto-nap: softly drift into "sleepy" after 5 minutes of zero interaction.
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

  // 6b-2. Calmly alternate deep-sleep pose (curl <-> loaf) every 3-5 minutes
  useEffect(() => {
    if (sleepStage !== "deep") {
      return;
    }
    let timerId: number | null = null;
    const scheduleNextShift = () => {
      const delayMs = 180_000 + Math.round(Math.random() * 120_000);
      timerId = window.setTimeout(() => {
        setDeepSleepPose((prev) => (prev === "curl" ? "loaf" : "curl"));
        scheduleNextShift();
      }, delayMs);
    };
    scheduleNextShift();
    return () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [sleepStage]);

  useEffect(() => {
    if (intentState.emotion !== "sleepy" || noseSquintActiveRef.current) {
      if (intentState.emotion !== "sleepy") {
        manualSleepActiveRef.current = false;
      }
      setSleepStage("awake");
      setSleepPhase((prev) => {
        if (prev === "waking_up") {
          return prev;
        }
        clearSleepSequenceTimers();
        return "none";
      });
      return;
    }
    if (manualSleepActiveRef.current) {
      // Manual Moon-mode 3-stage choreography is already driving sleepPhase & sleepStage.
      return;
    }
    setSleepStage("drowsy");
    const timer = window.setTimeout(() => {
      if (intentStateRef.current.emotion !== "sleepy") {
        return;
      }
      setSleepPhase("undressing");
      if (
        ENABLE_WARDROBE_OUTFITS &&
        resolveCostumePreset(appSettings.costume) !== "classic"
      ) {
        emitPlayfulReaction(
          "sleepy",
          "wiggle",
          "先把礼服和帽子脱下来收好，舒舒服服趴下睡一觉喵~ 💤",
        );
        handleSaveAppSettings({
          ...appSettings,
          costume: { ...COSTUME_PRESETS.classic },
        });
      }
      const tDeep = window.setTimeout(() => {
        if (intentStateRef.current.emotion !== "sleepy") {
          return;
        }
        setSleepPhase("none");
        setDeepSleepPose(selectDeepSleepPose());
        setSleepStage("deep");
      }, 1100);
      sleepSeqTimersRef.current.push(tDeep);
    }, DEEP_SLEEP_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [
    appSettings,
    clearSleepSequenceTimers,
    emitPlayfulReaction,
    handleSaveAppSettings,
    intentState.emotion,
  ]);

  // 6c. Passive bottom/side screen-edge dock & window-rim perching (with Yes/No DND confirm prompt)
  const [isPerchedOnWindow, setIsPerchedOnWindow] = useState(false);
  isPerchedOnWindowRef.current = isPerchedOnWindow;
  const [showEdgeDndPrompt, setShowEdgeDndPrompt] = useState(false);

  const edgeDndPromptActions: readonly SpeechBubbleAction[] | undefined =
    showEdgeDndPrompt
      ? [
          {
            id: "dnd-yes",
            label: "开启免打扰",
            primary: true,
            onClick: () => {
              setShowEdgeDndPrompt(false);
              handleSendEvent("dnd_changed", "edge_dock_prompt", {
                enabled: true,
                reason: "edge_dock_confirm",
              });
              if (edgePeekRef.current?.side === "bottom") {
                setDeepSleepPose("loaf");
                setSleepStage("deep");
                emitPlayfulReaction(
                  "sleepy",
                  "none",
                  "好哒，已开启免打扰模式，本喵闭眼趴好静音陪你喵~ 💤",
                );
              } else {
                emitPlayfulReaction(
                  "listening",
                  "none",
                  "好哒，已开启免打扰模式，本喵静音乖乖陪着你喵~",
                );
              }
            },
          },
          {
            id: "dnd-no",
            label: "保持互动",
            onClick: () => {
              setShowEdgeDndPrompt(false);
              emitPlayfulReaction(
                "happy",
                "none",
                "收到！不开启免打扰，那我继续在边上陪你聊天喵~",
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
          if (isFocusStudyRef.current) {
            setIsPerchedOnWindow(false);
            setShowEdgeDndPrompt(false);
            if (payload.perched) {
              void tauriBridge.detachWindowPerch();
            }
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
          if (isFocusStudyRef.current) {
            setEdgePeek(null);
            setShowEdgeDndPrompt(false);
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
                ? "本喵扒在屏幕底边啦~ 要开启【免打扰模式】（静音不乱走）吗？"
                : payload.edge === "top"
                  ? "倒挂在屏幕顶边暗中观察你喵~ 要开启【免打扰模式】吗？"
                  : payload.edge === "bottom_peek"
                    ? "从屏幕底边偷偷探头看你喵~ 要开启【免打扰模式】吗？"
                    : "本喵躲到屏边探头啦~ 要开启【免打扰模式】（静音不乱走）吗？",
            );
          } else {
            emitPlayfulReaction(
              "idle",
              "none",
              payload.edge === "bottom"
                ? "本喵乖乖扒在屏幕底边安静陪你喵~"
                : payload.edge === "top"
                  ? "倒挂在顶边安安静静暗中观察你喵~"
                  : payload.edge === "bottom_peek"
                    ? "从底边安安静静探头陪你喵~"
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
    isRunning: boolean;
    facing: -1 | 1;
    walkPhaseRad: number;
    previewOffsetX: number;
  }>({
    isWalking: false,
    isRunning: false,
    facing: 1,
    walkPhaseRad: 0,
    previewOffsetX: 0,
  });

  // Periodic ~15-min goblet drinking-water idle behavior (only in non-DND awake desktop mode)
  useEffect(() => {
    const canDrinkNow =
      !petState.dnd_mode &&
      !isFocusStudy &&
      sleepStage === "awake" &&
      sleepPhase === "none" &&
      !isPerchedOnWindow &&
      edgePeek === null &&
      !isDraggingPet &&
      !isFishTeaseMode &&
      !roamUi.isWalking &&
      !isSulking &&
      !intentState.isStreaming;
    if (!canDrinkNow) {
      setIsDrinking(false);
      return;
    }

    const drinkLines = [
      "咕咚咕咚~ 喝口水润润喉，你也别忘了喝水哦 💧",
      "本喵先干为敬！记得一起补充水分呀 💧",
      "用专属高脚杯喝水才够优雅喵~ 咕咚咕咚 ✨",
      "忙归忙，喝口水歇一歇再继续吧 💧",
    ];
    let cancelled = false;
    let startTimer: number | null = null;
    let stopTimer: number | null = null;

    const scheduleDrink = () => {
      const waitMs = Math.round((13 + Math.random() * 4) * 60 * 1000); // ~13-17 min (~15 min avg)
      startTimer = window.setTimeout(() => {
        if (cancelled) {
          return;
        }
        setIdlePosture("sit");
        setIsDrinking(true);
        const line = drinkLines[Math.floor(Math.random() * drinkLines.length)];
        emitPlayfulReaction("idle", "none", line);
        stopTimer = window.setTimeout(() => {
          if (cancelled) {
            return;
          }
          setIsDrinking(false);
          scheduleDrink();
        }, 4600);
      }, waitMs);
    };

    scheduleDrink();
    return () => {
      cancelled = true;
      if (startTimer !== null) window.clearTimeout(startTimer);
      if (stopTimer !== null) window.clearTimeout(stopTimer);
    };
  }, [
    edgePeek,
    emitPlayfulReaction,
    intentState.isStreaming,
    isDraggingPet,
    isFishTeaseMode,
    isFocusStudy,
    isPerchedOnWindow,
    isSulking,
    petState.dnd_mode,
    roamUi.isWalking,
    sleepPhase,
    sleepStage,
  ]);

  // 6b-3. Relaxed awake idle behaviors:
  // - Desktop sitting/crouch: alternate sit <-> crouch every 60-90s with occasional modular yawn (~1.85s)
  // - Perched (window/bottom edge): every 60-120s either close eyes to rest (3.5-5s) or gentle perched yawn (~1.85s)
  // - Edge peek / upside-down hanging: after 2.5 minutes of zero interaction, calmly close eyes to doze
  useEffect(() => {
    const baseQuietAwake =
      sleepStage === "awake" &&
      sleepPhase === "none" &&
      !petState.dnd_mode &&
      intentState.emotion === "idle" &&
      !intentState.isStreaming &&
      !isSpeaking &&
      !isRecording &&
      !isDraggingPet &&
      !isFishTeaseMode &&
      !roamUi.isWalking;

    if (!baseQuietAwake) {
      setIdlePosture("sit");
      setIsYawning(false);
      setIsRestingEyes(false);
      return;
    }

    const isPerchedNow = isPerchedOnWindow || edgePeek?.side === "bottom";
    const isEdgeHangPeek = edgePeek !== null && edgePeek.side !== "bottom";

    let cancelled = false;
    let mainTimer: number | null = null;
    let subTimer: number | null = null;

    if (isEdgeHangPeek) {
      setIdlePosture("sit");
      setIsYawning(false);
      setIsRestingEyes(false);
      // Upside-down / edge-peek: calmly close eyes to doze after 2.5 minutes of zero interaction
      mainTimer = window.setTimeout(() => {
        if (!cancelled) {
          setIsRestingEyes(true);
        }
      }, 150_000);
    } else if (isPerchedNow) {
      setIdlePosture("sit");
      setIsYawning(false);
      setIsRestingEyes(false);
      const schedulePerchBeat = () => {
        const delayMs = 60_000 + Math.round(Math.random() * 60_000);
        mainTimer = window.setTimeout(() => {
          if (cancelled) {
            return;
          }
          if (Math.random() < 0.42) {
            // Gentle perched yawn with modular open-mouth + closed eyes
            setIsYawning(true);
            subTimer = window.setTimeout(() => {
              if (!cancelled) {
                setIsYawning(false);
              }
            }, 1850);
          } else {
            // Cozy closed-eye sun-nap rest for 3.5-5s
            setIsRestingEyes(true);
            const restMs = 3500 + Math.round(Math.random() * 1500);
            subTimer = window.setTimeout(() => {
              if (!cancelled) {
                setIsRestingEyes(false);
              }
            }, restMs);
          }
          schedulePerchBeat();
        }, delayMs);
      };
      schedulePerchBeat();
    } else {
      setIsYawning(false);
      setIsRestingEyes(false);
      const scheduleDesktopBeat = () => {
        const delayMs = 60_000 + Math.round(Math.random() * 30_000);
        mainTimer = window.setTimeout(() => {
          if (cancelled) {
            return;
          }
          if (Math.random() < 0.35) {
            // Modular yawn in current posture (works seamlessly on both sitting and crouched!)
            setIsYawning(true);
            subTimer = window.setTimeout(() => {
              if (!cancelled) {
                setIsYawning(false);
              }
            }, 1850);
          } else {
            setIdlePosture((prev) => (prev === "crouch" ? "sit" : "crouch"));
          }
          scheduleDesktopBeat();
        }, delayMs);
      };
      scheduleDesktopBeat();
    }

    return () => {
      cancelled = true;
      if (mainTimer !== null) {
        window.clearTimeout(mainTimer);
      }
      if (subTimer !== null) {
        window.clearTimeout(subTimer);
      }
    };
  }, [
    sleepStage,
    sleepPhase,
    petState.dnd_mode,
    intentState.emotion,
    intentState.isStreaming,
    isSpeaking,
    isRecording,
    isDraggingPet,
    isPerchedOnWindow,
    edgePeek,
    isFishTeaseMode,
    roamUi.isWalking,
    interactionTick,
  ]);

  const canRoamNow =
    roamingEnabled &&
    !isFishTeaseMode &&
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
            if (escapeSprintRef.current.active) {
              escapeSprintRef.current.facing = nextFacing;
              lastSentRoamVxRef.current = nextFacing * 72;
              setRoamUi((prev) => ({
                ...prev,
                facing: nextFacing,
              }));
              return;
            }
            // 35% natural chance to pause at the screen edge and peek playfully before returning
            if (canRoamRef.current && Math.random() < 0.35) {
              const side: "left" | "right" = nextFacing > 0 ? "left" : "right";
              const pose = Math.random() < 0.65 ? "normal" : "timid";
              roamStateRef.current = createInitialRoamState(55);
              lastSentRoamVxRef.current = 0;
              void tauriBridge.setRoamVelocity(0);
              setRoamUi((prev) => ({ ...prev, isWalking: false, facing: nextFacing }));
              clearEdgePeekTimers();
              setEdgePeek({ side, pose });
              void tauriBridge.moveToScreenEdge(side, 0.44, 440);
              const tFinishPeek = window.setTimeout(() => {
                if (edgePeekRef.current) {
                  void tauriBridge.moveToScreenEdge(side, 0.04, 340);
                }
              }, 440 + 380);
              edgePeekTimersRef.current.push(tFinishPeek);
              emitPlayfulReaction(
                "listening",
                "none",
                pose === "timid"
                  ? "走到屏边啦…悄悄瞄一眼你在干嘛喵？"
                  : "散步到屏边，探个头陪你呀喵~",
              );
              const strollPeekMs = Math.round(3000 + Math.random() * 12000);
              const autoReturn = window.setTimeout(() => {
                returnFromEdgePeek(false);
              }, strollPeekMs);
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

      if (escapeSprintRef.current.active) {
        escapeSprintRef.current.phaseRad +=
          dtSec * escapeSprintRef.current.cadenceRadPerSec;
        const sprintFacing = escapeSprintRef.current.facing;
        const sprintPhase = escapeSprintRef.current.phaseRad;
        const sprintRunning = escapeSprintRef.current.isRunning;
        setRoamUi((prev) => ({
          ...prev,
          isWalking: true,
          isRunning: sprintRunning,
          facing: sprintFacing,
          walkPhaseRad: sprintPhase,
        }));
        return;
      }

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
            isRunning: false,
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
              isRunning: false,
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
          prev.isWalking || prev.isRunning || prev.walkPhaseRad !== 0
            ? {
                ...prev,
                isWalking: false,
                isRunning: false,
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

  // Pure cow-cat release hides outfits by default until all poses have matching assets (set VITE_ENABLE_OUTFITS=true to enable)
  const ENABLE_WARDROBE_FOR_BASE_RELEASE = ENABLE_WARDROBE_OUTFITS;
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
          ? "戴上绯红礼帽与单片眼镜，本喵现在是 NOVA 绅士喵！"
          : nextPreset === "nova_lady"
            ? "换上珍珠蕾丝短披肩和玫瑰羽帽，今天优雅登场喵~"
            : nextPreset === "christmas_gala"
              ? "换上红绿松绒星芒礼帽与蕾丝披肩，祝铲屎官圣诞快乐喵~"
              : "换回经典猫咪造型啦，轻松自在喵！";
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
      const u2 = await tauriBridge.listenPlatformEvent<WindowDragEndedPayload | void>(
        PET_PLATFORM_EVENTS.WINDOW_DRAG_ENDED,
        (payload) => {
          if (!disposed) {
            setIsDraggingPet(false);
            const wasDocked = Boolean(
              (payload && typeof payload === "object" && payload.docked) ||
                edgePeekRef.current !== null,
            );
            if (wasDocked) {
              return;
            }
            const current = intentStateRef.current;
            if (current.emotion === "dizzy") {
              return;
            }
            if (dragPoseRef.current === "flail") {
              triggerFlailEscapeAndPeek("nearest");
            } else if (dragPoseRef.current === "pout") {
              emitPlayfulReaction(
                "idle",
                "wiggle",
                "哼，算你识相放我下来了，下次抱之前要先打招呼喵！",
              );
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
        className={`pet-stage${
          edgePeek?.side === "left"
            ? " is-edge-peek-left"
            : edgePeek?.side === "right"
              ? " is-edge-peek-right"
              : edgePeek?.side === "top"
                ? " is-edge-peek-top"
                : edgePeek?.side === "bottom"
                  ? " is-edge-peek-bottom"
                  : edgePeek?.side === "bottom_peek"
                    ? " is-edge-peek-bottom is-edge-peek-bottom-head"
                    : ""
        }`}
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
          autoFadeMs={showEdgeDndPrompt ? 14000 : undefined}
          promptActions={edgeDndPromptActions}
          onDismiss={() => setShowEdgeDndPrompt(false)}
          onHoverChange={setIsHoveringBubble}
        />

        <div
          className="pet-interactive-cluster"
          onMouseEnter={() => setIsHoveringDock(true)}
          onMouseLeave={() => setIsHoveringDock(false)}
        >
          {isFishTeaseMode && (
            <button
              type="button"
              className="fish-tease-pill"
              data-testid="fish-tease-exit-pill"
              data-pet-interactive="true"
              onClick={() => stopFishTeaseMode(true)}
            >
              逗猫棒中 · 点我结束
            </button>
          )}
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
            costume={
              ENABLE_WARDROBE_FOR_BASE_RELEASE
                ? normalizeCostumeSettings(appSettings.costume)
                : COSTUME_PRESETS.classic
            }
            isWalking={isFishTeaseMode ? fishChaseState.chasing : roamUi.isWalking}
            isRunning={
              isFishTeaseMode
                ? fishChaseState.chasing && fishChaseState.running
                : roamUi.isRunning
            }
            isPerched={isPerchedOnWindow}
            sleepStage={sleepStage}
            sleepPhase={sleepPhase}
            deepSleepPose={deepSleepPose}
            idlePosture={idlePosture}
            isYawning={isYawning}
            isRestingEyes={isRestingEyes}
            facingDir={isFishTeaseMode ? fishChaseState.facing : roamUi.facing}
            walkPhaseRad={roamUi.walkPhaseRad}
            walkCadence={
              isFishTeaseMode
                ? fishChaseState.running
                  ? 11.5
                  : 7.4
                : escapeSprintRef.current.active
                  ? escapeSprintRef.current.cadenceRadPerSec
                  : 6.0
            }
            isFishTeaseMode={isFishTeaseMode}
            feedTriggerKey={feedTriggerKey}
            tailThumpTriggerKey={tailThumpTriggerKey}
            grumpyPoutTriggerKey={grumpyPoutTriggerKey}
            isSulking={isSulking}
            isFocusStudy={isFocusStudy}
            studyMilestoneTriggerKey={studyMilestoneTriggerKey}
            isDrinking={isDrinking}
            width={canvasWidth}
            height={canvasHeight}
            onPetHead={handlePetHead}
            onTouchZone={handleTouchZone}
            onRubHead={handleRubHead}
            onDragStart={handleDragStart}
            onContextMenu={undefined}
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
              onToggleSleep={() => {
                stopFishTeaseMode(false);
                handleToggleSleep();
              }}
              isFocusStudy={isFocusStudy}
              onToggleFocusStudy={handleToggleFocusStudy}
              onFeedFish={handleFeedFish}
              isFishTeaseMode={isFishTeaseMode}
              onToggleFishTease={handleToggleFishTease}
              activeCostumePreset={
                ENABLE_WARDROBE_FOR_BASE_RELEASE ? activeCostumePreset : "classic"
              }
              onSelectCostumePreset={
                ENABLE_WARDROBE_FOR_BASE_RELEASE
                  ? handleSelectCostumePreset
                  : undefined
              }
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
    </div>
  );
}

export default App;
