/**
 * Floating Quick Action Dock & Mini Chat Bar for Desktop Pet
 *
 * Keeps daily interactions (chat, voice/abort, DND, sleep/wake, settings)
 * one click away right beneath the pet without opening the full debug panel.
 * Appears smoothly on hover or while chatting/recording/streaming.
 */

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
} from "react";

export interface QuickActionDockProps {
  /** Whether the dock should be visually shown (e.g., hovered, chatting, streaming). */
  visible: boolean;
  /** Whether the inline single-line mini chat input is expanded. */
  isChatOpen: boolean;
  onToggleChat: () => void;
  onCloseChat: () => void;
  onSendText: (text: string) => void;
  /** Voice / barge-in controls. */
  isStreaming: boolean;
  isSpeaking: boolean;
  isRecording: boolean;
  onStartVoiceCapture: () => void;
  onStopVoiceCapture: () => void;
  onAbort: () => void;
  /** Daily state toggles (DND lives in the right-click menu to keep the dock minimal). */
  dndMode?: boolean;
  onToggleDnd?: () => void;
  isSleepy: boolean;
  onToggleSleep: () => void;
  /** Feed the pet a fish treat for a playful animation & reaction. */
  onFeedFish?: () => void;
  /** Open the full settings & debug panel. */
  onOpenPanel: () => void;
  /** Track dock hover so the dock stays visible while the cursor moves onto it. */
  onHoverChange?: (hovering: boolean) => void;
}

type DockIconName =
  | "chat"
  | "mic"
  | "stop"
  | "fish"
  | "sleep"
  | "wake"
  | "settings";

/**
 * Bespoke minimalist antique-gold line icons tailored to the NOVA Theater palette.
 * Keeps every dock control visually cohesive instead of mismatched OS color emojis.
 */
function DockIcon({ name }: { name: DockIconName }): ReactElement {
  switch (name) {
    case "chat":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M4.2 5.4C4.2 4.35 5.05 3.5 6.1 3.5H13.9C14.95 3.5 15.8 4.35 15.8 5.4V11.3C15.8 12.35 14.95 13.2 13.9 13.2H9.3L6.2 15.85V13.2H6.1C5.05 13.2 4.2 12.35 4.2 11.3V5.4Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="8.35" r="0.9" fill="currentColor" />
          <circle cx="12" cy="8.35" r="0.9" fill="currentColor" />
        </svg>
      );
    case "mic":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
        >
          <rect
            x="7.35"
            y="3.1"
            width="5.3"
            height="8.4"
            rx="2.65"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path
            d="M5.1 9.6C5.1 12.3 7.3 14.4 10 14.4C12.7 14.4 14.9 12.3 14.9 9.6"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M10 14.4V16.9M7.6 16.9H12.4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      );
    case "stop":
      return (
        <svg
          width="15"
          height="15"
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
        >
          <rect
            x="5.2"
            y="5.2"
            width="9.6"
            height="9.6"
            rx="2.2"
            fill="currentColor"
            fillOpacity="0.22"
            stroke="currentColor"
            strokeWidth="1.6"
          />
        </svg>
      );
    case "fish":
      return (
        <svg
          width="17"
          height="17"
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
        >
          <g transform="rotate(-14 10 10)">
            {/* Slender vintage dried-fish treat silhouette */}
            <path
              d="M2.6 10C4.8 6.8 8.3 6.2 11.7 7.6C13.1 8.2 14.1 9.0 14.7 10C14.1 11.0 13.1 11.8 11.7 12.4C8.3 13.8 4.8 13.2 2.6 10Z"
              fill="currentColor"
              fillOpacity="0.14"
              stroke="currentColor"
              strokeWidth="1.45"
              strokeLinejoin="round"
            />
            {/* Forked tail fin */}
            <path
              d="M14.5 10L17.6 7.3L16.8 10L17.6 12.7L14.5 10Z"
              fill="currentColor"
              fillOpacity="0.18"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinejoin="round"
            />
            {/* Delicate gill curve & dorsal accent */}
            <path
              d="M7.8 7.5C7.0 9.0 7.0 11.0 7.8 12.5"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
            <path
              d="M9.6 6.7L11.2 5.4"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeLinecap="round"
            />
            {/* Bright gold dot eye */}
            <circle cx="5.4" cy="9.45" r="0.95" fill="currentColor" />
          </g>
        </svg>
      );
    case "sleep":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M14.9 12.7A5.85 5.85 0 0 1 7.3 5.1A5.95 5.95 0 1 0 14.9 12.7Z"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path
            d="M14.5 4.2L15.05 5.55L16.4 6.1L15.05 6.65L14.5 8.0L13.95 6.65L12.6 6.1L13.95 5.55L14.5 4.2Z"
            fill="currentColor"
          />
        </svg>
      );
    case "wake":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
        >
          <circle
            cx="10"
            cy="10"
            r="3.2"
            fill="currentColor"
            fillOpacity="0.16"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path
            d="M10 3.3V4.9M10 15.1V16.7M3.3 10H4.9M15.1 10H16.7M5.25 5.25L6.4 6.4M13.6 13.6L14.75 14.75M14.75 5.25L13.6 6.4M6.4 13.6L5.25 14.75"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
          />
        </svg>
      );
    case "settings":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
        >
          <circle
            cx="10"
            cy="10"
            r="2.45"
            stroke="currentColor"
            strokeWidth="1.45"
          />
          <path
            d="M10 3.3L11.15 4.95L13.15 4.55L13.5 6.55L15.4 7.3L14.8 9.25L16.1 10.8L14.7 12.25L15.15 14.2L13.15 14.65L12.45 16.55L10.5 16.0L9.0 17.15L7.65 15.75L5.7 16.15L5.35 14.15L3.5 13.4L4.1 11.45L2.9 9.9L4.3 8.45L3.85 6.5L5.85 6.05L6.55 4.15L8.5 4.7L10 3.3Z"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}

