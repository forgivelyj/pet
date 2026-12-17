/**
 * AI Desktop Pet — Streaming Incremental Speech Bubble
 *
 * Implements the floating dark-glass dialog bubble (architecture.md §2.2,
 * protocol.md §3.5, roadmap.md §2.3 Wave 2 `p0-pc-renderer`):
 * - Displays incremental `speech_text` streamed from `pet-core` without flicker.
 * - Renders animated thinking dots when `isThinking` is true or
 *   `emotion === "thinking"` with empty `text` (latency masking).
 * - Shows subtle `sourceLayer` (`L1` / `L2` / `system`) badge & `aborted` indicator.
 * - Auto-fades after idle timeout (paused while streaming, thinking, or hovered).
 * - Optional click-to-dismiss (preserving drag-to-select text copy) and hover
 *   callback for Tauri transparent window click-through coordination.
 * - Uses classes defined in `src/styles.css` without modifying `src/styles.css`.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from "react";
import type { Emotion, SourceLayer } from "../types/protocol";

export const DEFAULT_SPEECH_BUBBLE_FADE_MS = 6500;

export interface SpeechBubbleAction {
  id: string;
  label: string;
  primary?: boolean;
  onClick: () => void;
}

export interface SpeechBubbleProps {
  /** Incremental or completed speech text accumulated from `intent` frames. */
  text: string;
  /** Current pet emotion (renders thinking dots when `"thinking"` and `text` is empty). */
  emotion?: Emotion;
  /** Explicit thinking indicator override (renders thinking dots while `text` is empty). */
  isThinking?: boolean;
  /** True while an L2 turn is actively streaming deltas (pauses auto-fade). */
  isStreaming?: boolean;
  /** Kernel layer that originated the bubble content (`"L1" | "L2" | "system" | null`). */
  sourceLayer?: SourceLayer | null;
  /** True if the turn ended early due to barge-in / abort. */
  aborted?: boolean;
  /**
   * Optional monotonic key (e.g. turn_id or actionSeq) to re-show the bubble
   * when an identical phrase arrives again after auto-fade or manual dismiss.
   */
  messageKey?: string | number | null;
  /**
   * Milliseconds after streaming finishes before auto-fading out.
   * Defaults to 6500ms. Set `<= 0` or `Infinity` to disable auto-fade.
   */
  autoFadeMs?: number;
  /** Whether clicking the bubble dismisses it (defaults to true). */
  dismissOnClick?: boolean;
  /** Optional callback invoked when the user dismisses the bubble. */
  onDismiss?: () => void;
  /** Optional callback reporting hover state for click-through coordination. */
  onHoverChange?: (hovered: boolean) => void;
  /** Optional inline quick-confirm buttons (e.g. Yes/No DND prompt when docked at screen edge). */
  promptActions?: readonly SpeechBubbleAction[];
  /** Optional extra CSS class name. */
  className?: string;
}

const META_LEFT_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  minWidth: 0,
};

const ABORTED_BADGE_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  padding: "1px 6px",
  borderRadius: 999,
  background: "var(--pet-danger-soft)",
  color: "var(--pet-danger)",
  fontSize: 10,
  fontWeight: 600,
  lineHeight: 1.3,
};

const STATUS_HINT_STYLE: CSSProperties = {
  fontSize: 10,
  color: "var(--pet-text-muted)",
};

const DISMISS_BTN_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: 16,
  height: 16,
  padding: 0,
  border: "none",
  borderRadius: 999,
  background: "transparent",
  color: "var(--pet-text-dim)",
  fontFamily: "inherit",
  fontSize: 13,
  lineHeight: 1,
  cursor: "pointer",
  flexShrink: 0,
};

const STREAM_CARET_STYLE: CSSProperties = {
  display: "inline-block",
  marginLeft: 2,
  color: "var(--pet-accent)",
  fontSize: "0.9em",
  animation: "pet-pulse 1s ease-in-out infinite",
};

const THINKING_ROW_STYLE: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 8,
};

function hasActiveTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") {
    return false;
  }
  const selection = window.getSelection();
  return Boolean(selection && selection.toString().length > 0);
}

function stopMouseDownPropagation(event: ReactMouseEvent<HTMLElement>): void {
  event.stopPropagation();
}

