import { describe, expect, it } from "vitest";
import { AUTO_NAP_IDLE_MS, getEmotionDecayMs } from "../App";
import { computeCrossFadeAlphas } from "../renderer/PetCanvas";
import { COW_CAT_SPRITE_URLS } from "../renderer/petSprites";
import type { Emotion } from "../types/protocol";

describe("Phase 1 idle state & blink sprites", () => {
  it("returns expected auto-decay delays for transient emotions and null for resting states", () => {
    const cases: Array<[Emotion, number | null]> = [
      ["surprised", 3500],
      ["dizzy", 4500],
      ["listening", 5000],
      ["thinking", 6000],
      ["happy", 7000],
      ["shy", 7000],
      ["idle", null],
      ["sleepy", null],
    ];

    for (const [emotion, expected] of cases) {
      expect(getEmotionDecayMs(emotion)).toBe(expected);
    }
    expect(AUTO_NAP_IDLE_MS).toBe(180_000);
  });

  it("registers a dedicated blink sprite distinct from sleepy and idle", () => {
    expect(COW_CAT_SPRITE_URLS.blink).toBeTruthy();
    expect(COW_CAT_SPRITE_URLS.blink).not.toBe(COW_CAT_SPRITE_URLS.sleepy);
    expect(COW_CAT_SPRITE_URLS.blink).not.toBe(COW_CAT_SPRITE_URLS.idle);

    const emotions: Emotion[] = [
      "idle",
      "happy",
      "listening",
      "thinking",
      "sleepy",
      "dizzy",
      "surprised",
      "shy",
    ];
    for (const emotion of emotions) {
      expect(COW_CAT_SPRITE_URLS[emotion]).toBeTruthy();
    }
  });

  it("keeps combined Porter-Duff cross-fade opacity >= 0.92 across [0, 1]", () => {
    expect(computeCrossFadeAlphas(0)).toEqual({ prevAlpha: 1, nextAlpha: 0 });
    expect(computeCrossFadeAlphas(1)).toEqual({ prevAlpha: 0, nextAlpha: 1 });

    for (let i = 0; i <= 20; i += 1) {
      const b = i / 20;
      const { prevAlpha, nextAlpha } = computeCrossFadeAlphas(b);
      const combined = prevAlpha + nextAlpha * (1 - prevAlpha);
      expect(combined).toBeGreaterThanOrEqual(0.92);
      expect(combined).toBeLessThanOrEqual(1.0001);
    }
  });
});
