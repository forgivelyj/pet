/**
 * Floating Quick Action Dock & Mini Chat/Voice Bar for Desktop Pet
 *
 * Minimalist 5-icon antique-gold NOVA Theater dock:
 * 1. Chat & Voice (merged: opens inline text + push-to-talk mic bar; turns into abort while busy)
 * 2. Fish Treat (bespoke tilted dried-fish SVG)
 * 3. Costume Wardrobe (bespoke garment SVG opening compact 3-outfit switcher: 原版 / 绅士 / 淑女)
 * 4. Sleep & Quiet DND (crescent + star / antique sun)
 * 5. Settings (gear)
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
import type { PetCostumePreset } from "../ws/localBrain";

export interface QuickActionDockProps {
  /** Whether the dock should be visually shown (e.g., hovered, chatting, streaming). */
  visible: boolean;
  /** Whether the inline single-line mini chat + voice bar is expanded. */
  isChatOpen: boolean;
  onToggleChat: () => void;
  onCloseChat: () => void;
  onSendText: (text: string) => void;
  /** Voice / barge-in controls (integrated inside the unified chat/voice bar). */
  isStreaming: boolean;
  isSpeaking: boolean;
  isRecording: boolean;
  onStartVoiceCapture: () => void;
  onStopVoiceCapture: () => void;
  onAbort: () => void;
  /** Daily state toggles. */
  dndMode?: boolean;
  onToggleDnd?: () => void;
  isSleepy: boolean;
  onToggleSleep: () => void;
  /** Focus Study DND mode: cat wears glasses with an open book and quietly studies alongside the user. */
  isFocusStudy?: boolean;
  onToggleFocusStudy?: () => void;
  /** Feed the pet a fish treat for a playful animation & reaction. */
  onFeedFish?: () => void;
  /** Fish Tease Mode: cat chases the user's cursor like a dangling dried fish. */
  isFishTeaseMode?: boolean;
  onToggleFishTease?: () => void;
  /** Active NOVA costume preset & direct selector for the dock wardrobe icon. */
  activeCostumePreset?: PetCostumePreset;
  onSelectCostumePreset?: (preset: Exclude<PetCostumePreset, "custom">) => void;
  /** Open the settings window. */
  onOpenPanel: () => void;
  /** Track dock hover so the dock stays visible while the cursor moves onto it. */
  onHoverChange?: (hovering: boolean) => void;
}

type DockIconName =
  | "chat"
  | "mic"
  | "stop"
  | "fish"
  | "costume"
  | "sleep"
  | "wake"
  | "settings";

