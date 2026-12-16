import { describe, expect, it } from "vitest";
import { sanitizeTextForSpeech } from "../ws/localVoice";
import { DEFAULT_VOICE_SETTINGS, resolveVoiceSettings } from "../ws/localBrain";

describe("sanitizeTextForSpeech", () => {
  it("strips emojis, ZWJ sequences, and decorative pet symbols while preserving Chinese speech", () => {
    expect(sanitizeTextForSpeech("咔嚓咔嚓~ 小鱼干真香喵！🐟 ♥")).toBe(
      "咔嚓咔嚓~ 小鱼干真香喵！",
    );
    expect(sanitizeTextForSpeech("哇哇哇晃得头好晕喵~ 😵‍💫")).toBe(
      "哇哇哇晃得头好晕喵~",
    );
    expect(sanitizeTextForSpeech("叮铃~ 叫我有事吗喵？🔔✦")).toBe(
      "叮铃~ 叫我有事吗喵？",
    );
    expect(sanitizeTextForSpeech("安全着陆喵~ 🐾")).toBe("安全着陆喵~");
    expect(sanitizeTextForSpeech("**你好** `世界` 🖼️📄")).toBe("你好 世界");
  });

  it("returns empty string when input contains only emojis", () => {
    expect(sanitizeTextForSpeech("🐟♥🔔😵‍💫")).toBe("");
  });
});

describe("resolveVoiceSettings", () => {
  it("clamps rate, pitch, and volume and falls back to defaults safely", () => {
    const resolved = resolveVoiceSettings({
      provider: "edge",
      edgeVoice: "zh-CN-YunxiNeural",
      rate: 99,
      pitch: -5,
      volume: 2,
    });
    expect(resolved.provider).toBe("edge");
    expect(resolved.edgeVoice).toBe("zh-CN-YunxiNeural");
    expect(resolved.rate).toBe(1.6);
    expect(resolved.pitch).toBe(0.6);
    expect(resolved.volume).toBe(1);
    expect(resolved.enabled).toBe(DEFAULT_VOICE_SETTINGS.enabled);
  });
});
