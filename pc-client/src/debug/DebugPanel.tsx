/**
 * AI Desktop Pet — Collapsible Debug Hardware Simulator Panel
 *
 * Implements the PC digital-twin hardware simulator defined in:
 * - docs/design/architecture.md (§2.2)
 * - docs/design/protocol.md (§3.4, §3.6, §6.2)
 * - docs/design/roadmap.md (§2.1, §2.3 Wave 2 p0-pc-debug)
 *
 * All simulated hardware triggers emit standard WebSocket `event` / `abort`
 * payloads identical to physical ESP32 / vehicle sensors.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import type {
  Emotion,
  EventName,
  EventPayload,
  PetStateSnapshot,
  WsConnectionStatus,
  WsLogEntry,
} from "../types/protocol";
import { testLlmConnection } from "../ws/localBrain";

export type WsLogFilter = "all" | "intent" | "event" | "system";

export interface DebugPanelProps {
  isOpen: boolean;
  onClose: () => void;
  connectionStatus: WsConnectionStatus;
  wsUrl: string;
  onReconnect?: () => void;
  petState: PetStateSnapshot;
  activeL2TurnId: string | null;
  logs: WsLogEntry[];
  onClearLogs: () => void;
  onSendEvent: (
    name: EventName,
    source: string,
    payload?: EventPayload,
  ) => void;
  onSendText: (text: string) => void;
  onAbort: () => void;
  /** Optional P1 push-to-talk & synthetic voice controls. */
  onStartVoiceCapture?: () => void;
  onStopVoiceCapture?: () => void;
  onSimulateVoiceInput?: () => void;
  isRecording?: boolean;
  isSpeaking?: boolean;
  voiceError?: string | null;
  /** Optional extra hook slot for custom voice controls. */
  extraVoiceControls?: ReactNode;
  /** Whether to expand experimental vehicle controls by default (default false in desktop mode). */
  defaultShowVehicleControls?: boolean;
  /** True when operating in standalone local mode without an external pet-core server. */
  isLocalMode?: boolean;
  /** Persisted connection & direct LLM settings for desktop mode. */
  appSettings?: {
    wsUrl: string;
    llmBaseUrl: string;
    llmApiKey: string;
    llmModel: string;
  };
  /** Called when the user saves updated connection / LLM settings. */
  onSaveAppSettings?: (next: {
    wsUrl: string;
    llmBaseUrl: string;
    llmApiKey: string;
    llmModel: string;
  }) => void;
}

const DEBUG_SOURCE = "debug_panel";
const DEFAULT_PET_HEAD_INTENSITY = 0.7;
const HEAVY_PET_HEAD_INTENSITY = 0.9;
const SCROLL_PIN_THRESHOLD_PX = 16;

const CONNECTION_LABELS: Record<WsConnectionStatus, string> = {
  connected: "已连接",
  connecting: "连接中",
  reconnecting: "重连中",
  disconnected: "未连接",
};

const EMOTION_LABELS: Record<Emotion, string> = {
  idle: "待机",
  happy: "开心",
  listening: "倾听",
  thinking: "思考",
  sleepy: "困倦",
  dizzy: "眩晕",
  surprised: "惊讶",
  shy: "害羞",
};

const LOG_FILTERS: ReadonlyArray<{ id: WsLogFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "intent", label: "Intent" },
  { id: "event", label: "Event" },
  { id: "system", label: "System" },
];

const PANEL_ROOT_STYLE: CSSProperties = {
  pointerEvents: "auto",
};

const HEADER_CONTROLS_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  flexShrink: 0,
};

const STATUS_TEXT_STYLE: CSSProperties = {
  fontSize: 10,
  fontWeight: 500,
  color: "var(--pet-text-muted)",
};

const META_STRIP_STYLE: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 6,
};

const CHIP_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  padding: "2px 7px",
  borderRadius: 999,
  background: "rgba(15, 23, 42, 0.6)",
  border: "1px solid var(--pet-glass-border)",
  fontSize: 10.5,
  lineHeight: 1.4,
  color: "var(--pet-text-muted)",
  maxWidth: "100%",
  overflow: "hidden",
};

