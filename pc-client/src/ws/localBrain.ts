/**
 * Standalone Local Pet Brain for Desktop Edition
 *
 * Allows the packaged Tauri desktop app to work immediately out of the box
 * even when no external `pet-core` server is running:
 * - Instant L1 reflexes (pet_head, shake, dnd_changed, system_idle, vehicle_ignition_off)
 * - L2 streaming chat:
 *   - Uses direct OpenAI-compatible SSE streaming when the user enters an API key in settings
 *   - Falls back to rich built-in local companion replies when offline / no key is set
 * - Persists connection & model settings in localStorage safely
 */

import { tauriBridge } from "../platform/tauriBridge";
import {
  ACTIONS,
  EMOTIONS,
  type Action,
  type Emotion,
  type EventName,
  type EventPayload,
  type IntentFrame,
  type PetStateSnapshot,
  type WsLogEntry,
} from "../types/protocol";

export function normalizeChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) {
    return trimmed;
  }
  return `${trimmed}/chat/completions`;
}

export async function requestOpenAICompatible(
  settings: PetAppSettings,
  userText: string,
  signal?: AbortSignal,
): Promise<string> {
  const baseUrl = settings.llmBaseUrl.trim();
  const apiKey = settings.llmApiKey.trim();
  const model = settings.llmModel.trim() || "gpt-4o-mini";

  if (!apiKey) {
    throw new Error("请先填写 API Key");
  }

  // 1. Inside Tauri desktop app, call native Rust HTTP to bypass WebView CORS restrictions.
  const nativeReply = await tauriBridge.llmChatCompletion({
    baseUrl,
    apiKey,
    model,
    systemPrompt: LOCAL_SYSTEM_PROMPT,
    userText,
  });
  if (nativeReply !== null) {
    return nativeReply;
  }

  // 2. Fallback to browser fetch() when running in pure Vite/Web preview.
  const endpoint = normalizeChatCompletionsUrl(baseUrl);
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: LOCAL_SYSTEM_PROMPT },
        { role: "user", content: userText },
      ],
      stream: false,
    }),
    signal,
  });
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.text()).slice(0, 160);
    } catch {
      // ignore
    }
    throw new Error(detail ? `HTTP ${res.status} - ${detail}` : `HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content?.trim() ?? "";
}

export async function testLlmConnection(
  settings: PetAppSettings,
): Promise<{ ok: boolean; message: string }> {
  const started = Date.now();
  try {
    const raw = await requestOpenAICompatible(
      settings,
      "你好，请用一句话简短打个招呼。",
    );
    const ms = Date.now() - started;
    const parsed = parseEmotionActionPrefix(raw);
    const preview = (parsed.body || raw).slice(0, 28);
    return { ok: true, message: `✅ 连接成功 (${ms}ms): ${preview}` };
  } catch (err) {
    const msg =
      typeof err === "string"
        ? err
        : err instanceof Error
          ? err.message
          : String(err);
    return { ok: false, message: `❌ ${msg}` };
  }
}

export type TtsProvider = "edge" | "system" | "openai";

export interface PetVoiceSettings {
  /** Master switch to enable or mute spoken TTS replies. */
  enabled: boolean;
  /** Active TTS engine: free Microsoft Edge Neural, local OS speechSynthesis, or custom OpenAI-compatible API. */
  provider: TtsProvider;
  /** Selected OS SpeechSynthesisVoice name (empty = auto best zh-CN). */
  systemVoiceName: string;
  /** Selected Edge Neural voice short name (e.g. zh-CN-XiaoyiNeural). */
  edgeVoice: string;
  /** Optional custom OpenAI-compatible TTS Base URL (empty = inherit llmBaseUrl). */
  openaiBaseUrl: string;
  /** Optional custom OpenAI-compatible TTS API Key (empty = inherit llmApiKey). */
  openaiApiKey: string;
  /** OpenAI-compatible TTS model (e.g. tts-1, FunAudioLLM/CosyVoice2-0.5B). */
  openaiModel: string;
  /** OpenAI-compatible TTS voice name / ID (e.g. nova, alloy, custom clone ID). */
  openaiVoice: string;
  /** Speech speed multiplier (0.6 ~ 1.6). */
  rate: number;
  /** Speech pitch multiplier (0.6 ~ 1.6). */
  pitch: number;
  /** Playback volume (0.0 ~ 1.0). */
  volume: number;
}

export const DEFAULT_VOICE_SETTINGS: PetVoiceSettings = {
  enabled: true,
  provider: "edge",
  systemVoiceName: "",
  edgeVoice: "zh-CN-XiaoyiNeural",
  openaiBaseUrl: "",
  openaiApiKey: "",
  openaiModel: "tts-1",
  openaiVoice: "nova",
  rate: 1.05,
  pitch: 1.06,
  volume: 0.95,
};

export type PetCostumeHat = "none" | "gentleman_red" | "lady_rose";
export type PetCostumeEyewear = "none" | "monocle";
export type PetCostumeNeckwear = "none" | "gentleman_coat" | "lady_capelet";
export type PetCostumeTailwear = "none" | "lady_star_lace";
export type PetCostumePawwear = "none" | "lady_cuffs";
export const ENABLE_WARDROBE_OUTFITS: boolean =
  (import.meta as { env?: Record<string, unknown> }).env?.VITE_ENABLE_OUTFITS ===
  "true";

export type PetCostumePreset =
  | "classic"
  | "nova_gentleman"
  | "nova_lady"
  | "christmas_gala"
  | "custom";

export interface PetCostumeSettings {
  hat: PetCostumeHat;
  eyewear: PetCostumeEyewear;
  neckwear: PetCostumeNeckwear;
  tailwear?: PetCostumeTailwear;
  pawwear?: PetCostumePawwear;
}

export const DEFAULT_COSTUME_SETTINGS: Required<PetCostumeSettings> = {
  hat: "none",
  eyewear: "none",
  neckwear: "none",
  tailwear: "none",
  pawwear: "none",
};

export const COSTUME_PRESETS: Record<
  Exclude<PetCostumePreset, "custom">,
  Required<PetCostumeSettings>
> = {
  classic: {
    hat: "none",
    eyewear: "none",
    neckwear: "none",
    tailwear: "none",
    pawwear: "none",
  },
  nova_gentleman: {
    hat: "gentleman_red",
    eyewear: "monocle",
    neckwear: "gentleman_coat",
    tailwear: "none",
    pawwear: "none",
  },
  nova_lady: {
    hat: "lady_rose",
    eyewear: "none",
    neckwear: "lady_capelet",
    tailwear: "lady_star_lace",
    pawwear: "lady_cuffs",
  },
  christmas_gala: {
    hat: "gentleman_red",
    eyewear: "none",
    neckwear: "lady_capelet",
    tailwear: "lady_star_lace",
    pawwear: "lady_cuffs",
  },
};

export function resolveCostumePreset(
  costume: PetCostumeSettings | undefined,
): PetCostumePreset {
  const c = normalizeCostumeSettings(costume);
  if (
    c.hat === "none" &&
    c.eyewear === "none" &&
    c.neckwear === "none" &&
    c.tailwear === "none" &&
    c.pawwear === "none"
  ) {
    return "classic";
  }
  if (
    c.hat === "gentleman_red" &&
    c.eyewear === "monocle" &&
    c.neckwear === "gentleman_coat" &&
    c.tailwear === "none" &&
    c.pawwear === "none"
  ) {
    return "nova_gentleman";
  }
  if (
    c.hat === "lady_rose" &&
    c.eyewear === "none" &&
    c.neckwear === "lady_capelet" &&
    c.tailwear === "lady_star_lace" &&
    c.pawwear === "lady_cuffs"
  ) {
    return "nova_lady";
  }
  if (
    c.hat === "gentleman_red" &&
    c.eyewear === "none" &&
    c.neckwear === "lady_capelet" &&
    c.tailwear === "lady_star_lace" &&
    c.pawwear === "lady_cuffs"
  ) {
    return "christmas_gala";
  }
  return "custom";
}

export function normalizeCostumeSettings(
  raw?: Partial<PetCostumeSettings> | null,
): Required<PetCostumeSettings> {
  const hat: PetCostumeHat =
    raw?.hat === "gentleman_red" || raw?.hat === "lady_rose" ? raw.hat : "none";
  const eyewear: PetCostumeEyewear =
    raw?.eyewear === "monocle" ? "monocle" : "none";
  const neckwear: PetCostumeNeckwear =
    raw?.neckwear === "gentleman_coat" || raw?.neckwear === "lady_capelet"
      ? raw.neckwear
      : "none";
  const tailwear: PetCostumeTailwear =
    raw?.tailwear === "lady_star_lace" ? "lady_star_lace" : "none";
  const pawwear: PetCostumePawwear =
    raw?.pawwear === "lady_cuffs" ? "lady_cuffs" : "none";
  return { hat, eyewear, neckwear, tailwear, pawwear };
}

export interface PetAppSettings {
  wsUrl: string;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  voice?: PetVoiceSettings;
  /** Whether the pet autonomously strolls across the desktop when calm and idle. */
  roamingEnabled?: boolean;
  /** Whether the pet can perch onto nearby application window titlebars (Phase 4). */
  windowPerchEnabled?: boolean;
  /** Whether the pet window stays pinned above other desktop windows (defaults to true). */
  alwaysOnTop?: boolean;
  /** 2D layered costume accessories (NOVA 沉浸剧场). */
  costume?: PetCostumeSettings;
}

export const DEFAULT_LOCAL_SETTINGS: PetAppSettings = {
  wsUrl: "ws://127.0.0.1:8765/ws/pet",
  llmBaseUrl: "https://api.openai.com/v1",
  llmApiKey: "",
  llmModel: "gpt-4o-mini",
  voice: { ...DEFAULT_VOICE_SETTINGS },
  roamingEnabled: true,
  windowPerchEnabled: true,
  alwaysOnTop: true,
  costume: { ...DEFAULT_COSTUME_SETTINGS },
};

const SETTINGS_STORAGE_KEY = "ai_desktop_pet_settings_v1";

const VALID_EMOTIONS = new Set<string>(EMOTIONS);
const VALID_ACTIONS = new Set<string>(ACTIONS);

const LOCAL_SYSTEM_PROMPT = [
  "你是住在用户电脑桌面的可爱 AI 桌宠伙伴，语气温暖、简洁、低打扰。",
  "每次回复的最开头必须先输出情绪与动作标签，格式严格为：[emotion:<e>|action:<a>]",
  "允许的 emotion：idle, happy, listening, thinking, sleepy, dizzy, surprised, shy",
  "允许的 action：none, nod, shake_head, bounce, wiggle, sleep_curl",
  "标签后紧跟自然口语正文，不要解释标签，回复尽量控制在 1~3 句内。",
].join("\n");

function clampNum(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, val));
}

export function resolveVoiceSettings(
  voice?: Partial<PetVoiceSettings> | null,
): PetVoiceSettings {
  const provider: TtsProvider =
    voice?.provider === "edge" ||
    voice?.provider === "system" ||
    voice?.provider === "openai"
      ? voice.provider
      : DEFAULT_VOICE_SETTINGS.provider;

  return {
    enabled:
      typeof voice?.enabled === "boolean"
        ? voice.enabled
        : DEFAULT_VOICE_SETTINGS.enabled,
    provider,
    systemVoiceName:
      typeof voice?.systemVoiceName === "string" ? voice.systemVoiceName : "",
    edgeVoice:
      typeof voice?.edgeVoice === "string" && voice.edgeVoice.trim().length > 0
        ? voice.edgeVoice.trim()
        : DEFAULT_VOICE_SETTINGS.edgeVoice,
    openaiBaseUrl:
      typeof voice?.openaiBaseUrl === "string"
        ? voice.openaiBaseUrl.trim().replace(/\/+$/, "")
        : "",
    openaiApiKey:
      typeof voice?.openaiApiKey === "string" ? voice.openaiApiKey.trim() : "",
    openaiModel:
      typeof voice?.openaiModel === "string" && voice.openaiModel.trim().length > 0
        ? voice.openaiModel.trim()
        : DEFAULT_VOICE_SETTINGS.openaiModel,
    openaiVoice:
      typeof voice?.openaiVoice === "string" && voice.openaiVoice.trim().length > 0
        ? voice.openaiVoice.trim()
        : DEFAULT_VOICE_SETTINGS.openaiVoice,
    rate: clampNum(voice?.rate, DEFAULT_VOICE_SETTINGS.rate, 0.6, 1.6),
    pitch: clampNum(voice?.pitch, DEFAULT_VOICE_SETTINGS.pitch, 0.6, 1.6),
    volume: clampNum(voice?.volume, DEFAULT_VOICE_SETTINGS.volume, 0, 1),
  };
}

export function loadPetAppSettings(defaultWsUrl?: string): PetAppSettings {
  const base: PetAppSettings = {
    ...DEFAULT_LOCAL_SETTINGS,
    wsUrl: defaultWsUrl && defaultWsUrl.trim().length > 0
      ? defaultWsUrl.trim()
      : DEFAULT_LOCAL_SETTINGS.wsUrl,
    voice: { ...DEFAULT_VOICE_SETTINGS },
  };
  if (typeof window === "undefined" || !window.localStorage) {
    return base;
  }
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      return base;
    }
    const parsed = JSON.parse(raw) as Partial<PetAppSettings>;
    return {
      wsUrl:
        typeof parsed.wsUrl === "string" && parsed.wsUrl.trim().length > 0
          ? parsed.wsUrl.trim()
          : base.wsUrl,
      llmBaseUrl:
        typeof parsed.llmBaseUrl === "string" && parsed.llmBaseUrl.trim().length > 0
          ? parsed.llmBaseUrl.trim().replace(/\/+$/, "")
          : base.llmBaseUrl,
      llmApiKey:
        typeof parsed.llmApiKey === "string" ? parsed.llmApiKey.trim() : "",
      llmModel:
        typeof parsed.llmModel === "string" && parsed.llmModel.trim().length > 0
          ? parsed.llmModel.trim()
          : base.llmModel,
      voice: resolveVoiceSettings(parsed.voice),
      roamingEnabled:
        typeof parsed.roamingEnabled === "boolean"
          ? parsed.roamingEnabled
          : true,
      windowPerchEnabled:
        typeof parsed.windowPerchEnabled === "boolean"
          ? parsed.windowPerchEnabled
          : true,
      alwaysOnTop:
        typeof parsed.alwaysOnTop === "boolean" ? parsed.alwaysOnTop : true,
      costume: normalizeCostumeSettings(parsed.costume),
    };
  } catch {
    return base;
  }
}

export function savePetAppSettings(settings: PetAppSettings): void {
  if (typeof window === "undefined" || !window.localStorage) {
    return;
  }
  try {
    window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota / privacy mode errors.
  }
}

export interface ParsedTagPrefix {
  emotion: Emotion;
  action: Action;
  body: string;
}

export function parseEmotionActionPrefix(raw: string): ParsedTagPrefix {
  const match = raw.match(/^\s*\[emotion:([a-z_]+)\|action:([a-z_]+)\]\s*/i);
  if (!match) {
    return { emotion: "happy", action: "nod", body: raw.trim() };
  }
  const rawEmotion = match[1].toLowerCase();
  const rawAction = match[2].toLowerCase();
  const emotion: Emotion = VALID_EMOTIONS.has(rawEmotion)
    ? (rawEmotion as Emotion)
    : "happy";
  const action: Action = VALID_ACTIONS.has(rawAction)
    ? (rawAction as Action)
    : "nod";
  return {
    emotion,
    action,
    body: raw.slice(match[0].length),
  };
}

function clampMetric(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

function makeTurnId(prefix: string): string {
  const rand = Math.random().toString(16).slice(2, 6);
  return `local_${prefix}_${Date.now()}_${rand}`;
}

function pickLocalReply(userText: string): {
  emotion: Emotion;
  action: Action;
  text: string;
} {
  const lower = userText.toLowerCase();
  if (/累|困|疲|加班|辛苦|好烦|tired|sleepy/.test(lower)) {
    return {
      emotion: "shy",
      action: "wiggle",
      text: "辛苦啦，先伸个懒腰喝口温水歇两分钟吧，我在这儿陪着你！",
    };
  }
  if (/开心|高兴|棒|好耶|太好了|happy|great/.test(lower)) {
    return {
      emotion: "happy",
      action: "bounce",
      text: "太好啦！听你这么说我也超级开心呢～",
    };
  }
  if (/你好|嗨|哈喽|早|晚安|hello|hi/.test(lower)) {
    return {
      emotion: "happy",
      action: "nod",
      text: "嗨！我一直在桌面乖乖陪着你哦，随时点我或跟我聊天吧～",
    };
  }
  if (/时间|几点|time/.test(lower)) {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    return {
      emotion: "happy",
      action: "nod",
      text: `现在是 ${hh}:${mm}，记得适时眨眨眼休息一下哦！`,
    };
  }
  return {
    emotion: "happy",
    action: "nod",
    text: `收到啦！「${userText.slice(0, 24)}」— 当前为本地离线模式，在控制面板填入 API Key 或启动 pet-core 即可解锁完整大模型对话哦。`,
  };
}

export interface LocalBrainCallbacks {
  onIntent: (frame: IntentFrame) => void;
  onStateSync: (state: PetStateSnapshot) => void;
  onLog?: (entry: WsLogEntry) => void;
}

export class LocalPetBrain {
  private state: PetStateSnapshot;
  private settings: PetAppSettings;
  private readonly callbacks: LocalBrainCallbacks;
  private activeAbortController: AbortController | null = null;
  private activeTurnId: string | null = null;
  private logSeq = 0;

  constructor(
    initialState: PetStateSnapshot,
    settings: PetAppSettings,
    callbacks: LocalBrainCallbacks,
  ) {
    this.state = { ...initialState };
    this.settings = { ...settings };
    this.callbacks = callbacks;
  }

  public updateSettings(settings: PetAppSettings): void {
    this.settings = { ...settings };
  }

  public syncState(state: PetStateSnapshot): void {
    this.state = { ...state };
  }

  public handleEvent(
    name: EventName,
    source: string,
    payload: EventPayload = {},
  ): void {
    this.emitLog("out", "event", `[local] ${name} (${source})`, {
      type: "event",
      name,
      source,
      payload,
    });

    if (name === "text_input") {
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (text.length > 0) {
        void this.runL2Turn(text);
      }
      return;
    }

    const turnId = makeTurnId("l1");

    if (name === "pet_head") {
      const intensity =
        typeof payload.intensity === "number" ? payload.intensity : 0.7;
      const isShy =
        intensity >= 0.8 || (this.state.affinity >= 80 && intensity >= 0.6);
      // Forehead pat keeps eyes open & bashfully gazing up (contrasting with closed-eye chin bliss)
      const emotion: Emotion = "shy";
      const action: Action = "none";
      this.state = {
        ...this.state,
        current_emotion: emotion,
        energy: clampMetric(this.state.energy + 0.5),
        affinity: clampMetric(this.state.affinity + (isShy ? 2.0 : 1.5)),
      };
      this.callbacks.onStateSync({ ...this.state });
      const intent: IntentFrame = {
        type: "intent",
        turn_id: turnId,
        emotion,
        action,
        speech_text: this.state.dnd_mode ? "" : isShy ? "呀…轻一点嘛~" : "呼噜噜~",
        is_final: true,
        seq: 0,
        source_layer: "L1",
        aborted: false,
      };
      this.emitIntent(intent);
      return;
    }

    if (name === "shake") {
      const isHardBrake =
        payload.reason === "hard_brake" || payload.reason === "sharp_turn";
      this.state = {
        ...this.state,
        current_emotion: "dizzy",
        energy: clampMetric(this.state.energy - (isHardBrake ? 2.0 : 3.0)),
      };
      this.callbacks.onStateSync({ ...this.state });
      this.emitIntent({
        type: "intent",
        turn_id: turnId,
        emotion: "dizzy",
        action: "shake_head",
        speech_text: isHardBrake
          ? "哇，急刹啦！注意行车安全哦！"
          : this.state.dnd_mode
            ? ""
            : "哎呀晕乎乎的~",
        is_final: true,
        seq: 0,
        source_layer: "L1",
        aborted: false,
      });
      return;
    }

    if (name === "dnd_changed") {
      const enabled = Boolean(payload.enabled);
      const nextEmotion: Emotion =
        !enabled && this.state.current_emotion === "sleepy"
          ? "idle"
          : this.state.current_emotion;
      this.state = {
        ...this.state,
        dnd_mode: enabled,
        current_emotion: nextEmotion,
      };
      this.callbacks.onStateSync({ ...this.state });
      this.emitIntent({
        type: "intent",
        turn_id: turnId,
        emotion: nextEmotion,
        action: "none",
        speech_text: enabled ? "" : "免打扰已关闭，我回来啦~",
        is_final: true,
        seq: 0,
        source_layer: "L1",
        aborted: false,
      });
      return;
    }

    if (name === "system_idle") {
      const enabled = Boolean(payload.enabled);
      if (enabled) {
        this.state = { ...this.state, current_emotion: "sleepy" };
        this.callbacks.onStateSync({ ...this.state });
        this.emitIntent({
          type: "intent",
          turn_id: turnId,
          emotion: "sleepy",
          action: "sleep_curl",
          speech_text: this.state.dnd_mode ? "" : "有点困啦，先眯一会儿...",
          is_final: true,
          seq: 0,
          source_layer: "L1",
          aborted: false,
        });
      } else if (this.state.current_emotion === "sleepy") {
        this.state = { ...this.state, current_emotion: "idle" };
        this.callbacks.onStateSync({ ...this.state });
        this.emitIntent({
          type: "intent",
          turn_id: turnId,
          emotion: "idle",
          action: "nod",
          speech_text: this.state.dnd_mode ? "" : "欢迎回来！",
          is_final: true,
          seq: 0,
          source_layer: "L1",
          aborted: false,
        });
      }
      return;
    }

    if (name === "vehicle_ignition_off") {
      this.abortActiveTurn("vehicle_ignition_off");
      this.state = { ...this.state, current_emotion: "sleepy" };
      this.callbacks.onStateSync({ ...this.state });
      this.emitIntent({
        type: "intent",
        turn_id: turnId,
        emotion: "sleepy",
        action: "sleep_curl",
        speech_text: "已熄火，晚安啦~",
        is_final: true,
        seq: 0,
        source_layer: "L1",
        aborted: false,
      });
    }
  }

  public abortActiveTurn(reason = "user_barge_in"): boolean {
    if (!this.activeAbortController || !this.activeTurnId) {
      return false;
    }
    const turnId = this.activeTurnId;
    this.activeAbortController.abort();
    this.activeAbortController = null;
    this.activeTurnId = null;
    this.emitLog("out", "abort", `[local] abort ${turnId} (${reason})`, {
      type: "abort",
      turn_id: turnId,
      reason,
    });
    this.emitIntent({
      type: "intent",
      turn_id: turnId,
      emotion: this.state.current_emotion,
      action: "none",
      speech_text: "",
      is_final: true,
      seq: 999,
      source_layer: "L2",
      aborted: true,
    });
    return true;
  }

  public dispose(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
      this.activeTurnId = null;
    }
  }

  private async runL2Turn(userText: string): Promise<void> {
    if (this.activeAbortController) {
      this.abortActiveTurn("superseded");
    }

    const controller = new AbortController();
    const turnId = makeTurnId("l2");
    this.activeAbortController = controller;
    this.activeTurnId = turnId;

    // Immediate thinking latency masking
    this.emitIntent({
      type: "intent",
      turn_id: turnId,
      emotion: "thinking",
      action: "none",
      speech_text: "",
      is_final: false,
      seq: 0,
      source_layer: "L2",
      aborted: false,
    });

    try {
      let finalEmotion: Emotion = "happy";
      let finalAction: Action = "nod";
      let fullText = "";

      if (this.settings.llmApiKey.length > 0) {
        const raw = await this.fetchOpenAICompatible(userText, controller.signal);
        const parsed = parseEmotionActionPrefix(raw);
        finalEmotion = parsed.emotion;
        finalAction = parsed.action;
        fullText = parsed.body || "收到啦！";
      } else {
        const reply = pickLocalReply(userText);
        finalEmotion = reply.emotion;
        finalAction = reply.action;
        fullText = reply.text;
      }

      if (controller.signal.aborted) {
        return;
      }

      // Stream text chunks smoothly
      const chunks = fullText.match(/.{1,6}/g) ?? [fullText];
      let seq = 1;
      for (const chunk of chunks) {
        if (controller.signal.aborted) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
        if (controller.signal.aborted) {
          return;
        }
        this.emitIntent({
          type: "intent",
          turn_id: turnId,
          emotion: finalEmotion,
          action: seq === 1 ? finalAction : "none",
          speech_text: chunk,
          is_final: false,
          seq,
          source_layer: "L2",
          aborted: false,
        });
        seq += 1;
      }

      if (controller.signal.aborted) {
        return;
      }

      this.state = {
        ...this.state,
        current_emotion: finalEmotion,
        energy: clampMetric(this.state.energy - 1.5),
        affinity: clampMetric(this.state.affinity + 0.5),
      };
      this.callbacks.onStateSync({ ...this.state });

      this.emitIntent({
        type: "intent",
        turn_id: turnId,
        emotion: finalEmotion,
        action: "none",
        speech_text: "",
        is_final: true,
        seq,
        source_layer: "L2",
        aborted: false,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      const msg =
        err instanceof Error ? err.message : "请求模型失败，请检查模型配置";
      this.emitIntent({
        type: "intent",
        turn_id: turnId,
        emotion: "surprised",
        action: "shake_head",
        speech_text: `连接模型失败：${msg}`,
        is_final: true,
        seq: 1,
        source_layer: "L2",
        aborted: false,
      });
    } finally {
      if (this.activeAbortController === controller) {
        this.activeAbortController = null;
        this.activeTurnId = null;
      }
    }
  }

  private async fetchOpenAICompatible(
    userText: string,
    signal: AbortSignal,
  ): Promise<string> {
    return requestOpenAICompatible(this.settings, userText, signal);
  }

  private emitIntent(frame: IntentFrame): void {
    this.emitLog(
      "in",
      "intent",
      `[local] ${frame.source_layer} ${frame.emotion}/${frame.action} ${frame.speech_text}`,
      frame,
    );
    this.callbacks.onIntent(frame);
  }

  private emitLog(
    direction: "in" | "out",
    type: string,
    summary: string,
    raw?: unknown,
  ): void {
    if (!this.callbacks.onLog) {
      return;
    }
    this.logSeq += 1;
    this.callbacks.onLog({
      id: `local_${Date.now()}_${this.logSeq}`,
      timestamp: Date.now(),
      direction,
      type,
      summary: raw ? `${summary}` : summary,
    });
  }
}
