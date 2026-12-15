/**
 * Standalone Local Voice (Web Speech API STT + TTS)
 *
 * Enables push-to-talk speech recognition and spoken replies when the desktop
 * app is running in standalone / Direct AI mode without an external `pet-core`
 * WebSocket server. Degrades safely in non-supporting WebViews or Node tests.
 */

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

export class LocalSpeechSynthesizer {
  private speaking = false;

  public get isSupported(): boolean {
    return (
      typeof window !== "undefined" &&
      typeof window.speechSynthesis !== "undefined" &&
      typeof window.SpeechSynthesisUtterance !== "undefined"
    );
  }

  public get isSpeaking(): boolean {
    return this.speaking;
  }

  public speak(
    text: string,
    options?: {
      lang?: string;
      onStart?: () => void;
      onEnd?: () => void;
    },
  ): boolean {
    const trimmed = text.trim();
    if (!trimmed || !this.isSupported) {
      return false;
    }

    try {
      window.speechSynthesis.cancel();
      const utterance = new window.SpeechSynthesisUtterance(trimmed);
      utterance.lang = options?.lang ?? "zh-CN";
      utterance.rate = 1.05;
      utterance.pitch = 1.08;
      utterance.onstart = () => {
        this.speaking = true;
        options?.onStart?.();
      };
      utterance.onend = () => {
        this.speaking = false;
        options?.onEnd?.();
      };
      utterance.onerror = () => {
        this.speaking = false;
        options?.onEnd?.();
      };
      this.speaking = true;
      options?.onStart?.();
      window.speechSynthesis.speak(utterance);
      return true;
    } catch {
      this.speaking = false;
      options?.onEnd?.();
      return false;
    }
  }

  public stop(): void {
    if (!this.isSupported) {
      this.speaking = false;
      return;
    }
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
    this.speaking = false;
  }
}