const CHIP_VALUE_STYLE: CSSProperties = {
  color: "var(--pet-text)",
  fontFamily: "var(--pet-font-mono)",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const CHIP_ACTIVE_STYLE: CSSProperties = {
  ...CHIP_STYLE,
  background: "var(--pet-accent-soft)",
  borderColor: "rgba(96, 165, 250, 0.45)",
  color: "#bfdbfe",
};

const CHIP_WARNING_STYLE: CSSProperties = {
  ...CHIP_STYLE,
  background: "rgba(251, 191, 36, 0.16)",
  borderColor: "rgba(251, 191, 36, 0.42)",
  color: "#fde68a",
};

const CHIP_DANGER_STYLE: CSSProperties = {
  ...CHIP_STYLE,
  background: "var(--pet-danger-soft)",
  borderColor: "rgba(248, 113, 113, 0.48)",
  color: "#fecaca",
};

const CHIP_SUCCESS_STYLE: CSSProperties = {
  ...CHIP_STYLE,
  background: "rgba(52, 211, 153, 0.16)",
  borderColor: "rgba(52, 211, 153, 0.44)",
  color: "#a7f3d0",
};

const VOICE_HEADER_ROW_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 6,
  flexWrap: "wrap",
};

const VOICE_PTT_BTN_STYLE: CSSProperties = {
  touchAction: "none",
};

const VOICE_ERROR_STYLE: CSSProperties = {
  padding: "4px 8px",
  borderRadius: "var(--pet-radius-sm)",
  background: "rgba(248, 113, 113, 0.12)",
  border: "1px solid rgba(248, 113, 113, 0.35)",
  color: "#fecaca",
  fontSize: 10.5,
  lineHeight: 1.4,
  wordBreak: "break-word",
};

const SLIDER_ROW_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "4px 8px",
  borderRadius: "var(--pet-radius-sm)",
  background: "rgba(15, 23, 42, 0.48)",
  border: "1px solid var(--pet-glass-border)",
  fontSize: 11,
  color: "var(--pet-text-muted)",
};

const SLIDER_INPUT_STYLE: CSSProperties = {
  flex: "1 1 auto",
  minWidth: 0,
  accentColor: "var(--pet-accent)",
  cursor: "pointer",
};

const SLIDER_VALUE_STYLE: CSSProperties = {
  fontFamily: "var(--pet-font-mono)",
  fontSize: 11,
  color: "var(--pet-text)",
  minWidth: 84,
  textAlign: "right",
};

const FILTER_ROW_STYLE: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 4,
};

const FILTER_PILL_STYLE: CSSProperties = {
  padding: "2px 7px",
  borderRadius: 999,
  fontSize: 10,
  lineHeight: 1.4,
};

const LOG_COLLAPSE_BTN_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 4,
  padding: 0,
  border: "none",
  background: "transparent",
  color: "var(--pet-text-muted)",
  fontFamily: "inherit",
  fontSize: 10,
  fontWeight: 600,
  letterSpacing: "0.05em",
  textTransform: "uppercase",
  cursor: "pointer",
};

const LOG_ROW_INTERACTIVE_STYLE: CSSProperties = {
  cursor: "pointer",
  alignItems: "baseline",
};

const LOG_PAYLOAD_PRE_STYLE: CSSProperties = {
  margin: "2px 0 4px 0",
  padding: "6px 8px",
  borderRadius: 6,
  background: "rgba(15, 23, 42, 0.88)",
  border: "1px solid var(--pet-glass-border)",
  color: "var(--pet-text)",
  fontFamily: "var(--pet-font-mono)",
  fontSize: 10,
  lineHeight: 1.45,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  overflowX: "auto",
  userSelect: "text",
  WebkitUserSelect: "text",
};

const LOG_EMPTY_STYLE: CSSProperties = {
  padding: "12px 6px",
  textAlign: "center",
  color: "var(--pet-text-dim)",
  fontSize: 11,
  fontFamily: "var(--pet-font-sans)",
};

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(100, value));
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function formatLogTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) {
    return "--:--:--.---";
  }
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
}

function matchesLogFilter(entry: WsLogEntry, filter: WsLogFilter): boolean {
  if (filter === "all") {
    return true;
  }
  if (filter === "intent") {
    return entry.type === "intent";
  }
  if (filter === "event") {
    return entry.type === "event";
  }
  // "system": hello, hello_ack, state_sync, abort, abort_ack, ping, pong, audio_*, binary, error, etc.
  return entry.type !== "intent" && entry.type !== "event";
}

function formatExpandedPayload(entry: WsLogEntry): string {
  if (entry.raw !== undefined) {
    try {
      return JSON.stringify(entry.raw, null, 2);
    } catch {
      return entry.summary;
    }
  }
  try {
    const parsed: unknown = JSON.parse(entry.summary);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return entry.summary;
  }
}

function stopMouseDownPropagation(event: MouseEvent<HTMLElement>): void {
  event.stopPropagation();
}

