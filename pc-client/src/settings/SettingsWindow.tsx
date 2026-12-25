/**
 * Dedicated Native Settings Window for AI Desktop Pet
 *
 * Full-bleed edge-to-edge layout designed specifically for the standalone
 * Tauri `settings` window (`index.html?window=settings`) — no box-in-box
 * card clipping, no duplicate titlebar, sticky footer actions, and clean tabs.
 */

import packageJson from "../../package.json";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from "react";
import {
  COSTUME_PRESETS,
  ENABLE_WARDROBE_OUTFITS,
  normalizeCostumeSettings,
  resolveCostumePreset,
  resolveVoiceSettings,
  testLlmConnection,
  type PetAppSettings,
  type PetCostumeEyewear,
  type PetCostumeHat,
  type PetCostumeNeckwear,
  type PetCostumePawwear,
  type PetCostumeSettings,
  type PetCostumeTailwear,
  type PetVoiceSettings,
  type TtsProvider,
} from "../ws/localBrain";
import {
  EDGE_NEURAL_VOICES,
  LocalSpeechSynthesizer,
  listSystemVoices,
  type SystemVoiceOption,
} from "../ws/localVoice";
import { tauriBridge } from "../platform/tauriBridge";

export interface SettingsWindowProps {
  settings: PetAppSettings;
  onSave: (next: PetAppSettings) => void;
  onClose: () => void;
}

type SettingsTab = "ai" | "voice" | "guide" | "advanced";

interface LlmPreset {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
}

const LLM_PRESETS: readonly LlmPreset[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
  {
    id: "siliconflow",
    label: "硅基流动",
    baseUrl: "https://api.siliconflow.cn/v1",
    model: "Qwen/Qwen2.5-7B-Instruct",
  },
  {
    id: "ollama",
    label: "Ollama 本地",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b",
  },
];

const GESTURE_GUIDE: ReadonlyArray<{
  icon: string;
  title: string;
  desc: string;
}> = [
  {
    icon: "✦",
    title: "面部与身体互动",
    desc: "摸额头/挠下巴闭眼享受、点单眼眨眼、点鼻子皱鼻、点嘴巴胡须微动、戳耳朵背耳抖动、点铃铛叮铃响、戳胸口歪头好奇、摸背呼噜摇尾",
  },
  {
    icon: "✦",
    title: "爪子、尾巴与肚子",
    desc: "戳前爪缩爪（连戳 3 次嫌弃走开）、戳后爪原地蹦起、戳尾巴甩尾、连戳肚子 3 次护肚逃跑并在屏边探头",
  },
  {
    icon: "✦",
    title: "逗猫棒与文件拖放",
    desc: "底栏一键开启「逗猫棒」（慢挥小步走、快挥加速跑追着玩）；也可直接拖入代码/图片/文档给猫咪点评",
  },
  {
    icon: "✦",
    title: "情境拎起与摇晃",
    desc: "坐姿拎上半身傲娇抱起、拎下半身张牙舞爪；行走或趴着时拖动拎后颈皮；快速摇晃触发蚊香眼",
  },
  {
    icon: "✦",
    title: "四边贴边 & 窗口趴伏",
    desc: "拖到窗口顶部或屏幕底边乖巧趴着；深拖底边过眼睛位置→底边探头；拖到屏幕顶边→倒挂观察；左右屏边→侧边探头；双击或拖回桌面复原",
  },
  {
    icon: "✦",
    title: "对话、小鱼干、睡眠与退出",
    desc: "底栏一键文字/语音对话、投喂小鱼干（哄猫+吃撑反应）与睡眠/工作学习勿扰；可在设置页底部或系统托盘右键随时退出桌宠",
  },
];

