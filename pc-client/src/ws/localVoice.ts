/**
 * Standalone Local Voice (Web Speech API STT + Multi-Engine TTS)
 *
 * Supports:
 * 1. Free Microsoft Edge Neural TTS (via Rust Tauri command)
 * 2. Local OS Web Speech `speechSynthesis` with selectable system voices + rate/pitch/volume
 * 3. Custom OpenAI-compatible `/audio/speech` TTS endpoints (OpenAI, SiliconFlow, Fish Audio, CosyVoice, etc.)
 *
 * Degrades safely in non-supporting WebViews or Node/Vitest environments.
 */

import { tauriBridge, type TtsAudioPayload } from "../platform/tauriBridge";
import {
  DEFAULT_VOICE_SETTINGS,
  resolveVoiceSettings,
  type PetVoiceSettings,
} from "./localBrain";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike {
  error?: string;
  message?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

interface SpeechWindowGlobals {
  SpeechRecognition?: SpeechRecognitionCtor;
  webkitSpeechRecognition?: SpeechRecognitionCtor;
}

export interface LocalSttCallbacks {
  onStart?: () => void;
  onInterim?: (text: string) => void;
  onResult: (transcript: string) => void;
  onError?: (message: string) => void;
  onEnd?: () => void;
}

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") {
    return null;
  }
  const globals = window as unknown as SpeechWindowGlobals;
  return globals.SpeechRecognition ?? globals.webkitSpeechRecognition ?? null;
}

function formatSttError(code?: string): string {
  switch (code) {
    case "not-allowed":
    case "service-not-allowed":
      return "麦克风权限被拒绝，请在系统设置中允许访问麦克风";
    case "audio-capture":
      return "未检测到可用麦克风设备";
    case "no-speech":
      return "没有听到说话声音，请按住按钮再试一次";
    case "network":
      return "系统语音识别服务网络不可用（可改用文字或启动 pet-core）";
    case "aborted":
      return "";
    default:
      return code ? `本地语音识别失败 (${code})` : "本地语音识别失败";
  }
}

export class LocalSpeechRecognizer {
  private recognition: SpeechRecognitionLike | null = null;
  private active = false;
  private lastTranscript = "";
  private delivered = false;
  private callbacks: LocalSttCallbacks | null = null;

  public get isSupported(): boolean {
    return getSpeechRecognitionCtor() !== null;
  }

  public get isActive(): boolean {
    return this.active;
  }

  public start(callbacks: LocalSttCallbacks, lang = "zh-CN"): boolean {
    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) {
      callbacks.onError?.(
        "当前系统 WebView 暂不支持离线语音识别，请使用「模拟语音输入」、快捷文字对话或连接 pet-core",
      );
      return false;
    }

    this.abort();
    this.callbacks = callbacks;
    this.lastTranscript = "";
    this.delivered = false;

    const rec = new Ctor();
    rec.lang = lang;
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;

    rec.onstart = () => {
      this.active = true;
      callbacks.onStart?.();
    };

