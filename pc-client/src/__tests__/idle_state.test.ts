import { describe, expect, it } from "vitest";
import {
  AUTO_NAP_IDLE_MS,
  DEEP_SLEEP_DELAY_MS,
  getEmotionDecayMs,
  selectDeepSleepPose,
  selectDragReaction,
} from "../App";
import { PetAnimationController } from "../renderer/animations";
import {
  computeCrossFadeAlphas,
  computeQuadrupedWalkRig,
  computeTailWagAngleRad,
} from "../renderer/PetCanvas";
import {
  COSTUME_LAYER_URLS,
  COW_CAT_DEEP_SLEEP_URLS,
  COW_CAT_DRAG_URLS,
  COW_CAT_PERCH_URL,
  COW_CAT_SPRITE_URLS,
  COW_CAT_TAIL_URL,
  COW_CAT_WALK_BODY_URL,
  COW_CAT_WALK_TAIL_URL,
  COW_CAT_WALK_URLS,
  TAIL_CUT_POLYGON_NORM,
  TAIL_PIVOT_NORM,
} from "../renderer/petSprites";
import {
  bounceRoamEdge,
  createInitialRoamState,
  stepRoamState,
} from "../renderer/roaming";
import {
  COSTUME_PRESETS,
  normalizeCostumeSettings,
  resolveCostumePreset,
} from "../ws/localBrain";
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
    expect(AUTO_NAP_IDLE_MS).toBe(300_000);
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

  it("computes symmetric 1:1 frequency quadruped leg kinematics with exact 180-degree left/right opposition", () => {
    expect(COW_CAT_WALK_BODY_URL).toBeTruthy();
    expect(COW_CAT_WALK_TAIL_URL).toBeTruthy();

    for (let i = 0; i < 8; i += 1) {
      const phi = (i / 8) * Math.PI * 2;
      const rig = computeQuadrupedWalkRig(phi);
      // Left/right front legs and left/right hind legs must always swing in exact 180-deg opposition
      expect(rig.nearFront.angleRad + rig.farFront.angleRad).toBeCloseTo(0, 6);
      expect(rig.nearHind.angleRad + rig.farHind.angleRad).toBeCloseTo(0, 6);
      // Paw lift only occurs during forward swing and stays non-negative
      expect(rig.nearFront.liftNorm).toBeGreaterThanOrEqual(0);
      expect(rig.farFront.liftNorm).toBeGreaterThanOrEqual(0);
      expect(rig.nearHind.liftNorm).toBeGreaterThanOrEqual(0);
      expect(rig.farHind.liftNorm).toBeGreaterThanOrEqual(0);
    }
  });

  it("selects context-aware drag poses (deep-sleep pout, walking scruff, front flail or tsundere pout)", () => {
    const deepWake = selectDragReaction(false, 0.1, { sleepStage: "deep" });
    expect(deepWake.pose).toBe("pout");
    expect(deepWake.text).toContain("美梦");

    const scruff = selectDragReaction(true, 0.2);
    expect(scruff.pose).toBe("scruff");
    expect(scruff.text).toContain("后颈皮");

    const flail = selectDragReaction(false, 0.2, { currentEmotion: "idle" });
    expect(flail.pose).toBe("flail");
    expect(flail.emotion).toBe("surprised");

    const pout = selectDragReaction(false, 0.8, { currentEmotion: "happy" });
    expect(pout.pose).toBe("pout");
    expect(pout.emotion).toBe("shy");

    expect(COW_CAT_DRAG_URLS.scruff).toBeTruthy();
    expect(COW_CAT_DRAG_URLS.flail).toBeTruthy();
    expect(COW_CAT_DRAG_URLS.pout).toBeTruthy();
    expect(new Set(Object.values(COW_CAT_DRAG_URLS)).size).toBe(3);
  });

  it("resolves NOVA 2D layered costume presets (including Lady v7 tail/paw layers) and dual edge-peek sprites", () => {
    expect(resolveCostumePreset(COSTUME_PRESETS.classic)).toBe("classic");
    expect(resolveCostumePreset(COSTUME_PRESETS.nova_gentleman)).toBe("nova_gentleman");
    expect(resolveCostumePreset(COSTUME_PRESETS.nova_lady)).toBe("nova_lady");
    expect(COSTUME_PRESETS.nova_lady.tailwear).toBe("lady_star_lace");
    expect(COSTUME_PRESETS.nova_lady.pawwear).toBe("lady_cuffs");
    expect(
      resolveCostumePreset({
        hat: "gentleman_red",
        eyewear: "none",
        neckwear: "lady_capelet",
      }),
    ).toBe("custom");

    expect(normalizeCostumeSettings(undefined)).toEqual(COSTUME_PRESETS.classic);
    expect(Object.keys(COSTUME_LAYER_URLS)).toHaveLength(7);
    expect(new Set(Object.values(COSTUME_LAYER_URLS)).size).toBe(7);
  });

  it("uses natural chest-expansion breathing without squishing the cat flat", () => {
    const ctrl = new PetAnimationController("idle");
    for (let i = 0; i < 60; i += 1) {
      const f = ctrl.step(0.1);
      // Inhale expands both axes gently; never squashes scaleY below 0.99 while widening scaleX
      expect(f.body.scaleY).toBeGreaterThanOrEqual(0.99);
      expect(f.body.scaleX).toBeGreaterThanOrEqual(0.99);
      expect(Math.abs(f.body.scaleX - f.body.scaleY)).toBeLessThan(0.015);
    }

    ctrl.setEmotion("sleepy");
    for (let i = 0; i < 60; i += 1) {
      const f = ctrl.step(0.1);
      // Sleepy resting + breathing never pancakes scaleY down to 0.90
      expect(f.body.scaleY).toBeGreaterThanOrEqual(0.985);
      expect(f.body.scaleX / f.body.scaleY).toBeLessThan(1.03);
    }
  });
});
