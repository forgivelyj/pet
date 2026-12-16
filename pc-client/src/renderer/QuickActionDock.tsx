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
  /** Daily state toggles. */
  dndMode: boolean;
  onToggleDnd: () => void;
  isSleepy: boolean;
  onToggleSleep: () => void;
  /** Feed the pet a fish treat for a playful animation & reaction. */
  onFeedFish?: () => void;
  /** Open the full settings & debug panel. */
  onOpenPanel: () => void;
  /** Track dock hover so the dock stays visible while the cursor moves onto it. */
  onHoverChange?: (hovering: boolean) => void;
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
  dndMode,
  onToggleDnd,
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
          💬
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
            ⏹️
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
            🎙️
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
            🐟
          </button>
        )}

        <button
          type="button"
          className={`quick-dock__btn${dndMode ? " is-warning" : ""}`}
          onClick={onToggleDnd}
          title={dndMode ? "关闭免打扰" : "开启免打扰"}
          aria-label={dndMode ? "关闭免打扰" : "开启免打扰"}
          aria-pressed={dndMode}
          data-testid="quick-dnd-btn"
        >
          🌙
        </button>

        <button
          type="button"
          className={`quick-dock__btn${isSleepy ? " is-active" : ""}`}
          onClick={onToggleSleep}
          title={isSleepy ? "唤醒桌宠" : "哄桌宠小憩"}
          aria-label={isSleepy ? "唤醒桌宠" : "哄桌宠小憩"}
          aria-pressed={isSleepy}
          data-testid="quick-sleep-btn"
        >
          {isSleepy ? "☀️" : "😴"}
        </button>

        <button
          type="button"
          className="quick-dock__btn"
          onClick={onOpenPanel}
          title="打开设置与调试面板"
          aria-label="设置与调试面板"
          data-testid="quick-panel-btn"
        >
          ⚙️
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
            placeholder="和桌宠聊点什么… (Enter 发送 / Esc 收起)"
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
