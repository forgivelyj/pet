/**
 * Dedicated Native Settings Window for AI Desktop Pet
 *
 * Full-bleed edge-to-edge layout designed specifically for the standalone
 * Tauri `settings` window (`index.html?window=settings`) — no box-in-box
 * card clipping, no duplicate titlebar, sticky footer actions, and clean tabs.
 */

import { useCallback, useState, type FormEvent, type ReactElement } from "react";
import {
  testLlmConnection,
  type PetAppSettings,
} from "../ws/localBrain";

export interface SettingsWindowProps {
  settings: PetAppSettings;
  onSave: (next: PetAppSettings) => void;
  onClose: () => void;
}

type SettingsTab = "ai" | "guide" | "advanced";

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
  { icon: "🫶", title: "摸头 / 揉头", desc: "单击摸头飘爱心，鼠标在头上轻柔来回划动触发呼噜撒娇" },
  { icon: "🔔", title: "点击金铃铛", desc: "发出叮铃反馈，立刻吸引猫咪注意力进入倾听态" },
  { icon: "🐾", title: "戳肚皮 / 捏尾巴", desc: "触发奶牛猫专属护肚皮惊讶与傲娇吐槽反应" },
  { icon: "🌀", title: "拎起与摇晃", desc: "拖动时进入悬空摇摆姿态，快速左右晃动触发蚊香眼眩晕" },
  { icon: "🧲", title: "贴边吸附", desc: "拖至屏幕边缘 36px 内松手，自动整齐吸附并 Q 弹落地" },
  { icon: "🐟", title: "投喂与拖放文件", desc: "悬浮栏一键投喂小鱼干，或直接拖入代码/图片/文档给猫看" },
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
  const [showApiKey, setShowApiKey] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const buildCurrentSettings = useCallback(
    (): PetAppSettings => ({
      wsUrl: wsUrl.trim() || "ws://127.0.0.1:8765/ws/pet",
      llmBaseUrl: llmBaseUrl.trim() || "https://api.openai.com/v1",
      llmApiKey: llmApiKey.trim(),
      llmModel: llmModel.trim() || "gpt-4o-mini",
    }),
    [llmApiKey, llmBaseUrl, llmModel, wsUrl],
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

  const applyPreset = (preset: LlmPreset) => {
    setLlmBaseUrl(preset.baseUrl);
    setLlmModel(preset.model);
    setTestResult(null);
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
          🤖 AI 模型与连接
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "guide"}
          className={`settings-tab${activeTab === "guide" ? " is-active" : ""}`}
          onClick={() => setActiveTab("guide")}
        >
          🐾 互动与快捷键
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "advanced"}
          className={`settings-tab${activeTab === "advanced" ? " is-active" : ""}`}
          onClick={() => setActiveTab("advanced")}
        >
          🔌 后端服务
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

        {activeTab === "guide" && (
          <div className="settings-section-stack">
            <div className="settings-card">
              <div className="settings-card__header">
                <span className="settings-card__title">蝙蝠侠奶牛猫互动指南</span>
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
                纯桌面模式下无需启动 Python 后端；未连接后端时，桌宠会自动使用「AI 模型与连接」中配置的直连 API Key 进行对话与语音互动。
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
            {savedNotice
              ? "已保存并实时生效"
              : hasApiKey
                ? `直连 AI · ${llmModel.trim() || "未填模型"}`
                : "本地离线模式（未填 Key）"}
          </span>
        </div>

        <div className="settings-footer__actions">
          <button
            type="button"
            className="settings-btn"
            disabled={testing}
            onClick={() => void handleTestConnection()}
          >
            {testing ? "测试中…" : "测试连接"}
          </button>
          <button type="submit" className="settings-btn is-primary">
            保存设置
          </button>
          <button type="button" className="settings-btn" onClick={onClose}>
            关闭
          </button>
        </div>
      </footer>
    </form>
  );
}

export default SettingsWindow;