    rec.onresult = (event) => {
      let combined = "";
      let isFinal = false;
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const res = event.results[i];
        if (res && res.length > 0 && res[0]) {
          combined += res[0].transcript;
          if (res.isFinal) {
            isFinal = true;
          }
        }
      }
      const trimmed = combined.trim();
      if (trimmed.length > 0) {
        this.lastTranscript = trimmed;
        callbacks.onInterim?.(trimmed);
        if (isFinal && !this.delivered) {
          this.delivered = true;
          callbacks.onResult(trimmed);
        }
      }
    };

    rec.onerror = (event) => {
      const msg = formatSttError(event.error);
      if (msg) {
        callbacks.onError?.(msg);
      }
    };

    rec.onend = () => {
      const pending = this.lastTranscript.trim();
      const shouldDeliver = !this.delivered && pending.length > 0;
      const cb = this.callbacks;
      this.active = false;
      this.recognition = null;
      this.callbacks = null;
      if (shouldDeliver && cb) {
        this.delivered = true;
        cb.onResult(pending);
      }
      cb?.onEnd?.();
    };

    this.recognition = rec;
    try {
      rec.start();
      this.active = true;
      return true;
    } catch (err) {
      this.active = false;
      this.recognition = null;
      this.callbacks = null;
      const msg = err instanceof Error ? err.message : String(err);
      callbacks.onError?.(`启动本地语音识别失败：${msg}`);
      return false;
    }
  }

  public stop(): void {
    if (!this.recognition) {
      this.active = false;
      return;
    }
    try {
      this.recognition.stop();
    } catch {
      this.active = false;
      this.recognition = null;
    }
  }

  public abort(): void {
    if (!this.recognition) {
      this.active = false;
      return;
    }
    this.delivered = true;
    const rec = this.recognition;
    this.recognition = null;
    this.active = false;
    this.callbacks = null;
    try {
      rec.abort();
    } catch {
      // ignore
    }
  }
}

export interface EdgeVoiceOption {
  id: string;
  label: string;
  tag: string;
}

export const EDGE_NEURAL_VOICES: readonly EdgeVoiceOption[] = [
  { id: "zh-CN-XiaoyiNeural", label: "晓伊 · 软萌少女", tag: "推荐 · 桌宠绝配" },
  { id: "zh-CN-XiaoxiaoNeural", label: "晓晓 · 温柔活泼", tag: "自然亲切" },
  { id: "zh-CN-YunxiNeural", label: "云希 · 元气少年", tag: "清爽阳光" },
  { id: "zh-CN-YunjianNeural", label: "云健 · 沉稳磁性", tag: "低沉靠谱" },
  { id: "zh-CN-YunyangNeural", label: "云扬 · 清晰播音", tag: "新闻质感" },
  { id: "zh-CN-liaoning-XiaobeiNeural", label: "晓北 · 东北方言", tag: "搞笑猫咪" },
  { id: "zh-CN-shaanxi-XiaoniNeural", label: "晓妮 · 陕西风味", tag: "特色方言" },
  { id: "zh-TW-HsiaoChenNeural", label: "晓臻 · 温柔台湾腔", tag: "软糯治愈" },
];

export interface SystemVoiceOption {
  name: string;
  lang: string;
}

/** Lists available OS SpeechSynthesis voices with Chinese voices prioritized first. */
export function listSystemVoices(): SystemVoiceOption[] {
  if (
    typeof window === "undefined" ||
    typeof window.speechSynthesis === "undefined" ||
    typeof window.speechSynthesis.getVoices !== "function"
  ) {
    return [];
  }
  const voices = window.speechSynthesis.getVoices();
  return [...voices]
    .sort((a, b) => {
      const aZh = a.lang.toLowerCase().startsWith("zh") ? 0 : 1;
      const bZh = b.lang.toLowerCase().startsWith("zh") ? 0 : 1;
      if (aZh !== bZh) {
        return aZh - bZh;
      }
      return a.name.localeCompare(b.name);
    })
    .map((v) => ({ name: v.name, lang: v.lang }));
}

/**
 * Strips Unicode emojis, pictographs, variation selectors, ZWJ sequences,
 * decorative symbols (♥ ✦ ♪ ★ etc.), and markdown markers so TTS never reads
 * "fish", "heart", or "sparkles" out loud.
 */