export function DebugPanel({
  isOpen,
  onClose,
  connectionStatus,
  wsUrl,
  onReconnect,
  petState,
  activeL2TurnId,
  logs,
  onClearLogs,
  onSendEvent,
  onSendText,
  onAbort,
  onStartVoiceCapture,
  onStopVoiceCapture,
  onSimulateVoiceInput,
  isRecording = false,
  isSpeaking = false,
  voiceError = null,
  extraVoiceControls,
  defaultShowVehicleControls = false,
  isLocalMode = false,
  appSettings,
  onSaveAppSettings,
}: DebugPanelProps): ReactElement | null {
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [isLogsExpanded, setIsLogsExpanded] = useState(true);
  const [showVehicleControls, setShowVehicleControls] = useState(
    defaultShowVehicleControls,
  );
  const [showSettings, setShowSettings] = useState(false);
  const [draftWsUrl, setDraftWsUrl] = useState(appSettings?.wsUrl ?? wsUrl);
  const [draftBaseUrl, setDraftBaseUrl] = useState(
    appSettings?.llmBaseUrl ?? "https://api.openai.com/v1",
  );
  const [draftApiKey, setDraftApiKey] = useState(appSettings?.llmApiKey ?? "");
  const [draftModel, setDraftModel] = useState(
    appSettings?.llmModel ?? "gpt-4o-mini",
  );
  const [settingsSavedHint, setSettingsSavedHint] = useState(false);
  const [testingLlm, setTestingLlm] = useState(false);
  const [testFeedback, setTestFeedback] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [petIntensity, setPetIntensity] = useState(DEFAULT_PET_HEAD_INTENSITY);
  const [textInput, setTextInput] = useState("");
  const [logFilter, setLogFilter] = useState<WsLogFilter>("all");
  const [expandedLogIds, setExpandedLogIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [isManualScrollPause, setIsManualScrollPause] = useState(false);
  const [isScrollPinned, setIsScrollPinned] = useState(true);

  const logListRef = useRef<HTMLDivElement | null>(null);

  // Re-expand panel body whenever the user opens it from the context menu.
  useEffect(() => {
    if (isOpen) {
      setIsCollapsed(false);
    }
  }, [isOpen]);

  // Clear stale expanded log references when logs are cleared externally.
  useEffect(() => {
    if (logs.length === 0 && expandedLogIds.size > 0) {
      setExpandedLogIds(new Set());
    }
  }, [logs.length, expandedLogIds.size]);

  const filteredLogs = useMemo(
    () => logs.filter((entry) => matchesLogFilter(entry, logFilter)),
    [logs, logFilter],
  );

  const lastFilteredLogId =
    filteredLogs.length > 0
      ? filteredLogs[filteredLogs.length - 1].id
      : null;

  const autoScrollActive = !isManualScrollPause && isScrollPinned;

  useEffect(() => {
    if (!isOpen || isCollapsed || !isLogsExpanded || !autoScrollActive) {
      return;
    }
    const listEl = logListRef.current;
    if (listEl) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  }, [
    isOpen,
    isCollapsed,
    isLogsExpanded,
    autoScrollActive,
    filteredLogs.length,
    lastFilteredLogId,
  ]);

  const handleLogScroll = useCallback(() => {
    const listEl = logListRef.current;
    if (!listEl) {
      return;
    }
    const distanceFromBottom =
      listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight;
    setIsScrollPinned(distanceFromBottom <= SCROLL_PIN_THRESHOLD_PX);
  }, []);

  const handleToggleAutoScroll = useCallback(() => {
    if (autoScrollActive) {
      setIsManualScrollPause(true);
      return;
    }
    setIsManualScrollPause(false);
    setIsScrollPinned(true);
    const listEl = logListRef.current;
    if (listEl) {
      listEl.scrollTop = listEl.scrollHeight;
    }
  }, [autoScrollActive]);

  const handleClearLogsClick = useCallback(() => {
    setExpandedLogIds(new Set());
    onClearLogs();
  }, [onClearLogs]);

  const handleToggleLogExpand = useCallback((id: string) => {
    setExpandedLogIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const handleTextSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const trimmed = textInput.trim();
      if (trimmed.length === 0) {
        return;
      }
      onSendText(trimmed);
      setTextInput("");
    },
    [textInput, onSendText],
  );

  const handleTextKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      // Prevent premature form submission while confirming CJK IME composition.
      if (event.key === "Enter" && event.nativeEvent.isComposing) {
        event.preventDefault();
      }
    },
    [],
  );

  const handlePetHead = useCallback(() => {
    onSendEvent("pet_head", DEBUG_SOURCE, {
      intensity: roundTenth(petIntensity),
      text: null,
    });
  }, [onSendEvent, petIntensity]);

  const handleHeavyPetHead = useCallback(() => {
    onSendEvent("pet_head", DEBUG_SOURCE, {
      intensity: HEAVY_PET_HEAD_INTENSITY,
      text: null,
    });
  }, [onSendEvent]);

  const handleHardBrake = useCallback(() => {
    onSendEvent("shake", DEBUG_SOURCE, {
      intensity: 0.9,
      reason: "hard_brake",
    });
  }, [onSendEvent]);

  const handleDesktopShake = useCallback(() => {
    onSendEvent("shake", DEBUG_SOURCE, {
      intensity: 0.8,
      reason: "desktop_shake",
    });
  }, [onSendEvent]);

  const handleVehicleIgnitionOff = useCallback(() => {
    onSendEvent("vehicle_ignition_off", DEBUG_SOURCE, {});
  }, [onSendEvent]);

  const handleToggleDnd = useCallback(() => {
    onSendEvent("dnd_changed", DEBUG_SOURCE, {
      enabled: !petState.dnd_mode,
      reason: "manual_debug",
    });
  }, [onSendEvent, petState.dnd_mode]);

  const handleEnterSystemIdle = useCallback(() => {
    onSendEvent("system_idle", DEBUG_SOURCE, {
      enabled: true,
      idle_seconds: 900,
    });
  }, [onSendEvent]);

  const handleWakeSystemIdle = useCallback(() => {
    onSendEvent("system_idle", DEBUG_SOURCE, {
      enabled: false,
      idle_seconds: 0,
    });
  }, [onSendEvent]);

  const handlePttPointerDown = useCallback(
    (event: PointerEvent<HTMLButtonElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) {
        return;
      }
      event.preventDefault();
      onStartVoiceCapture?.();
    },
    [onStartVoiceCapture],
  );

  const handlePttPointerStop = useCallback(() => {
    onStopVoiceCapture?.();
  }, [onStopVoiceCapture]);

  if (!isOpen) {
    return null;
  }

  const energyPct = clampPercent(petState.energy);
  const affinityPct = clampPercent(petState.affinity);
  const energyFillColor =
    energyPct < 20 ? "var(--pet-warning)" : "var(--pet-accent)";
  const affinityFillColor = "var(--pet-success)";
  const hasActiveTurn = activeL2TurnId !== null && activeL2TurnId.length > 0;
  const hasBuiltInVoiceControls = Boolean(
    onStartVoiceCapture ||
      onStopVoiceCapture ||
      onSimulateVoiceInput ||
      isRecording ||
      isSpeaking ||
      voiceError,
  );
  const expectedPetEmotion =
    petIntensity >= 0.8 ||
    (petState.affinity >= 80 && petIntensity >= 0.6)
      ? "shy"
      : "happy";

  return (
    <aside
      className={`debug-panel${isCollapsed ? " debug-panel--collapsed" : ""}`}
      style={PANEL_ROOT_STYLE}
      aria-label="桌宠控制与调试面板"
      data-testid="debug-panel"
      onMouseDown={stopMouseDownPropagation}
    >
      {/* Panel Header */}
      <div className="debug-panel__header">
        <h2 className="debug-panel__title" data-tauri-drag-region>
          <span
            className={`pet-status-dot ${isLocalMode ? "is-connected" : `is-${connectionStatus}`}`}
            aria-hidden="true"
          />
          <span data-tauri-drag-region>桌宠控制面板</span>
          <span style={STATUS_TEXT_STYLE} data-tauri-drag-region>
            {isLocalMode
              ? appSettings?.llmApiKey
                ? "直连 AI"
                : "本地模式"
              : CONNECTION_LABELS[connectionStatus]}
          </span>
        </h2>

        <div style={HEADER_CONTROLS_STYLE}>
          {onSaveAppSettings && (
            <button
              type="button"
              className="debug-panel__toggle"
              onClick={() => {
                setShowSettings((prev) => !prev);
                setSettingsSavedHint(false);
                setTestFeedback(null);
              }}
              aria-expanded={showSettings}
              data-testid="debug-settings-btn"
            >
              设置
            </button>
          )}
          {onReconnect && (
            <button
              type="button"
              className="debug-panel__toggle"
              onClick={onReconnect}
              title={`连接后端内核 ${wsUrl}`}
              data-testid="debug-reconnect-btn"
            >
              重连
            </button>
          )}
          <button
            type="button"
            className="debug-panel__toggle"
            onClick={() => setIsCollapsed((prev) => !prev)}
            aria-expanded={!isCollapsed}
            data-testid="debug-collapse-btn"
          >
            {isCollapsed ? "展开" : "折叠"}
          </button>
          <button
            type="button"
            className="debug-panel__toggle"
            onClick={onClose}
            aria-label="关闭调试面板"
            data-testid="debug-close-btn"
          >
            ×
          </button>
        </div>
      </div>

      {!isCollapsed && (
        <div className="debug-panel__body">
          {showSettings && onSaveAppSettings && (
            <section
              className="debug-panel__section"
              aria-label="连接与模型设置"
              data-testid="debug-settings-section"
            >
              <div className="debug-panel__section-title">
                连接与模型设置 / Settings
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  onSaveAppSettings({
                    wsUrl: draftWsUrl.trim() || wsUrl,
                    llmBaseUrl:
                      draftBaseUrl.trim() || "https://api.openai.com/v1",
                    llmApiKey: draftApiKey.trim(),
                    llmModel: draftModel.trim() || "gpt-4o-mini",
                  });
                  setSettingsSavedHint(true);
                }}
                style={{ display: "flex", flexDirection: "column", gap: 6 }}
              >
                <input
                  type="text"
                  className="debug-panel__input"
                  value={draftWsUrl}
                  onChange={(e) => setDraftWsUrl(e.target.value)}
                  placeholder="pet-core WS 地址 (如 ws://127.0.0.1:8765/ws/pet)"
                  aria-label="WS 地址"
                />
                <input
                  type="text"
                  className="debug-panel__input"
                  value={draftBaseUrl}
                  onChange={(e) => setDraftBaseUrl(e.target.value)}
                  placeholder="直连 LLM Base URL (如 https://api.deepseek.com/v1)"
                  aria-label="LLM Base URL"
                />
                <input
                  type="password"
                  className="debug-panel__input"
                  value={draftApiKey}
                  onChange={(e) => setDraftApiKey(e.target.value)}
                  placeholder="直连 LLM API Key (留空使用内置离线回复)"
                  aria-label="LLM API Key"
                />
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    type="text"
                    className="debug-panel__input"
                    value={draftModel}
                    onChange={(e) => setDraftModel(e.target.value)}
                    placeholder="模型名称 (如 deepseek-chat / gpt-4o-mini)"
                    aria-label="LLM 模型"
                  />
                  <button
                    type="button"
                    className="debug-panel__btn"
                    disabled={testingLlm || draftApiKey.trim().length === 0}
                    data-testid="debug-settings-test-btn"
                    onClick={() => {
                      const nextSettings = {
                        wsUrl: draftWsUrl.trim() || wsUrl,
                        llmBaseUrl:
                          draftBaseUrl.trim() || "https://api.openai.com/v1",
                        llmApiKey: draftApiKey.trim(),
                        llmModel: draftModel.trim() || "gpt-4o-mini",
                      };
                      onSaveAppSettings(nextSettings);
                      setSettingsSavedHint(false);
                      setTestingLlm(true);
                      setTestFeedback(null);
                      void testLlmConnection(nextSettings).then((result) => {
                        setTestingLlm(false);
                        setTestFeedback(result);
                      });
                    }}
                  >
                    {testingLlm ? "测试中…" : "测试"}
                  </button>
                  <button
                    type="submit"
                    className="debug-panel__btn debug-panel__btn--primary"
                    data-testid="debug-settings-save-btn"
                  >
                    保存
                  </button>
                </div>
                {settingsSavedHint && (
                  <span style={{ fontSize: 11, color: "var(--pet-success)" }}>
                    已保存配置
                  </span>
                )}
                {testFeedback && (
                  <span
                    style={{
                      fontSize: 11,
                      color: testFeedback.ok
                        ? "var(--pet-success)"
                        : "var(--pet-danger)",
                      wordBreak: "break-word",
                    }}
                  >
                    {testFeedback.message}
                  </span>
                )}
              </form>
            </section>
          )}

          {/* 1. Live Pet State Strip */}
          <section className="debug-panel__section" aria-label="宠物实时状态">
            <div className="debug-panel__section-title">实时状态 / State</div>

            <div style={META_STRIP_STYLE}>
              <span style={CHIP_STYLE} title={wsUrl}>
                <span>{isLocalMode ? "模式" : "WS"}</span>
                <span style={CHIP_VALUE_STYLE}>
                  {isLocalMode
                    ? appSettings?.llmApiKey
                      ? `直连 AI (${appSettings.llmModel})`
                      : "本地离线（可在「设置」填 API Key）"
                    : wsUrl}
                </span>
              </span>

              <span style={CHIP_ACTIVE_STYLE} data-testid="debug-emotion-badge">
                <span>情绪</span>
                <span style={CHIP_VALUE_STYLE}>
                  {EMOTION_LABELS[petState.current_emotion]} (
                  {petState.current_emotion})
                </span>
              </span>

              <span
                style={petState.dnd_mode ? CHIP_WARNING_STYLE : CHIP_STYLE}
                data-testid="debug-dnd-badge"
              >
                <span>DND</span>
                <span style={CHIP_VALUE_STYLE}>
                  {petState.dnd_mode ? "ON" : "OFF"}
                </span>
              </span>

              {petState.driving_mode && (
                <span
                  style={CHIP_WARNING_STYLE}
                  data-testid="debug-driving-badge"
                >
                  <span>驾驶模式</span>
                </span>
              )}

              <span
                style={hasActiveTurn ? CHIP_ACTIVE_STYLE : CHIP_STYLE}
                title={
                  hasActiveTurn
                    ? `当前活跃 L2 轮次: ${activeL2TurnId}`
                    : "当前无活跃 L2 轮次"
                }
                data-testid="debug-turn-badge"
              >
                <span>Turn</span>
                <span style={CHIP_VALUE_STYLE}>
                  {hasActiveTurn ? activeL2TurnId : "无活跃轮次"}
                </span>
              </span>
            </div>

            <div className="debug-panel__stats">
              <div className="debug-panel__stat">
                <div className="debug-panel__stat-row">
                  <span>精力 Energy</span>
                  <span style={{ fontFamily: "var(--pet-font-mono)" }}>
                    {energyPct.toFixed(1)}
                  </span>
                </div>
                <div className="debug-panel__bar">
                  <div
                    className="debug-panel__bar-fill"
                    style={{
                      width: `${energyPct}%`,
                      background: energyFillColor,
                    }}
                  />
                </div>
              </div>

              <div className="debug-panel__stat">
                <div className="debug-panel__stat-row">
                  <span>好感 Affinity</span>
                  <span style={{ fontFamily: "var(--pet-font-mono)" }}>
                    {affinityPct.toFixed(1)}
                  </span>
                </div>
                <div className="debug-panel__bar">
                  <div
                    className="debug-panel__bar-fill"
                    style={{
                      width: `${affinityPct}%`,
                      background: affinityFillColor,
                    }}
                  />
                </div>
              </div>
            </div>
          </section>

          {/* 2. Text Chat Input (L2) */}
          <section className="debug-panel__section" aria-label="文字对话输入">
            <div className="debug-panel__section-title">文字对话 / L2 Chat</div>
            <form
              className="debug-panel__input-row"
              onSubmit={handleTextSubmit}
            >
              <input
                type="text"
                className="debug-panel__input"
                placeholder="输入消息，按 Enter 发送..."
                value={textInput}
                onChange={(event) => setTextInput(event.target.value)}
                onKeyDown={handleTextKeyDown}
                aria-label="发送对话文本"
                data-testid="debug-text-input"
              />
              <button
                type="submit"
                className="debug-panel__btn debug-panel__btn--primary"
                disabled={textInput.trim().length === 0}
                data-testid="debug-text-send-btn"
              >
                发送
              </button>
            </form>
          </section>

          {/* 3. Desktop & Sensor Controls */}
          <section className="debug-panel__section" aria-label="桌面互动与控制">
            <div className="debug-panel__section-title">
              桌面互动 / Desktop Controls
            </div>

            <label style={SLIDER_ROW_STYLE}>
              <span>摸头强度</span>
              <input
                type="range"
                min={0.1}
                max={1.0}
                step={0.1}
                value={petIntensity}
                onChange={(event) =>
                  setPetIntensity(roundTenth(Number(event.target.value)))
                }
                style={SLIDER_INPUT_STYLE}
                aria-label="摸头强度"
                data-testid="debug-pet-intensity-slider"
              />
              <span style={SLIDER_VALUE_STYLE}>
                {petIntensity.toFixed(1)} → {expectedPetEmotion}
              </span>
            </label>

            <div className="debug-panel__actions">
              <button
                type="button"
                className="debug-panel__btn debug-panel__btn--primary"
                onClick={handlePetHead}
                title={`发送 pet_head (intensity: ${petIntensity.toFixed(1)})`}
                data-testid="debug-pet-head-btn"
              >
                摸头 ({petIntensity.toFixed(1)})
              </button>

              <button
                type="button"
                className="debug-panel__btn"
                onClick={handleHeavyPetHead}
                title="发送高强度 pet_head (intensity: 0.9 -> shy)"
                data-testid="debug-pet-head-heavy-btn"
              >
                重度摸头 (0.9)
              </button>

              <button
                type="button"
                className="debug-panel__btn debug-panel__btn--warning"
                onClick={handleDesktopShake}
                title='发送 shake (intensity: 0.8, reason: "desktop_shake")'
                data-testid="debug-shake-btn"
              >
                模拟晃动
              </button>

              <button
                type="button"
                className="debug-panel__btn debug-panel__btn--danger"
                onClick={onAbort}
                title={
                  hasActiveTurn
                    ? `立即打断活跃轮次 ${activeL2TurnId}`
                    : "当前无活跃轮次（仍可点击测试幂等 abort_ack）"
                }
                data-testid="debug-abort-btn"
              >
                {hasActiveTurn ? "模拟打断 (活跃)" : "模拟打断 (空闲)"}
              </button>

              <button
                type="button"
                className={`debug-panel__btn${
                  petState.dnd_mode ? " debug-panel__btn--active" : ""
                }`}
                onClick={handleToggleDnd}
                aria-pressed={petState.dnd_mode}
                title={`切换免打扰至 ${!petState.dnd_mode ? "开启" : "关闭"}`}
                data-testid="debug-dnd-btn"
              >
                免打扰: {petState.dnd_mode ? "开" : "关"}
              </button>

              <button
                type="button"
                className="debug-panel__btn"
                onClick={handleEnterSystemIdle}
                title="发送 system_idle (enabled: true, idle_seconds: 900)"
                data-testid="debug-idle-enter-btn"
              >
                模拟空闲 15m
              </button>

              <button
                type="button"
                className="debug-panel__btn"
                onClick={handleWakeSystemIdle}
                title="发送 system_idle (enabled: false, idle_seconds: 0)"
                data-testid="debug-idle-wake-btn"
              >
                唤醒活跃
              </button>
            </div>

            <div style={{ marginTop: 8 }}>
              <button
                type="button"
                className="debug-panel__toggle"
                onClick={() => setShowVehicleControls((prev) => !prev)}
                aria-expanded={showVehicleControls}
                data-testid="debug-vehicle-toggle"
              >
                {showVehicleControls ? "▾" : "▸"} 车载实验模拟（远期预留）
              </button>

              {showVehicleControls && (
                <div
                  className="debug-panel__actions"
                  style={{ marginTop: 6 }}
                  data-testid="debug-vehicle-controls"
                >
                  <button
                    type="button"
                    className="debug-panel__btn debug-panel__btn--warning"
                    onClick={handleHardBrake}
                    title='发送 shake (intensity: 0.9, reason: "hard_brake")'
                    data-testid="debug-hard-brake-btn"
                  >
                    模拟急刹车
                  </button>

                  <button
                    type="button"
                    className="debug-panel__btn"
                    onClick={handleVehicleIgnitionOff}
                    title="发送 vehicle_ignition_off (取消活跃 L2 并进入 sleepy)"
                    data-testid="debug-ignition-off-btn"
                  >
                    模拟熄火
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* 4. P1 Voice Controls (PTT, Synthetic Speech Loop & Live Audio Status) */}
          {(hasBuiltInVoiceControls || extraVoiceControls != null) && (
            <section
              className="debug-panel__section"
              aria-label="语音控制"
              data-testid="debug-voice-section"
            >
              <div style={VOICE_HEADER_ROW_STYLE}>
                <div className="debug-panel__section-title">
                  语音控制 / Voice
                </div>
                <div style={META_STRIP_STYLE}>
                  {isRecording && (
                    <span
                      style={CHIP_DANGER_STYLE}
                      data-testid="debug-voice-recording-indicator"
                    >
                      🎙️ 录音中
                    </span>
                  )}
                  {isSpeaking && (
                    <span
                      style={CHIP_SUCCESS_STYLE}
                      data-testid="debug-voice-speaking-indicator"
                    >
                      🔊 播放中
                    </span>
                  )}
                </div>
              </div>

              {(onStartVoiceCapture ||
                onStopVoiceCapture ||
                onSimulateVoiceInput) && (
                <div className="debug-panel__actions">
                  {(onStartVoiceCapture || onStopVoiceCapture) && (
                    <button
                      type="button"
                      className={`debug-panel__btn${
                        isRecording
                          ? " debug-panel__btn--danger"
                          : " debug-panel__btn--primary"
                      }`}
                      style={VOICE_PTT_BTN_STYLE}
                      onPointerDown={handlePttPointerDown}
                      onPointerUp={handlePttPointerStop}
                      onPointerCancel={handlePttPointerStop}
                      onPointerLeave={handlePttPointerStop}
                      onBlur={handlePttPointerStop}
                      aria-pressed={isRecording}
                      title="按住录制 16kHz PCM 语音并实时发送，松开结束录音（触发 Barge-in 瞬时静音）"
                      data-testid="debug-ptt-btn"
                    >
                      {isRecording ? "🎙️ 录音中 (松开发送)" : "按住说话 (PTT)"}
                    </button>
                  )}

                  {onSimulateVoiceInput && (
                    <button
                      type="button"
                      className="debug-panel__btn debug-panel__btn--active"
                      onClick={onSimulateVoiceInput}
                      title="一键发送 320ms 合成 16kHz PCM 语音流，无需物理麦克风即可验证 P1 语音闭环"
                      data-testid="debug-simulate-voice-btn"
                    >
                      模拟语音输入
                    </button>
                  )}
                </div>
              )}

              {voiceError && (
                <div
                  role="status"
                  style={VOICE_ERROR_STYLE}
                  data-testid="debug-voice-error"
                >
                  {voiceError}
                </div>
              )}

              {extraVoiceControls}
            </section>
          )}

          {/* 5. Real-Time WebSocket Frame Log Viewer */}
          <section
            className="debug-panel__section"
            aria-label="WebSocket 实时报文日志"
          >
            <div className="debug-panel__log-controls">
              <button
                type="button"
                style={LOG_COLLAPSE_BTN_STYLE}
                onClick={() => setIsLogsExpanded((prev) => !prev)}
                aria-expanded={isLogsExpanded}
                data-testid="debug-log-collapse-btn"
              >
                <span>{isLogsExpanded ? "▾" : "▸"}</span>
                <span>
                  报文日志 ({filteredLogs.length}/{logs.length})
                </span>
              </button>

              <div style={HEADER_CONTROLS_STYLE}>
                {isLogsExpanded && (
                  <button
                    type="button"
                    className={`debug-panel__toggle${
                      !autoScrollActive ? " debug-panel__btn--warning" : ""
                    }`}
                    onClick={handleToggleAutoScroll}
                    title={
                      autoScrollActive
                        ? "当前自动滚动到最新报文，点击暂停"
                        : "自动滚动已暂停，点击恢复并跳到最新"
                    }
                    data-testid="debug-log-autoscroll-btn"
                  >
                    {autoScrollActive ? "自动滚动" : "已暂停"}
                  </button>
                )}
                <button
                  type="button"
                  className="debug-panel__toggle"
                  onClick={handleClearLogsClick}
                  data-testid="debug-log-clear-btn"
                >
                  Clear
                </button>
              </div>
            </div>

            {isLogsExpanded && (
              <>
                <div
                  style={FILTER_ROW_STYLE}
                  role="group"
                  aria-label="报文过滤器"
                >
                  {LOG_FILTERS.map((item) => {
                    const isActive = logFilter === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`debug-panel__btn${
                          isActive ? " debug-panel__btn--active" : ""
                        }`}
                        style={FILTER_PILL_STYLE}
                        onClick={() => setLogFilter(item.id)}
                        aria-pressed={isActive}
                        data-testid={`debug-log-filter-${item.id}`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>

                <div
                  ref={logListRef}
                  className="debug-panel__log-list"
                  onScroll={handleLogScroll}
                  data-testid="debug-log-list"
                >
                  {filteredLogs.length === 0 ? (
                    <div style={LOG_EMPTY_STYLE}>
                      暂无匹配的 WebSocket 报文
                    </div>
                  ) : (
                    filteredLogs.map((entry) => {
                      const isExpanded = expandedLogIds.has(entry.id);
                      const dirLabel = entry.direction === "out" ? "OUT" : "IN";
                      return (
                        <div key={entry.id}>
                          <div
                            role="button"
                            tabIndex={0}
                            className={`debug-panel__log-entry debug-panel__log-entry--${entry.direction}`}
                            style={LOG_ROW_INTERACTIVE_STYLE}
                            onClick={() => handleToggleLogExpand(entry.id)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter" || event.key === " ") {
                                event.preventDefault();
                                handleToggleLogExpand(entry.id);
                              }
                            }}
                            aria-expanded={isExpanded}
                            title="点击展开/收起完整 JSON 载荷"
                          >
                            <span className="debug-panel__log-dir">
                              {dirLabel}
                            </span>
                            <span className="debug-panel__log-time">
                              {formatLogTime(entry.timestamp)}
                            </span>
                            <span className="debug-panel__log-type">
                              {entry.type}
                            </span>
                            <span className="debug-panel__log-summary">
                              {entry.summary}
                            </span>
                          </div>

                          {isExpanded && (
                            <pre
                              style={LOG_PAYLOAD_PRE_STYLE}
                              onClick={(event) => event.stopPropagation()}
                            >
                              {formatExpandedPayload(entry)}
                            </pre>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </>
            )}
          </section>
        </div>
      )}
    </aside>
  );
}

export default DebugPanel;