export function SettingsWindow({
  settings,
  onSave,
  onClose,
}: SettingsWindowProps): ReactElement {
  const [activeTab, setActiveTab] = useState<SettingsTab>("ai");
  const [llmBaseUrl, setLlmBaseUrl] = useState(settings.llmBaseUrl);
  const [llmApiKey, setLlmApiKey] = useState(settings.llmApiKey);
  const [llmModel, setLlmModel] = useState(settings.llmModel);
  const [wsUrl, setWsUrl] = useState(settings.wsUrl);
  const [voice, setVoice] = useState<PetVoiceSettings>(() =>
    resolveVoiceSettings(settings.voice),
  );
  const [costume, setCostume] = useState<Required<PetCostumeSettings>>(() =>
    normalizeCostumeSettings(settings.costume),
  );
  const [roamingEnabled, setRoamingEnabled] = useState(
    settings.roamingEnabled !== false,
  );
  const [alwaysOnTop, setAlwaysOnTop] = useState(
    settings.alwaysOnTop !== false,
  );
  const [showApiKey, setShowApiKey] = useState(false);

  const [systemVoices, setSystemVoices] = useState<SystemVoiceOption[]>(() =>
    listSystemVoices(),
  );
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [voicePreviewInfo, setVoicePreviewInfo] = useState<string | null>(null);
  const [voicePreviewMsg, setVoicePreviewMsg] = useState<string | null>(null);
  const previewSynthRef = useRef<LocalSpeechSynthesizer | null>(null);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setCostume(normalizeCostumeSettings(settings.costume));
  }, [settings.costume]);

  useEffect(() => {
    const refresh = () => setSystemVoices(listSystemVoices());
    refresh();
    if (typeof window !== "undefined" && window.speechSynthesis) {
      window.speechSynthesis.addEventListener?.("voiceschanged", refresh);
      return () => {
        window.speechSynthesis.removeEventListener?.("voiceschanged", refresh);
      };
    }
    return undefined;
  }, []);

  useEffect(() => {
    return () => {
      previewSynthRef.current?.stop();
    };
  }, []);

  const buildCurrentSettings = useCallback(
    (): PetAppSettings => ({
      wsUrl: wsUrl.trim() || "ws://127.0.0.1:8765/ws/pet",
      llmBaseUrl: llmBaseUrl.trim() || "https://api.openai.com/v1",
      llmApiKey: llmApiKey.trim(),
      llmModel: llmModel.trim() || "gpt-4o-mini",
      voice: resolveVoiceSettings(voice),
      roamingEnabled,
      windowPerchEnabled: false,
      alwaysOnTop,
      costume: normalizeCostumeSettings(costume),
    }),
    [
      alwaysOnTop,
      costume,
      llmApiKey,
      llmBaseUrl,
      llmModel,
      roamingEnabled,
      voice,
      wsUrl,
    ],
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const next = buildCurrentSettings();
    onSave(next);
    setSavedNotice(true);
    window.setTimeout(() => setSavedNotice(false), 2200);
  };

  const handleTestConnection = async () => {
    const next = buildCurrentSettings();
    if (!next.llmApiKey) {
      setTestResult({ ok: false, message: "请先填写 API Key 再测试连接" });
      return;
    }
    setTesting(true);
    setTestResult(null);
    const result = await testLlmConnection(next);
    setTesting(false);
    setTestResult(result);
  };

  const handlePreviewVoice = () => {
    if (!previewSynthRef.current) {
      previewSynthRef.current = new LocalSpeechSynthesizer();
    }
    if (previewPlaying) {
      previewSynthRef.current.stop();
      setPreviewPlaying(false);
      return;
    }
    setVoicePreviewMsg(null);
    setVoicePreviewInfo(null);
    const voiceCfg: PetVoiceSettings = { ...voice, enabled: true };
    const started = previewSynthRef.current.speak(
      "喵呜，铲屎官好呀，今天也要元气满满哦！🐟♥",
      {
        voiceOverride: voiceCfg,
        fallbackLlmOverride: {
          baseUrl: llmBaseUrl.trim() || "https://api.openai.com/v1",
          apiKey: llmApiKey.trim(),
        },
        onStart: () => setPreviewPlaying(true),
        onEnd: () => setPreviewPlaying(false),
        onInfo: (info) => setVoicePreviewInfo(info),
        onError: (msg) => setVoicePreviewMsg(msg),
      },
    );
    if (!started) {
      setVoicePreviewMsg("当前运行环境不支持语音播放");
    }
  };

  const applyPreset = (preset: LlmPreset) => {
    setLlmBaseUrl(preset.baseUrl);
    setLlmModel(preset.model);
    setTestResult(null);
  };

  const updateVoice = (patch: Partial<PetVoiceSettings>) => {
    setVoice((prev) => ({ ...prev, ...patch }));
    setVoicePreviewMsg(null);
    setVoicePreviewInfo(null);
  };

  const hasApiKey = llmApiKey.trim().length > 0;

  return (
    <form
      className="settings-shell"
      onSubmit={handleSubmit}
      data-testid="pet-settings-window"
    >
      {/* Clean Top Navigation Tabs */}
      <nav className="settings-tabs" role="tablist" aria-label="设置分类">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "ai"}
          className={`settings-tab${activeTab === "ai" ? " is-active" : ""}`}
          onClick={() => setActiveTab("ai")}
        >
          AI 模型
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "voice"}
          className={`settings-tab${activeTab === "voice" ? " is-active" : ""}`}
          onClick={() => setActiveTab("voice")}
        >
          语音与音色
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "guide"}
          className={`settings-tab${activeTab === "guide" ? " is-active" : ""}`}
          onClick={() => setActiveTab("guide")}
        >
          互动与行为
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "advanced"}
          className={`settings-tab${activeTab === "advanced" ? " is-active" : ""}`}
          onClick={() => setActiveTab("advanced")}
        >
          后端服务
        </button>
      </nav>

      {/* Full-Height Scrollable Main Body */}
      <div className="settings-body">
        {activeTab === "ai" && (
          <div className="settings-section-stack">
            <div className="settings-card">
              <div className="settings-card__header">
                <span className="settings-card__title">常用服务商快捷预设</span>
                <span className="settings-card__hint">一键填充接口地址与默认模型</span>
              </div>
              <div className="settings-preset-row">
                {LLM_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`settings-preset-btn${
                      llmBaseUrl.trim() === preset.baseUrl ? " is-active" : ""
                    }`}
                    onClick={() => applyPreset(preset)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="settings-card">
              <div className="settings-card__header">
                <span className="settings-card__title">直连大模型配置（OpenAI 兼容）</span>
                <span className="settings-card__hint">无需启动 Python 后端，开箱即聊</span>
              </div>

              <label className="settings-field">
                <span className="settings-field__label">Base URL</span>
                <input
                  type="text"
                  className="settings-input"
                  value={llmBaseUrl}
                  onChange={(e) => setLlmBaseUrl(e.target.value)}
                  placeholder="https://api.deepseek.com/v1"
                  spellCheck={false}
                />
              </label>

              <label className="settings-field">
                <span className="settings-field__label">API Key</span>
                <div className="settings-input-group">
                  <input
                    type={showApiKey ? "text" : "password"}
                    className="settings-input"
                    value={llmApiKey}
                    onChange={(e) => setLlmApiKey(e.target.value)}
                    placeholder="sk-..."
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <button
                    type="button"
                    className="settings-ghost-btn"
                    onClick={() => setShowApiKey((v) => !v)}
                  >
                    {showApiKey ? "隐藏" : "显示"}
                  </button>
                </div>
              </label>

              <label className="settings-field">
                <span className="settings-field__label">模型名称 (Model)</span>
                <input
                  type="text"
                  className="settings-input"
                  value={llmModel}
                  onChange={(e) => setLlmModel(e.target.value)}
                  placeholder="deepseek-chat / gpt-4o-mini / mimo-v2.6-pro"
                  spellCheck={false}
                />
              </label>

              {testResult && (
                <div
                  className={`settings-banner ${
                    testResult.ok ? "is-success" : "is-error"
                  }`}
                  role="status"
                >
                  {testResult.ok ? "✅ " : "❌ "}
                  {testResult.message}
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === "voice" && (
          <div className="settings-section-stack">
            <div className="settings-card">
              <div className="settings-card__header">
                <span className="settings-card__title">语音播报与引擎</span>
                <label className="settings-toggle">
                  <input
                    type="checkbox"
                    checked={voice.enabled}
                    onChange={(e) => updateVoice({ enabled: e.target.checked })}
                  />
                  <span>{voice.enabled ? "已开启语音播报" : "已静音"}</span>
                </label>
              </div>

              <div className="settings-preset-row">
                {(
                  [
                    { id: "edge", label: "✨ 免费神经音色 (Edge)" },
                    { id: "system", label: "💻 系统本地音色" },
                    { id: "openai", label: "🎛️ 自定义 TTS 接口" },
                  ] as Array<{ id: TtsProvider; label: string }>
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`settings-preset-btn${
                      voice.provider === item.id ? " is-active" : ""
                    }`}
                    onClick={() => updateVoice({ provider: item.id })}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              {voice.provider === "edge" && (
                <label className="settings-field">
                  <span className="settings-field__label">
                    神经音色选择（免 Key，断网自动回退系统音色）
                  </span>
                  <select
                    className="settings-input"
                    value={voice.edgeVoice}
                    onChange={(e) => updateVoice({ edgeVoice: e.target.value })}
                  >
                    {EDGE_NEURAL_VOICES.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.label}（{v.tag}）
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {voice.provider === "system" && (
                <label className="settings-field">
                  <span className="settings-field__label">
                    系统已安装音色（共检测到 {systemVoices.length} 个）
                  </span>
                  <select
                    className="settings-input"
                    value={voice.systemVoiceName}
                    onChange={(e) =>
                      updateVoice({ systemVoiceName: e.target.value })
                    }
                  >
                    <option value="">自动选择最佳中文系统音色</option>
                    {systemVoices.map((v) => (
                      <option key={`${v.name}-${v.lang}`} value={v.name}>
                        {v.name} ({v.lang})
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {voice.provider === "openai" && (
                <>
                  <label className="settings-field">
                    <span className="settings-field__label">
                      TTS Base URL（留空则沿用上方大模型地址）
                    </span>
                    <input
                      type="text"
                      className="settings-input"
                      value={voice.openaiBaseUrl}
                      onChange={(e) =>
                        updateVoice({ openaiBaseUrl: e.target.value })
                      }
                      placeholder="https://api.openai.com/v1 或 https://api.siliconflow.cn/v1"
                      spellCheck={false}
                    />
                  </label>
                  <label className="settings-field">
                    <span className="settings-field__label">
                      TTS API Key（留空则沿用上方大模型 Key）
                    </span>
                    <input
                      type="password"
                      className="settings-input"
                      value={voice.openaiApiKey}
                      onChange={(e) =>
                        updateVoice({ openaiApiKey: e.target.value })
                      }
                      placeholder="留空自动复用"
                      spellCheck={false}
                    />
                  </label>
                  <div className="settings-two-col">
                    <label className="settings-field">
                      <span className="settings-field__label">TTS 模型</span>
                      <input
                        type="text"
                        className="settings-input"
                        value={voice.openaiModel}
                        onChange={(e) =>
                          updateVoice({ openaiModel: e.target.value })
                        }
                        placeholder="tts-1 / CosyVoice2"
                        spellCheck={false}
                      />
                    </label>
                    <label className="settings-field">
                      <span className="settings-field__label">音色 ID (Voice)</span>
                      <input
                        type="text"
                        className="settings-input"
                        value={voice.openaiVoice}
                        onChange={(e) =>
                          updateVoice({ openaiVoice: e.target.value })
                        }
                        placeholder="nova / alloy / 自定义ID"
                        spellCheck={false}
                      />
                    </label>
                  </div>
                </>
              )}
            </div>

            <div className="settings-card">
              <div className="settings-card__header">
                <span className="settings-card__title">音调、语速与音量微调</span>
                <button
                  type="button"
                  className="settings-btn"
                  onClick={handlePreviewVoice}
                >
                  {previewPlaying ? "⏹️ 停止试听" : "🔊 试听当前音色"}
                </button>
              </div>

              <label className="settings-slider-row">
                <span>语速</span>
                <input
                  type="range"
                  min={0.6}
                  max={1.6}
                  step={0.05}
                  value={voice.rate}
                  onChange={(e) =>
                    updateVoice({ rate: Number(e.target.value) })
                  }
                />
                <span className="settings-slider-val">
                  {voice.rate.toFixed(2)}x
                </span>
              </label>

              <label className="settings-slider-row">
                <span>音调</span>
                <input
                  type="range"
                  min={0.6}
                  max={1.6}
                  step={0.05}
                  value={voice.pitch}
                  onChange={(e) =>
                    updateVoice({ pitch: Number(e.target.value) })
                  }
                />
                <span className="settings-slider-val">
                  {voice.pitch.toFixed(2)}x
                </span>
              </label>

              <label className="settings-slider-row">
                <span>音量</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={voice.volume}
                  onChange={(e) =>
                    updateVoice({ volume: Number(e.target.value) })
                  }
                />
                <span className="settings-slider-val">
                  {Math.round(voice.volume * 100)}%
                </span>
              </label>

              {voicePreviewInfo && (
                <div className="settings-banner is-success" role="status">
                  🔊 {voicePreviewInfo}
                </div>
              )}

              {voicePreviewMsg && (
                <div className="settings-banner is-error" role="status">
                  ⚠️ {voicePreviewMsg}
                </div>
              )}
            </div>
          </div>
        )}

        {activeTab === "guide" && (
          <div className="settings-section-stack">
            {ENABLE_WARDROBE_OUTFITS && (
              <div className="settings-card" data-testid="settings-wardrobe-card">
                <div className="settings-card__header">
                  <span className="settings-card__title">装扮衣橱（Paper-doll Rig 挂件混搭）</span>
                  <span className="settings-card__hint">
                    当前方案：
                    {resolveCostumePreset(costume) === "classic"
                      ? "原版奶牛猫"
                      : resolveCostumePreset(costume) === "nova_gentleman"
                        ? "NOVA 绅士"
                        : resolveCostumePreset(costume) === "nova_lady"
                          ? "NOVA 淑女"
                          : resolveCostumePreset(costume) === "christmas_gala"
                            ? "圣诞盛装"
                            : "自由混搭"}
                  </span>
                </div>
                <div className="settings-preset-row">
                  {(
                    [
                      { id: "classic", label: "原版" },
                      { id: "nova_gentleman", label: "绅士套装" },
                      { id: "nova_lady", label: "淑女套装" },
                      { id: "christmas_gala", label: "圣诞盛装" },
                    ] as const
                  ).map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`settings-preset-btn${
                        resolveCostumePreset(costume) === preset.id ? " is-active" : ""
                      }`}
                      onClick={() => setCostume({ ...COSTUME_PRESETS[preset.id] })}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>

                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
                    gap: 10,
                    marginTop: 10,
                  }}
                >
                  <label className="settings-field">
                    <span className="settings-field__label">头饰插槽</span>
                    <select
                      className="settings-input"
                      value={costume.hat}
                      onChange={(e) =>
                        setCostume((prev) => ({
                          ...prev,
                          hat: e.target.value as PetCostumeHat,
                        }))
                      }
                    >
                      <option value="none">不佩戴</option>
                      <option value="gentleman_red">绯红星芒高礼帽</option>
                      <option value="lady_rose">松绿玫瑰羽毛帽</option>
                    </select>
                  </label>

                  <label className="settings-field">
                    <span className="settings-field__label">眼饰插槽</span>
                    <select
                      className="settings-input"
                      value={costume.eyewear}
                      onChange={(e) =>
                        setCostume((prev) => ({
                          ...prev,
                          eyewear: e.target.value as PetCostumeEyewear,
                        }))
                      }
                    >
                      <option value="none">不佩戴</option>
                      <option value="monocle">复古金链单片眼镜</option>
                    </select>
                  </label>

                  <label className="settings-field">
                    <span className="settings-field__label">颈肩礼服插槽</span>
                    <select
                      className="settings-input"
                      value={costume.neckwear}
                      onChange={(e) =>
                        setCostume((prev) => ({
                          ...prev,
                          neckwear: e.target.value as PetCostumeNeckwear,
                        }))
                      }
                    >
                      <option value="none">原版红绳铃铛</option>
                      <option value="gentleman_coat">绅士丝绒马甲礼服</option>
                      <option value="lady_capelet">松绿珍珠蕾丝短披肩</option>
                    </select>
                  </label>

                  <label className="settings-field">
                    <span className="settings-field__label">前爪饰品插槽</span>
                    <select
                      className="settings-input"
                      value={costume.pawwear}
                      onChange={(e) =>
                        setCostume((prev) => ({
                          ...prev,
                          pawwear: e.target.value as PetCostumePawwear,
                        }))
                      }
                    >
                      <option value="none">原版白手套肉垫</option>
                      <option value="lady_cuffs">珍珠蕾丝荷叶腕套</option>
                    </select>
                  </label>

                  <label className="settings-field">
                    <span className="settings-field__label">尾饰插槽</span>
                    <select
                      className="settings-input"
                      value={costume.tailwear}
                      onChange={(e) =>
                        setCostume((prev) => ({
                          ...prev,
                          tailwear: e.target.value as PetCostumeTailwear,
                        }))
                      }
                    >
                      <option value="none">不佩戴</option>
                      <option value="lady_star_lace">蕾丝金环八芒星尾饰</option>
                    </select>
                  </label>
                </div>
              </div>
            )}

            <div className="settings-card">
              <div className="settings-card__header">
                <span className="settings-card__title">猫咪互动指南</span>
                <span className="settings-card__hint">透明区域自动鼠标穿透，不挡底层按钮</span>
              </div>
              <div className="settings-guide-grid">
                {GESTURE_GUIDE.map((item) => (
                  <div key={item.title} className="settings-guide-item">
                    <div className="settings-guide-item__title">
                      <span>{item.icon}</span>
                      <span>{item.title}</span>
                    </div>
                    <p className="settings-guide-item__desc">{item.desc}</p>
                  </div>
                ))}
              </div>
            </div>

            <div className="settings-card">
              <div className="settings-card__header">
                <span className="settings-card__title">行为与窗口</span>
                <div style={{ display: "flex", gap: 14, alignItems: "center" }}>
                  <label className="settings-switch">
                    <input
                      type="checkbox"
                      checked={roamingEnabled}
                      onChange={(e) => setRoamingEnabled(e.target.checked)}
                    />
                    <span>自由漫步</span>
                  </label>
                  <label className="settings-switch">
                    <input
                      type="checkbox"
                      checked={alwaysOnTop}
                      onChange={(e) => setAlwaysOnTop(e.target.checked)}
                    />
                    <span>窗口置顶</span>
                  </label>
                </div>
              </div>
              <p className="settings-note">
                开启自由漫步后，猫咪待机约 60 秒会自主散步、走到屏边顺势探头；窗口默认保持置顶，也可在此随时切换。
              </p>
            </div>

            <div className="settings-card">
              <div className="settings-card__header">
                <span className="settings-card__title">窗口与系统托盘</span>
              </div>
              <p className="settings-note">
                应用已隐藏任务栏 / Dock 常驻图标。可在屏幕右下角（或菜单栏）找到系统托盘图标，右键支持「显示 / 隐藏桌宠」「重置桌宠位置」「锁定鼠标穿透」「退出」。
              </p>
            </div>
          </div>
        )}

        {activeTab === "advanced" && (
          <div className="settings-section-stack">
            <div className="settings-card">
              <div className="settings-card__header">
                <span className="settings-card__title">pet-core 后端服务（可选）</span>
                <span className="settings-card__hint">用于多端同步或接入 ESP32 硬件</span>
              </div>

              <label className="settings-field">
                <span className="settings-field__label">WebSocket 地址</span>
                <input
                  type="text"
                  className="settings-input"
                  value={wsUrl}
                  onChange={(e) => setWsUrl(e.target.value)}
                  placeholder="ws://127.0.0.1:8765/ws/pet"
                  spellCheck={false}
                />
              </label>

              <p className="settings-note">
                纯桌面模式下无需启动 Python 后端；未连接后端时，桌宠会自动使用「AI 模型」和「语音与音色」中的配置进行对话与播报。
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Sticky Footer Action Bar */}
      <footer className="settings-footer">
        <div className="settings-footer__status">
          <span
            className={`settings-status-dot${hasApiKey ? " is-ready" : ""}`}
            aria-hidden="true"
          />
          <span>
            {`v${packageJson.version} · `}
            {savedNotice
              ? "已保存并实时生效"
              : hasApiKey
                ? `直连 AI · ${llmModel.trim() || "未填模型"}`
                : "本地离线模式（未填 Key）"}
          </span>
        </div>

        <div className="settings-footer__actions">
          {activeTab === "ai" && (
            <button
              type="button"
              className="settings-btn"
              disabled={testing}
              onClick={() => void handleTestConnection()}
            >
              {testing ? "测试中…" : "测试连接"}
            </button>
          )}
          <button type="submit" className="settings-btn is-primary">
            保存设置
          </button>
          <button type="button" className="settings-btn" onClick={onClose}>
            关闭设置
          </button>
          <button
            type="button"
            className="settings-btn is-danger"
            title="退出 AI Desktop Pet 桌宠程序"
            onClick={() => void tauriBridge.quitApp()}
          >
            退出桌宠
          </button>
        </div>
      </footer>
    </form>
  );
}

export default SettingsWindow;
