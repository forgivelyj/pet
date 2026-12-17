import { describe, expect, it } from "vitest";
import {
  AUTO_NAP_IDLE_MS,
  DEEP_SLEEP_DELAY_MS,
  getEmotionDecayMs,
  selectDeepSleepPose,
} from "../App";
import {
  computeCrossFadeAlphas,
  computeTailWagAngleRad,
} from "../renderer/PetCanvas";
import {
  COW_CAT_DEEP_SLEEP_URLS,
  COW_CAT_PERCH_URL,
  COW_CAT_SPRITE_URLS,
  COW_CAT_TAIL_URL,
  COW_CAT_WALK_URLS,
  TAIL_CUT_POLYGON_NORM,
  TAIL_PIVOT_NORM,
} from "../renderer/petSprites";
import {
  bounceRoamEdge,
  createInitialRoamState,
  stepRoamState,
} from "../renderer/roaming";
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

describe("Phase 2 desktop roaming & Phase 3 layered tail", () => {
  it("transitions smoothly from resting to walking, bounces on edges, and pauses on interaction", () => {
    let state = createInitialRoamState(1.0);
    expect(state.mode).toBe("resting");

    // Advance past rest timer with deterministic rng choosing facing = -1
    const seq = [0.2, 0.5];
    let idx = 0;
    const rng = () => seq[idx++ % seq.length] ?? 0.5;

    let totalDx = 0;
    for (let i = 0; i < 12; i += 1) {
      const step = stepRoamState(state, 0.1, true, rng);
      state = step.state;
      totalDx += step.deltaX;
    }
    expect(state.mode).toBe("walking");
    expect(state.facing).toBe(-1);
    expect(totalDx).toBeLessThan(0);

    // Hit left edge -> smoothly flips facing to +1
    state = bounceRoamEdge(state, true, false);
    expect(state.facing).toBe(1);

    // Interaction interrupts roaming immediately with zero movement
    const paused = stepRoamState(state, 0.1, false, rng);
    expect(paused.state.mode).toBe("resting");
    expect(paused.deltaX).toBe(0);
    expect(paused.state.remainingSec).toBeGreaterThanOrEqual(6);
  });

  it("registers isolated tail layer, 4-frame walk cycle, perch sprite, and bounded tail wag angles", () => {
    expect(COW_CAT_TAIL_URL).toBeTruthy();
    expect(COW_CAT_PERCH_URL).toBeTruthy();
    expect(COW_CAT_PERCH_URL).not.toBe(COW_CAT_SPRITE_URLS.idle);
    expect(COW_CAT_WALK_URLS).toHaveLength(4);
    expect(new Set(COW_CAT_WALK_URLS).size).toBe(4);
    expect(TAIL_PIVOT_NORM.x).toBeGreaterThan(0.5);
    expect(TAIL_PIVOT_NORM.y).toBeGreaterThan(0.5);
    expect(TAIL_CUT_POLYGON_NORM.length).toBeGreaterThanOrEqual(6);

    const walkAngle = computeTailWagAngleRad("idle", 1.2, true, Math.PI / 2.3, false);
    const happyAngle = computeTailWagAngleRad("happy", 0.3, false, 0, false);
    const sleepyAngle = computeTailWagAngleRad("sleepy", 0.5, false, 0, false);

    expect(Math.abs(walkAngle)).toBeLessThanOrEqual(0.3);
    expect(Math.abs(happyAngle)).toBeLessThanOrEqual(0.3);
    expect(Math.abs(sleepyAngle)).toBeLessThanOrEqual(0.25);
  });

  it("supports two-stage sleep with two distinct lying deep-sleep poses", () => {
    expect(DEEP_SLEEP_DELAY_MS).toBeGreaterThanOrEqual(10_000);
    expect(selectDeepSleepPose(() => 0.1)).toBe("curl");
    expect(selectDeepSleepPose(() => 0.9)).toBe("loaf");
    expect(COW_CAT_DEEP_SLEEP_URLS.curl).toBeTruthy();
    expect(COW_CAT_DEEP_SLEEP_URLS.loaf).toBeTruthy();
    expect(COW_CAT_DEEP_SLEEP_URLS.curl).not.toBe(COW_CAT_DEEP_SLEEP_URLS.loaf);
    expect(COW_CAT_DEEP_SLEEP_URLS.curl).not.toBe(COW_CAT_SPRITE_URLS.sleepy);
  });
});