export function QuickActionDock({
  visible,
  isChatOpen,
  onToggleChat,
  onCloseChat,
  onSendText,
  isStreaming,
  isSpeaking,
  isRecording,
  onStartVoiceCapture,
  onStopVoiceCapture,
  onAbort,
  isSleepy,
  onToggleSleep,
  onFeedFish,
  onOpenPanel,
  onHoverChange,
}: QuickActionDockProps): ReactElement {
  const [text, setText] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isChatOpen) {
      inputRef.current?.focus();
    }
  }, [isChatOpen]);

  const isBusy = isStreaming || isSpeaking;
  const isShown = visible || isChatOpen || isRecording || isBusy;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      return;
    }
    onSendText(trimmed);
    setText("");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCloseChat();
      return;
    }
    if (event.key === "Enter" && event.nativeEvent.isComposing) {
      event.preventDefault();
    }
  };

  const handlePttPointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) {
      return;
    }
    event.preventDefault();
    onStartVoiceCapture();
  };

  return (
    <div
      className={`quick-dock${isShown ? " is-visible" : ""}`}
      data-testid="quick-action-dock"
      onMouseEnter={() => onHoverChange?.(true)}
      onMouseLeave={() => onHoverChange?.(false)}
    >
      <div
        className="quick-dock__pill"
        role="toolbar"
        aria-label="快捷互动栏"
        data-pet-interactive={isShown ? "true" : "false"}
      >
        <button
          type="button"
          className={`quick-dock__btn${isChatOpen ? " is-active" : ""}`}
          onClick={onToggleChat}
          title="快捷对话"
          aria-label="快捷对话"
          aria-pressed={isChatOpen}
          data-testid="quick-chat-toggle"
        >
          <DockIcon name="chat" />
        </button>

        {isBusy ? (
          <button
            type="button"
            className="quick-dock__btn is-danger"
            onClick={onAbort}
            title="立即打断当前回复"
            aria-label="打断回复"
            data-testid="quick-abort-btn"
          >
            <DockIcon name="stop" />
          </button>
        ) : (
          <button
            type="button"
            className={`quick-dock__btn${isRecording ? " is-recording" : ""}`}
            onPointerDown={handlePttPointerDown}
            onPointerUp={onStopVoiceCapture}
            onPointerCancel={onStopVoiceCapture}
            onPointerLeave={() => {
              if (isRecording) {
                onStopVoiceCapture();
              }
            }}
            title="按住说话 (PTT)"
            aria-label="按住说话"
            aria-pressed={isRecording}
            data-testid="quick-ptt-btn"
          >
            <DockIcon name="mic" />
          </button>
        )}

        {onFeedFish && (
          <button
            type="button"
            className="quick-dock__btn"
            onClick={onFeedFish}
            title="投喂小鱼干"
            aria-label="投喂小鱼干"
            data-testid="quick-feed-btn"
          >
            <DockIcon name="fish" />
          </button>
        )}

        <button
          type="button"
          className={`quick-dock__btn${isSleepy ? " is-active" : ""}`}
          onClick={onToggleSleep}
          title={isSleepy ? "唤醒桌宠" : "小憩 · 免打扰"}
          aria-label={isSleepy ? "唤醒桌宠" : "小憩 · 免打扰"}
          aria-pressed={isSleepy}
          data-testid="quick-sleep-btn"
        >
          <DockIcon name={isSleepy ? "wake" : "sleep"} />
        </button>

        <button
          type="button"
          className="quick-dock__btn"
          onClick={onOpenPanel}
          title="设置与装扮"
          aria-label="设置与装扮"
          data-testid="quick-panel-btn"
        >
          <DockIcon name="settings" />
        </button>
      </div>

      {isChatOpen && (
        <form
          className="quick-chat-bar"
          onSubmit={handleSubmit}
          data-testid="quick-chat-bar"
          data-pet-interactive="true"
        >
          <input
            ref={inputRef}
            type="text"
            className="quick-chat-bar__input"
            placeholder="和猫咪聊点什么… (Enter 发送)"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            aria-label="快捷对话输入框"
            data-testid="quick-chat-input"
          />
          <button
            type="submit"
            className="quick-chat-bar__send"
            disabled={text.trim().length === 0}
            data-testid="quick-chat-send"
          >
            发送
          </button>
        </form>
      )}
    </div>
  );
}

export default QuickActionDock;