/**
 * Bespoke minimalist antique-gold line icons tailored to the NOVA Theater palette.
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
          width="15"
          height="15"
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
            <path
              d="M2.6 10C4.8 6.8 8.3 6.2 11.7 7.6C13.1 8.2 14.1 9.0 14.7 10C14.1 11.0 13.1 11.8 11.7 12.4C8.3 13.8 4.8 13.2 2.6 10Z"
              fill="currentColor"
              fillOpacity="0.14"
              stroke="currentColor"
              strokeWidth="1.45"
              strokeLinejoin="round"
            />
            <path
              d="M14.5 10L17.6 7.3L16.8 10L17.6 12.7L14.5 10Z"
              fill="currentColor"
              fillOpacity="0.18"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinejoin="round"
            />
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
            <circle cx="5.4" cy="9.45" r="0.95" fill="currentColor" />
          </g>
        </svg>
      );
    case "costume":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
        >
          {/* Tailored vintage theater waistcoat / garment silhouette */}
          <path
            d="M7.1 4.2L4.1 5.6L2.8 8.8L5.3 9.7L5.8 8.2V15.9C5.8 16.35 6.15 16.7 6.6 16.7H13.4C13.85 16.7 14.2 16.35 14.2 15.9V8.2L14.7 9.7L17.2 8.8L15.9 5.6L12.9 4.2"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {/* V-neck lapel & tiny collar gem */}
          <path
            d="M7.1 4.2L10 8.1L12.9 4.2"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle cx="10" cy="11.2" r="0.85" fill="currentColor" />
          <circle cx="10" cy="13.8" r="0.85" fill="currentColor" />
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
            d="M6.4 8.2C6.4 6.1 8 4.4 10 4.4C12 4.4 13.6 6.1 13.6 8.2V11.1L14.9 12.8C15.1 13.1 14.9 13.5 14.5 13.5H5.5C5.1 13.5 4.9 13.1 5.1 12.8L6.4 11.1V8.2Z"
            fill="currentColor"
            fillOpacity="0.14"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinejoin="round"
          />
          <path
            d="M8.5 15.1C8.8 15.8 9.35 16.2 10 16.2C10.65 16.2 11.2 15.8 11.5 15.1"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
          />
          <path
            d="M4.2 4.2L15.8 15.8"
            stroke="currentColor"
            strokeWidth="1.55"
            strokeLinecap="round"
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
  isFocusStudy = false,
  onToggleFocusStudy,
  onFeedFish,
  isFishTeaseMode = false,
  onToggleFishTease,
  activeCostumePreset = "classic",
  onSelectCostumePreset,
  onOpenPanel,
  onHoverChange,
}: QuickActionDockProps): ReactElement {
  const [text, setText] = useState("");
  const [isWardrobeOpen, setIsWardrobeOpen] = useState(false);
  const [isFishMenuOpen, setIsFishMenuOpen] = useState(false);
  const [isQuietMenuOpen, setIsQuietMenuOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isChatOpen) {
      setIsWardrobeOpen(false);
      setIsFishMenuOpen(false);
      setIsQuietMenuOpen(false);
      inputRef.current?.focus();
    }
  }, [isChatOpen]);

  const isBusy = isStreaming || isSpeaking;
  const isQuietActive = isSleepy || isFocusStudy;
  const isShown =
    visible ||
    isChatOpen ||
    isWardrobeOpen ||
    isFishMenuOpen ||
    isQuietMenuOpen ||
    isFishTeaseMode ||
    isRecording ||
    isBusy;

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
            className={`quick-dock__btn${isChatOpen || isRecording ? " is-active" : ""}`}
            onClick={onToggleChat}
            title="文字与语音对话"
            aria-label="文字与语音对话"
            aria-pressed={isChatOpen}
            data-testid="quick-chat-toggle"
          >
            <DockIcon name="chat" />
          </button>
        )}

        {(onFeedFish || onToggleFishTease) && (
          <button
            type="button"
            className={`quick-dock__btn${isFishTeaseMode || isFishMenuOpen ? " is-active" : ""}`}
            onClick={() => {
              if (isChatOpen) {
                onCloseChat();
              }
              setIsWardrobeOpen(false);
              if (isFishTeaseMode && onToggleFishTease) {
                setIsFishMenuOpen(false);
                onToggleFishTease();
              } else if (onToggleFishTease && onFeedFish) {
                setIsFishMenuOpen((prev) => !prev);
              } else {
                onFeedFish?.();
              }
            }}
            title={isFishTeaseMode ? "结束逗猫追跑" : "小鱼干（投喂 / 逗猫）"}
            aria-label={isFishTeaseMode ? "结束逗猫追跑" : "小鱼干"}
            aria-pressed={isFishTeaseMode || isFishMenuOpen}
            data-testid="quick-feed-btn"
          >
            <DockIcon name="fish" />
          </button>
        )}

        {onSelectCostumePreset && (
          <button
            type="button"
            className={`quick-dock__btn${isWardrobeOpen ? " is-active" : ""}`}
            onClick={() => {
              if (isChatOpen) {
                onCloseChat();
              }
              setIsFishMenuOpen(false);
              setIsWardrobeOpen((prev) => !prev);
            }}
            title="切换装扮"
            aria-label="切换装扮"
            aria-pressed={isWardrobeOpen}
            data-testid="quick-costume-btn"
          >
            <DockIcon name="costume" />
          </button>
        )}

        <button
          type="button"
          className={`quick-dock__btn${isQuietActive || isQuietMenuOpen ? " is-active" : ""}`}
          onClick={() => {
            if (isChatOpen) {
              onCloseChat();
            }
            setIsWardrobeOpen(false);
            setIsFishMenuOpen(false);
            if (isFocusStudy && onToggleFocusStudy) {
              setIsQuietMenuOpen(false);
              onToggleFocusStudy();
            } else if (isSleepy) {
              setIsQuietMenuOpen(false);
              onToggleSleep();
            } else if (onToggleFocusStudy) {
              setIsQuietMenuOpen((prev) => !prev);
            } else {
              onToggleSleep();
            }
          }}
          title={
            isFocusStudy
              ? "结束工作/学习勿扰"
              : isSleepy
                ? "唤醒猫咪"
                : "免打扰（睡觉 / 工作学习）"
          }
          aria-label={
            isFocusStudy
              ? "结束工作/学习勿扰"
              : isSleepy
                ? "唤醒猫咪"
                : "免打扰（睡觉 / 工作学习）"
          }
          aria-pressed={isQuietActive || isQuietMenuOpen}
          data-testid="quick-sleep-btn"
        >
          <DockIcon name={isQuietActive ? "wake" : "sleep"} />
        </button>

        <button
          type="button"
          className="quick-dock__btn"
          onClick={() => {
            setIsWardrobeOpen(false);
            setIsFishMenuOpen(false);
            setIsQuietMenuOpen(false);
            onOpenPanel();
          }}
          title="设置"
          aria-label="设置"
          data-testid="quick-panel-btn"
        >
          <DockIcon name="settings" />
        </button>
      </div>

      {isQuietMenuOpen && onToggleFocusStudy && (
        <div
          className="quick-costume-bar"
          role="group"
          aria-label="免打扰模式选择"
          data-testid="quick-quiet-bar"
          data-pet-interactive="true"
        >
          <button
            type="button"
            className="quick-costume-bar__pill"
            data-testid="dock-quiet-sleep"
            onClick={() => {
              setIsQuietMenuOpen(false);
              onToggleSleep();
            }}
          >
            去睡觉
          </button>
          <button
            type="button"
            className="quick-costume-bar__pill"
            data-testid="dock-quiet-study"
            onClick={() => {
              setIsQuietMenuOpen(false);
              onToggleFocusStudy();
            }}
          >
            工作/学习
          </button>
        </div>
      )}

      {isFishMenuOpen && onFeedFish && onToggleFishTease && (
        <div
          className="quick-costume-bar"
          role="group"
          aria-label="小鱼干互动"
          data-testid="quick-fish-bar"
          data-pet-interactive="true"
        >
          <button
            type="button"
            className="quick-costume-bar__pill"
            data-testid="dock-fish-feed"
            onClick={() => {
              setIsFishMenuOpen(false);
              onFeedFish();
            }}
          >
            喂小鱼干
          </button>
          <button
            type="button"
            className={`quick-costume-bar__pill${isFishTeaseMode ? " is-active" : ""}`}
            data-testid="dock-fish-tease"
            onClick={() => {
              setIsFishMenuOpen(false);
              onToggleFishTease();
            }}
          >
            逗猫棒
          </button>
        </div>
      )}

      {isWardrobeOpen && onSelectCostumePreset && (
        <div
          className="quick-costume-bar"
          role="group"
          aria-label="选择猫咪装扮"
          data-testid="quick-costume-bar"
          data-pet-interactive="true"
        >
          {(
            [
              { id: "classic", label: "原版" },
              { id: "nova_gentleman", label: "绅士" },
              { id: "nova_lady", label: "淑女" },
              { id: "christmas_gala", label: "圣诞" },
            ] as const
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              className={`quick-costume-bar__pill${
                activeCostumePreset === item.id ? " is-active" : ""
              }`}
              data-testid={`dock-costume-${item.id}`}
              onClick={() => {
                onSelectCostumePreset(item.id);
                setIsWardrobeOpen(false);
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}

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
            placeholder="和猫咪聊点什么…"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={handleKeyDown}
            aria-label="快捷对话输入框"
            data-testid="quick-chat-input"
          />
          <button
            type="button"
            className={`quick-chat-bar__mic${isRecording ? " is-recording" : ""}`}
            onPointerDown={handlePttPointerDown}
            onPointerUp={onStopVoiceCapture}
            onPointerCancel={onStopVoiceCapture}
            onPointerLeave={() => {
              if (isRecording) {
                onStopVoiceCapture();
              }
            }}
            title="按住说话"
            aria-label="按住说话"
            aria-pressed={isRecording}
            data-testid="quick-ptt-btn"
          >
            <DockIcon name="mic" />
          </button>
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