export function SpeechBubble({
  text,
  emotion,
  isThinking = false,
  isStreaming = false,
  sourceLayer = null,
  aborted = false,
  messageKey,
  autoFadeMs = DEFAULT_SPEECH_BUBBLE_FADE_MS,
  dismissOnClick = true,
  onDismiss,
  onHoverChange,
  promptActions,
  className,
}: SpeechBubbleProps): ReactElement {
  const showThinking = (isThinking || emotion === "thinking") && text.length === 0;
  const hasContent = text.length > 0 || showThinking;
  const showAbortedIndicator =
    aborted && !isStreaming && !showThinking && sourceLayer !== "L1";

  const [isHovered, setIsHovered] = useState(false);
  const [isDismissed, setIsDismissed] = useState(false);
  const [isFadedOut, setIsFadedOut] = useState(false);

  const hoverNotifiedRef = useRef(false);

  const notifyHover = useCallback(
    (nextHovered: boolean) => {
      setIsHovered(nextHovered);
      if (hoverNotifiedRef.current !== nextHovered) {
        hoverNotifiedRef.current = nextHovered;
        onHoverChange?.(nextHovered);
      }
    },
    [onHoverChange],
  );

  // Re-show the bubble whenever new text, thinking state, streaming start, or messageKey arrives
  useEffect(() => {
    if (hasContent) {
      setIsDismissed(false);
      setIsFadedOut(false);
    }
  }, [text, showThinking, isStreaming, hasContent, messageKey]);

  const isVisible = hasContent && !isDismissed && !isFadedOut;

  // Release hover / click-through lock if the bubble becomes hidden while hovered
  useEffect(() => {
    if (!isVisible && hoverNotifiedRef.current) {
      notifyHover(false);
    }
  }, [isVisible, notifyHover]);

  // Ensure hover state resets cleanly on unmount
  useEffect(() => {
    return () => {
      if (hoverNotifiedRef.current) {
        hoverNotifiedRef.current = false;
        onHoverChange?.(false);
      }
    };
  }, [onHoverChange]);

  // Auto-fade idle timer (paused while streaming, thinking, or hovered)
  useEffect(() => {
    if (
      !isVisible ||
      isStreaming ||
      showThinking ||
      isHovered ||
      !Number.isFinite(autoFadeMs) ||
      autoFadeMs <= 0
    ) {
      return;
    }

    const timerId = window.setTimeout(() => {
      setIsFadedOut(true);
    }, autoFadeMs);

    return () => {
      window.clearTimeout(timerId);
    };
  }, [isVisible, isStreaming, showThinking, isHovered, autoFadeMs, text, aborted, messageKey]);

  const performDismiss = useCallback(() => {
    setIsDismissed(true);
    notifyHover(false);
    onDismiss?.();
  }, [notifyHover, onDismiss]);

  const handleBubbleClick = useCallback(() => {
    if (!isVisible || !dismissOnClick) {
      return;
    }
    // Preserve drag-to-select text copy without dismissing the bubble
    if (hasActiveTextSelection()) {
      return;
    }
    performDismiss();
  }, [dismissOnClick, isVisible, performDismiss]);

  const handleDismissButtonClick = useCallback(
    (event: ReactMouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      performDismiss();
    },
    [performDismiss],
  );

  const handleMouseEnter = useCallback(() => {
    if (isVisible) {
      notifyHover(true);
    }
  }, [isVisible, notifyHover]);

  const handleMouseLeave = useCallback(() => {
    notifyHover(false);
  }, [notifyHover]);

  const classes = [
    "speech-bubble",
    isVisible ? "speech-bubble--visible" : "speech-bubble--hidden",
    showThinking ? "speech-bubble--thinking" : "",
    sourceLayer === "L1"
      ? "speech-bubble--l1"
      : sourceLayer === "L2"
        ? "speech-bubble--l2"
        : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const canDismiss = dismissOnClick || onDismiss !== undefined;

  return (
    <div
      className={classes}
      style={
        isVisible && dismissOnClick ? { cursor: "pointer" } : undefined
      }
      role="status"
      aria-live="polite"
      aria-hidden={!isVisible}
      data-testid="speech-bubble"
      data-visible={isVisible ? "true" : "false"}
      data-pet-interactive={isVisible ? "true" : "false"}
      data-thinking={showThinking ? "true" : "false"}
      data-streaming={isStreaming ? "true" : "false"}
      data-source-layer={sourceLayer ?? ""}
      data-aborted={showAbortedIndicator ? "true" : "false"}
      title={isVisible && dismissOnClick ? "点击关闭气泡" : undefined}
      onMouseDown={stopMouseDownPropagation}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onClick={handleBubbleClick}
    >
      {(showAbortedIndicator ||
        showThinking ||
        isStreaming ||
        canDismiss) && (
        <div className="speech-bubble__meta">
          <span style={META_LEFT_STYLE}>
            {showThinking && (
              <span style={STATUS_HINT_STYLE}>思考中…</span>
            )}

            {!showThinking && isStreaming && (
              <span style={STATUS_HINT_STYLE}>回复中…</span>
            )}

            {showAbortedIndicator && (
              <span
                style={ABORTED_BADGE_STYLE}
                data-testid="speech-bubble-aborted"
              >
                已打断
              </span>
            )}
          </span>

          {canDismiss && isVisible && (
            <button
              type="button"
              style={DISMISS_BTN_STYLE}
              onClick={handleDismissButtonClick}
              aria-label="关闭气泡"
              title="关闭"
              data-testid="speech-bubble-dismiss"
            >
              ×
            </button>
          )}
        </div>
      )}

      {showThinking ? (
        <div style={THINKING_ROW_STYLE} data-testid="speech-bubble-thinking">
          <div className="speech-bubble__dots" aria-label="思考中">
            <span />
            <span />
            <span />
          </div>
        </div>
      ) : (
        <>
          <p className="speech-bubble__text" data-testid="speech-bubble-text">
            {text}
            {isStreaming && (
              <span aria-hidden="true" style={STREAM_CARET_STYLE}>
                ▍
              </span>
            )}
          </p>
          {promptActions && promptActions.length > 0 && isVisible && (
            <div
              className="speech-bubble__actions"
              data-testid="speech-bubble-actions"
              style={{
                display: "flex",
                justifyContent: "flex-end",
                gap: 6,
                marginTop: 7,
              }}
            >
              {promptActions.map((act) => (
                <button
                  key={act.id}
                  type="button"
                  data-testid={`speech-action-${act.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    act.onClick();
                  }}
                  style={{
                    padding: "3px 11px",
                    borderRadius: 999,
                    border: act.primary
                      ? "1px solid rgba(212, 175, 55, 0.75)"
                      : "1px solid rgba(212, 175, 55, 0.28)",
                    background: act.primary
                      ? "rgba(212, 175, 55, 0.22)"
                      : "rgba(14, 34, 26, 0.65)",
                    color: act.primary ? "#f3d580" : "#e2d9c8",
                    fontSize: 11.5,
                    fontWeight: act.primary ? 600 : 400,
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  {act.label}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default SpeechBubble;