export function sanitizeTextForSpeech(input: string): string {
  return input
    // Strip all Unicode emojis, pictographs, presentation symbols, flags, ZWJ, and keycap sequences
    .replace(
      /[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Regional_Indicator}\u200D\uFE0E\uFE0F\u20E3]/gu,
      "",
    )
    // Strip Unicode Misc Symbols, Dingbats, Arrows/Geometric pictographs & decorative pet-bubble symbols
    .replace(
      /[\u2300-\u23FF\u2600-\u27BF\u2B00-\u2BFF\u{1F000}-\u{1FAFF}♥♡❤❥✦✧★☆♪♫♬☀☁☂☃❄✿❀❁🐾🔔🐟ฅω▽≧≦･◡ﾉ°]+/gu,
      "",
    )
    // Strip markdown formatting noise
    .replace(/[*_`#>]+/g, "")
    // Collapse repeated spaces/newlines cleanly
    .replace(/\s+/g, " ")
    .trim();
}

/** Extracts the voice persona token from an Edge short name (e.g. `zh-CN-XiaoyiNeural` -> `xiaoyi`). */
function extractEdgeVoiceKeyword(edgeVoiceId: string): string | null {
  const parts = edgeVoiceId.trim().split("-");
  const last = parts[parts.length - 1];
  if (!last) {
    return null;
  }
  const cleaned = last.replace(/Neural$/i, "").toLowerCase();
  return cleaned.length >= 3 ? cleaned : null;
}

function base64ToAudioBlobUrl(payload: TtsAudioPayload): string {
  const binary = window.atob(payload.audio_base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: payload.mime_type || "audio/mpeg" });
  return URL.createObjectURL(blob);
}

export class LocalSpeechSynthesizer {
  private speaking = false;
  private settings: PetVoiceSettings = { ...DEFAULT_VOICE_SETTINGS };
  private fallbackLlm: { baseUrl: string; apiKey: string } = {
    baseUrl: "https://api.openai.com/v1",
    apiKey: "",
  };
  private currentAudio: HTMLAudioElement | null = null;
  private currentObjectUrl: string | null = null;
  private playSeq = 0;

  public get isSupported(): boolean {
    return (
      typeof window !== "undefined" &&
      (tauriBridge.isTauriRuntime() ||
        (typeof window.speechSynthesis !== "undefined" &&
          typeof window.SpeechSynthesisUtterance !== "undefined"))
    );
  }

  public get isSpeaking(): boolean {
    return this.speaking;
  }

  public updateSettings(
    voice?: Partial<PetVoiceSettings> | null,
    fallbackLlm?: { baseUrl: string; apiKey: string },
  ): void {
    this.settings = resolveVoiceSettings(voice);
    if (fallbackLlm) {
      this.fallbackLlm = fallbackLlm;
    }
  }

  private cleanupAudio(): void {
    if (this.currentAudio) {
      try {
        this.currentAudio.pause();
        this.currentAudio.src = "";
      } catch {
        // ignore
      }
      this.currentAudio = null;
    }
    if (this.currentObjectUrl) {
      try {
        URL.revokeObjectURL(this.currentObjectUrl);
      } catch {
        // ignore
      }
      this.currentObjectUrl = null;
    }
  }

  private playAudioPayload(
    payload: TtsAudioPayload,
    seq: number,
    volume: number,
    options?: {
      onStart?: () => void;
      onEnd?: () => void;
      onError?: (err: string) => void;
    },
  ): void {
    if (seq !== this.playSeq) {
      return;
    }
    try {
      this.cleanupAudio();
      const url = base64ToAudioBlobUrl(payload);
      this.currentObjectUrl = url;
      const audio = new Audio(url);
      audio.volume = Math.max(0, Math.min(1, volume));
      this.currentAudio = audio;

      audio.onended = () => {
        if (seq === this.playSeq) {
          this.speaking = false;
          this.cleanupAudio();
          options?.onEnd?.();
        }
      };
      audio.onerror = () => {
        if (seq === this.playSeq) {
          this.speaking = false;
          this.cleanupAudio();
          options?.onError?.("音频解码播放失败");
          options?.onEnd?.();
        }
      };

      this.speaking = true;
      options?.onStart?.();
      void audio.play().catch((err) => {
        if (seq === this.playSeq) {
          this.speaking = false;
          this.cleanupAudio();
          const msg = err instanceof Error ? err.message : String(err);
          options?.onError?.(`播放失败: ${msg}`);
          options?.onEnd?.();
        }
      });
    } catch (err) {
      this.speaking = false;
      this.cleanupAudio();
      const msg = err instanceof Error ? err.message : String(err);
      options?.onError?.(msg);
      options?.onEnd?.();
    }
  }

  private speakViaSystem(
    text: string,
    seq: number,
    voiceCfg: PetVoiceSettings,
    options?: {
      lang?: string;
      preferredKeyword?: string | null;
      onStart?: () => void;
      onEnd?: () => void;
      onInfo?: (info: string) => void;
    },
  ): boolean {
    if (
      typeof window === "undefined" ||
      typeof window.speechSynthesis === "undefined" ||
      typeof window.SpeechSynthesisUtterance === "undefined"
    ) {
      if (seq === this.playSeq) {
        this.speaking = false;
        options?.onEnd?.();
      }
      return false;
    }

    try {
      window.speechSynthesis.cancel();
      const utterance = new window.SpeechSynthesisUtterance(text);
      utterance.lang = options?.lang ?? "zh-CN";
      utterance.rate = voiceCfg.rate;
      utterance.pitch = voiceCfg.pitch;
      utterance.volume = voiceCfg.volume;

      const voices = window.speechSynthesis.getVoices();
      let matched: SpeechSynthesisVoice | undefined;
      if (voices.length > 0) {
        if (options?.preferredKeyword) {
          const kw = options.preferredKeyword.toLowerCase();
          matched = voices.find((v) => v.name.toLowerCase().includes(kw));
        }
        if (!matched && voiceCfg.systemVoiceName) {
          matched = voices.find((v) => v.name === voiceCfg.systemVoiceName);
        }
        if (!matched) {
          // Prefer natural/online Chinese voices in Windows WebView2 (Edge) when available
          matched =
            voices.find(
              (v) =>
                v.lang.toLowerCase().startsWith("zh") &&
                /natural|online|xiaoyi|xiaoxiao/i.test(v.name),
            ) ?? voices.find((v) => v.lang.toLowerCase().startsWith("zh"));
        }
        if (matched) {
          utterance.voice = matched;
          utterance.lang = matched.lang || utterance.lang;
        }
      }

      options?.onInfo?.(
        matched
          ? `正在使用系统音色：${matched.name}（语速 ${voiceCfg.rate.toFixed(2)}x，音调 ${voiceCfg.pitch.toFixed(2)}x）`
          : `正在使用默认系统音色（语速 ${voiceCfg.rate.toFixed(2)}x，音调 ${voiceCfg.pitch.toFixed(2)}x）`,
      );

      utterance.onstart = () => {
        if (seq === this.playSeq) {
          this.speaking = true;
          options?.onStart?.();
        }
      };
      utterance.onend = () => {
        if (seq === this.playSeq) {
          this.speaking = false;
          options?.onEnd?.();
        }
      };
      utterance.onerror = () => {
        if (seq === this.playSeq) {
          this.speaking = false;
          options?.onEnd?.();
        }
      };
      this.speaking = true;
      options?.onStart?.();
      window.speechSynthesis.speak(utterance);
      return true;
    } catch {
      if (seq === this.playSeq) {
        this.speaking = false;
        options?.onEnd?.();
      }
      return false;
    }
  }

  public speak(
    text: string,
    options?: {
      lang?: string;
      voiceOverride?: PetVoiceSettings;
      fallbackLlmOverride?: { baseUrl: string; apiKey: string };
      onStart?: () => void;
      onEnd?: () => void;
      onInfo?: (info: string) => void;
      onError?: (message: string) => void;
    },
  ): boolean {
    const cleanText = sanitizeTextForSpeech(text);
    const voiceCfg = options?.voiceOverride ?? this.settings;
    if (!cleanText || !voiceCfg.enabled || !this.isSupported) {
      return false;
    }

    this.stop();
    const seq = ++this.playSeq;

    // 1. Free Microsoft Edge Neural TTS (via native Rust WebSocket)
    if (voiceCfg.provider === "edge" && tauriBridge.isTauriRuntime()) {
      this.speaking = true;
      options?.onStart?.();
      void tauriBridge
        .ttsEdgeSynthesize({
          text: cleanText,
          voice: voiceCfg.edgeVoice,
          rate: voiceCfg.rate,
          pitch: voiceCfg.pitch,
        })
        .then((payload) => {
          if (seq !== this.playSeq) {
            return;
          }
          if (payload) {
            options?.onInfo?.(
              `正在使用 Edge 神经音色：${voiceCfg.edgeVoice}（语速 ${voiceCfg.rate.toFixed(2)}x，音调 ${voiceCfg.pitch.toFixed(2)}x）`,
            );
            this.playAudioPayload(payload, seq, voiceCfg.volume, options);
          } else {
            this.speakViaSystem(cleanText, seq, voiceCfg, {
              ...options,
              preferredKeyword: extractEdgeVoiceKeyword(voiceCfg.edgeVoice),
            });
          }
        })
        .catch((err) => {
          if (seq !== this.playSeq) {
            return;
          }
          const msg = typeof err === "string" ? err : err instanceof Error ? err.message : String(err);
          options?.onError?.(`Edge 神经语音暂不可用，已自动切换本地音色 (${msg})`);
          this.speakViaSystem(cleanText, seq, voiceCfg, {
            ...options,
            preferredKeyword: extractEdgeVoiceKeyword(voiceCfg.edgeVoice),
          });
        });
      return true;
    }

    // 2. Custom OpenAI-compatible `/audio/speech` TTS (via native Rust HTTP)
    if (voiceCfg.provider === "openai" && tauriBridge.isTauriRuntime()) {
      const llmFallback = options?.fallbackLlmOverride ?? this.fallbackLlm;
      const baseUrl = voiceCfg.openaiBaseUrl || llmFallback.baseUrl;
      const apiKey = voiceCfg.openaiApiKey || llmFallback.apiKey;
      this.speaking = true;
      options?.onStart?.();
      void tauriBridge
        .ttsOpenAiSynthesize({
          baseUrl,
          apiKey,
          model: voiceCfg.openaiModel,
          voice: voiceCfg.openaiVoice,
          text: cleanText,
          speed: voiceCfg.rate,
        })
        .then((payload) => {
          if (seq !== this.playSeq) {
            return;
          }
          if (payload) {
            options?.onInfo?.(
              `正在使用自定义 TTS：${voiceCfg.openaiVoice} (${voiceCfg.openaiModel})`,
            );
            this.playAudioPayload(payload, seq, voiceCfg.volume, options);
          } else {
            this.speakViaSystem(cleanText, seq, voiceCfg, options);
          }
        })
        .catch((err) => {
          if (seq !== this.playSeq) {
            return;
          }
          const msg = typeof err === "string" ? err : err instanceof Error ? err.message : String(err);
          options?.onError?.(`自定义 TTS 调用失败: ${msg}`);
          this.speaking = false;
          options?.onEnd?.();
        });
      return true;
    }

    // 3. Local OS Web Speech `speechSynthesis` (always works offline / in browser)
    return this.speakViaSystem(cleanText, seq, voiceCfg, {
      ...options,
      preferredKeyword:
        voiceCfg.provider === "edge"
          ? extractEdgeVoiceKeyword(voiceCfg.edgeVoice)
          : null,
    });
  }

  public stop(): void {
    this.playSeq += 1;
    this.cleanupAudio();
    if (
      typeof window !== "undefined" &&
      typeof window.speechSynthesis !== "undefined"
    ) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
    this.speaking = false;
  }
}
