/**
 * AI Desktop Pet — Pure Parametric Vector Eye & Body Animation Engine
 *
 * Designed as a zero-DOM, zero-React, hardware-portable mathematical model.
 * All geometry is expressed in normalized units so the PC HTML5 Canvas renderer
 * and future P2/P3 ESP32-S3 OLED/LCD drivers (LVGL / LovyanGFX) + 2-DOF Pitch/Yaw
 * servos can run the exact same state machine and easing curves.
 *
 * Covers all 8 authoritative Emotions and 6 authoritative Actions from
 * docs/design/protocol.md §2.1 – §2.2.
 */

import type { Action, Emotion } from "../types/protocol";

/* --------------------------------------------------------------------------
   Portable Math & Easing Primitives
   -------------------------------------------------------------------------- */

export type RgbTuple = readonly [number, number, number];

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function lerpRgb(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
  return [
    lerp(a[0], b[0], t),
    lerp(a[1], b[1], t),
    lerp(a[2], b[2], t),
  ];
}

export function rgbToCss(rgb: RgbTuple, alpha = 1): string {
  const r = Math.round(clamp(rgb[0], 0, 255));
  const g = Math.round(clamp(rgb[1], 0, 255));
  const b = Math.round(clamp(rgb[2], 0, 255));
  if (alpha >= 1) {
    return `rgb(${r}, ${g}, ${b})`;
  }
  return `rgba(${r}, ${g}, ${b}, ${clamp(alpha, 0, 1).toFixed(3)})`;
}

/** Frame-rate independent exponential smoothing factor for step dt (seconds). */
export function expSmoothingFactor(ratePerSec: number, dtSec: number): number {
  if (dtSec <= 0) return 0;
  return 1 - Math.exp(-ratePerSec * dtSec);
}

export function easeOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return 1 - Math.pow(1 - x, 3);
}

export function easeInOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

export function easeOutBack(t: number, overshoot = 1.70158): number {
  const x = clamp(t, 0, 1);
  const c3 = overshoot + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + overshoot * Math.pow(x - 1, 2);
}

/** Deterministic LCG PRNG step (portable across JS and embedded C/C++). */
function nextPrng(seed: number): { seed: number; value: number } {
  const next = (Math.imul(seed >>> 0, 1664525) + 1013904223) >>> 0;
  return { seed: next, value: next / 0x1_0000_0000 };
}

/* --------------------------------------------------------------------------
   Parametric Eye, Body & Effect Contracts (ESP32-Portable)
   -------------------------------------------------------------------------- */

export type EyeStyle = "capsule" | "arc_up" | "arc_down" | "spiral";

export type MouthStyle = "none" | "smile" | "open_o" | "shy_w" | "sleep_soft";

export interface EyePose {
  style: EyeStyle;
  /** Normalized width multiplier (1.0 = canonical eye width). */
  width: number;
  /** Normalized height multiplier (1.0 = canonical eye height, before blink). */
  height: number;
  /** Effective vertical openness after blink/lid modulation (0 = closed, 1 = fully open). */
  openness: number;
  /** Corner roundness ratio in [0, 0.5] relative to min(w, h). */
  cornerRadius: number;
  /** Upper eyelid droop in [0, 1] (0 = open, 0.5 = half-lidded, 1 = shut). */
  upperLid: number;
  /** Lower eyelid raise in [0, 1] (used for gentle cheek squint / shyness). */
  lowerLid: number;
  /** In-plane eye tilt in radians (positive = clockwise). */
  tiltRad: number;
  /** Normalized horizontal gaze offset in [-1, 1]. */
  gazeX: number;
  /** Normalized vertical gaze offset in [-1, 1] (negative = looking up). */
  gazeY: number;
  /** Inner pupil/glint scale in [0, 1.5]. */
  pupilScale: number;
  /** Specular glint opacity in [0, 1]. */
  highlightAlpha: number;
  /** Extra vertical offset in normalized eye units (e.g., dizzy asymmetry). */
  offsetY: number;
  /** Spiral rotation phase in radians (used when style === "spiral"). */
  spiralPhaseRad: number;
}

export interface ActionTransform {
  /** Normalized horizontal body translation (-1..1, scaled by body width). */
  offsetX: number;
  /** Normalized vertical body translation (-1..1, negative = up). */
  offsetY: number;
  /** Body roll angle in radians. */
  rotationRad: number;
  /** Horizontal squash/stretch multiplier (1 = neutral). */
  scaleX: number;
  /** Vertical squash/stretch multiplier (1 = neutral). */
  scaleY: number;
  /** Normalized pitch angle in radians (maps directly to P2 ESP32 Pitch servo). */
  headPitchRad: number;
  /** Normalized yaw angle in radians (maps directly to P2 ESP32 Yaw servo). */
  headYawRad: number;
  /** Eyelid closure override in [0, 1] (e.g., cozy eye closure during sleep_curl). */
  lidClosureOverride: number;
}

export interface BodyPose {
  offsetX: number;
  offsetY: number;
  rotationRad: number;
  scaleX: number;
  scaleY: number;
  headPitchRad: number;
  headYawRad: number;
  /** Current breath wave in [-1, 1]. */
  breathWave: number;
}

export interface FaceExtras {
  /** Cheek blush intensity in [0, 1]. */
  blushAlpha: number;
  /** Extra oblique blush stripe strength in [0, 1] (strongest in shy). */
  blushStripeAlpha: number;
  mouthStyle: MouthStyle;
  mouthAlpha: number;
  /** Normalized eye spacing multiplier (1 = default). */
  eyeSpacing: number;
  /** Extra eye glow halo intensity in [0, 1.5]. */
  eyeGlowIntensity: number;
}

export interface EmotionEffects {
  /** Listening waveform/ripple intensity in [0, 1] and phase in radians. */
  listeningAlpha: number;
  listeningPhase: number;
  /** Thinking floating dots intensity in [0, 1] and continuous time phase. */
  thinkingAlpha: number;
  thinkingPhase: number;
  /** Sleepy floating Zzz intensity in [0, 1] and continuous time phase. */
  zzzAlpha: number;
  zzzPhase: number;
  /** Dizzy orbiting stars intensity in [0, 1] and continuous angle phase. */
  dizzyAlpha: number;
  dizzyPhase: number;
  /** Surprised radial accent sparks intensity in [0, 1] and transient burst progress. */
  surprisedAlpha: number;
  surprisedBurst: number;
}

export interface EmotionPalette {
  eyeRgb: RgbTuple;
  glowRgb: RgbTuple;
  blushRgb: RgbTuple;
}

export interface PetRenderFrame {
  emotion: Emotion;
  activeAction: Action;
  actionProgress: number;
  timeSec: number;
  body: BodyPose;
  leftEye: EyePose;
  rightEye: EyePose;
  face: FaceExtras;
  effects: EmotionEffects;
  palette: EmotionPalette;
}

/* --------------------------------------------------------------------------
   Authoritative Emotion Presets (All 8 Emotions)
   -------------------------------------------------------------------------- */

interface EmotionPreset {
  eyeStyle: EyeStyle;
  eyeWidth: number;
  eyeHeight: number;
  cornerRadius: number;
  upperLidLeft: number;
  upperLidRight: number;
  lowerLid: number;
  /** Symmetric inward tilt magnitude (left uses +tilt, right uses -tilt). */
  inwardTiltRad: number;
  baseGazeX: number;
  baseGazeY: number;
  pupilScale: number;
  highlightAlpha: number;
  eyeSpacing: number;
  eyeGlowIntensity: number;
  blushAlpha: number;
  blushStripeAlpha: number;
  mouthStyle: MouthStyle;
  mouthAlpha: number;
  breathSpeedRad: number;
  breathAmpY: number;
  breathAmpScale: number;
  restingOffsetY: number;
  restingScaleX: number;
  restingScaleY: number;
  allowAutoBlink: boolean;
  allowIdleGaze: boolean;
  eyeRgb: RgbTuple;
  glowRgb: RgbTuple;
  blushRgb: RgbTuple;
}

const EMOTION_PRESETS: Record<Emotion, EmotionPreset> = {
  idle: {
    eyeStyle: "capsule",
    eyeWidth: 1.0,
    eyeHeight: 1.0,
    cornerRadius: 0.44,
    upperLidLeft: 0.0,
    upperLidRight: 0.0,
    lowerLid: 0.0,
    inwardTiltRad: 0.0,
    baseGazeX: 0.0,
    baseGazeY: 0.0,
    pupilScale: 1.0,
    highlightAlpha: 0.85,
    eyeSpacing: 1.0,
    eyeGlowIntensity: 0.85,
    blushAlpha: 0.14,
    blushStripeAlpha: 0.0,
    mouthStyle: "none",
    mouthAlpha: 0.0,
    breathSpeedRad: 2.1,
    breathAmpY: 0.022,
    breathAmpScale: 0.015,
    restingOffsetY: 0.0,
    restingScaleX: 1.0,
    restingScaleY: 1.0,
    allowAutoBlink: true,
    allowIdleGaze: true,
    eyeRgb: [230, 194, 110], // NOVA antique champagne gold
    glowRgb: [212, 175, 55],
    blushRgb: [251, 113, 133],
  },
  happy: {
    eyeStyle: "arc_up",
    eyeWidth: 1.12,
    eyeHeight: 0.92,
    cornerRadius: 0.5,
    upperLidLeft: 0.0,
    upperLidRight: 0.0,
    lowerLid: 0.12,
    inwardTiltRad: 0.04,
    baseGazeX: 0.0,
    baseGazeY: -0.06,
    pupilScale: 1.0,
    highlightAlpha: 0.5,
    eyeSpacing: 1.02,
    eyeGlowIntensity: 1.15,
    blushAlpha: 0.62,
    blushStripeAlpha: 0.25,
    mouthStyle: "smile",
    mouthAlpha: 0.9,
    breathSpeedRad: 3.1,
    breathAmpY: 0.032,
    breathAmpScale: 0.022,
    restingOffsetY: -0.015,
    restingScaleX: 1.02,
    restingScaleY: 0.99,
    allowAutoBlink: false,
    allowIdleGaze: false,
    eyeRgb: [243, 213, 128], // warm radiant antique gold
    glowRgb: [212, 175, 55],
    blushRgb: [251, 113, 133],
  },
  listening: {
    eyeStyle: "capsule",
    eyeWidth: 1.06,
    eyeHeight: 1.14,
    cornerRadius: 0.46,
    upperLidLeft: 0.0,
    upperLidRight: 0.0,
    lowerLid: 0.0,
    inwardTiltRad: -0.04,
    baseGazeX: 0.0,
    baseGazeY: -0.05,
    pupilScale: 1.08,
    highlightAlpha: 0.95,
    eyeSpacing: 1.0,
    eyeGlowIntensity: 1.25,
    blushAlpha: 0.18,
    blushStripeAlpha: 0.0,
    mouthStyle: "none",
    mouthAlpha: 0.0,
    breathSpeedRad: 2.8,
    breathAmpY: 0.02,
    breathAmpScale: 0.018,
    restingOffsetY: -0.01,
    restingScaleX: 1.01,
    restingScaleY: 1.02,
    allowAutoBlink: true,
    allowIdleGaze: true,
    eyeRgb: [236, 200, 118], // warm antique-gold listening ripples
    glowRgb: [212, 175, 55],
    blushRgb: [251, 113, 133],
  },
  thinking: {
    eyeStyle: "capsule",
    eyeWidth: 0.96,
    eyeHeight: 0.9,
    cornerRadius: 0.42,
    upperLidLeft: 0.06,
    upperLidRight: 0.24, // subtle curious asymmetric squint
    lowerLid: 0.08,
    inwardTiltRad: 0.03,
    baseGazeX: 0.34,
    baseGazeY: -0.34,
    pupilScale: 0.92,
    highlightAlpha: 0.78,
    eyeSpacing: 0.98,
    eyeGlowIntensity: 0.95,
    blushAlpha: 0.1,
    blushStripeAlpha: 0.0,
    mouthStyle: "none",
    mouthAlpha: 0.0,
    breathSpeedRad: 1.7,
    breathAmpY: 0.016,
    breathAmpScale: 0.012,
    restingOffsetY: -0.005,
    restingScaleX: 0.99,
    restingScaleY: 1.01,
    allowAutoBlink: true,
    allowIdleGaze: false,
    eyeRgb: [246, 234, 204], // warm parchment ivory thinking dots
    glowRgb: [212, 175, 55],
    blushRgb: [244, 114, 182],
  },
  sleepy: {
    eyeStyle: "capsule",
    eyeWidth: 1.04,
    eyeHeight: 0.74,
    cornerRadius: 0.45,
    upperLidLeft: 0.6,
    upperLidRight: 0.6,
    lowerLid: 0.14,
    inwardTiltRad: -0.08,
    baseGazeX: 0.0,
    baseGazeY: 0.18,
    pupilScale: 0.88,
    highlightAlpha: 0.35,
    eyeSpacing: 1.02,
    eyeGlowIntensity: 0.52,
    blushAlpha: 0.22,
    blushStripeAlpha: 0.0,
    mouthStyle: "sleep_soft",
    mouthAlpha: 0.55,
    breathSpeedRad: 0.85,
    breathAmpY: 0.004,
    breathAmpScale: 0.011,
    restingOffsetY: 0.02,
    restingScaleX: 1.006,
    restingScaleY: 0.996,
    allowAutoBlink: true,
    allowIdleGaze: false,
    eyeRgb: [243, 213, 128], // warm champagne-gold Zzz & sleepy aura
    glowRgb: [186, 148, 56],
    blushRgb: [244, 114, 182],
  },
  dizzy: {
    eyeStyle: "spiral",
    eyeWidth: 1.12,
    eyeHeight: 1.12,
    cornerRadius: 0.5,
    upperLidLeft: 0.0,
    upperLidRight: 0.0,
    lowerLid: 0.0,
    inwardTiltRad: 0.0,
    baseGazeX: 0.0,
    baseGazeY: 0.0,
    pupilScale: 1.0,
    highlightAlpha: 0.2,
    eyeSpacing: 1.06,
    eyeGlowIntensity: 1.1,
    blushAlpha: 0.35,
    blushStripeAlpha: 0.0,
    mouthStyle: "open_o",
    mouthAlpha: 0.75,
    breathSpeedRad: 3.4,
    breathAmpY: 0.022,
    breathAmpScale: 0.016,
    restingOffsetY: 0.01,
    restingScaleX: 1.0,
    restingScaleY: 1.0,
    allowAutoBlink: false,
    allowIdleGaze: false,
    eyeRgb: [243, 213, 128], // warm antique amber-gold dizzy stars
    glowRgb: [212, 175, 55],
    blushRgb: [251, 146, 60],
  },
  surprised: {
    eyeStyle: "capsule",
    eyeWidth: 1.14,
    eyeHeight: 1.28,
    cornerRadius: 0.48,
    upperLidLeft: 0.0,
    upperLidRight: 0.0,
    lowerLid: 0.0,
    inwardTiltRad: 0.0,
    baseGazeX: 0.0,
    baseGazeY: -0.08,
    pupilScale: 0.62, // crisp focused surprised glint/pupil
    highlightAlpha: 1.0,
    eyeSpacing: 1.06,
    eyeGlowIntensity: 1.35,
    blushAlpha: 0.24,
    blushStripeAlpha: 0.0,
    mouthStyle: "open_o",
    mouthAlpha: 0.9,
    breathSpeedRad: 3.2,
    breathAmpY: 0.02,
    breathAmpScale: 0.018,
    restingOffsetY: -0.03,
    restingScaleX: 0.96,
    restingScaleY: 1.05,
    allowAutoBlink: true,
    allowIdleGaze: false,
    eyeRgb: [224, 106, 98], // warm crimson-coral matching cat red velvet collar (surprised !!!)
    glowRgb: [212, 175, 55],
    blushRgb: [251, 113, 133],
  },
  shy: {
    eyeStyle: "capsule",
    eyeWidth: 0.94,
    eyeHeight: 0.88,
    cornerRadius: 0.46,
    upperLidLeft: 0.16,
    upperLidRight: 0.16,
    lowerLid: 0.24,
    inwardTiltRad: 0.16, // adorable bashful inner-upward tilt
    baseGazeX: -0.24,
    baseGazeY: 0.16,
    pupilScale: 1.05,
    highlightAlpha: 0.95,
    eyeSpacing: 0.94,
    eyeGlowIntensity: 1.0,
    blushAlpha: 0.92,
    blushStripeAlpha: 0.85,
    mouthStyle: "shy_w",
    mouthAlpha: 0.85,
    breathSpeedRad: 2.6,
    breathAmpY: 0.02,
    breathAmpScale: 0.018,
    restingOffsetY: 0.015,
    restingScaleX: 0.98,
    restingScaleY: 0.98,
    allowAutoBlink: true,
    allowIdleGaze: false,
    eyeRgb: [232, 148, 156], // soft antique rose
    glowRgb: [212, 175, 55],
    blushRgb: [251, 113, 133],
  },
};

/* --------------------------------------------------------------------------
   Authoritative Action Durations & Parametric Curves (All 6 Actions)
   -------------------------------------------------------------------------- */

export const ACTION_DURATIONS_SEC: Record<Action, number> = {
  none: 0,
  nod: 0.68,
  shake_head: 0.74,
  bounce: 0.78,
  wiggle: 0.86,
  sleep_curl: 1.15,
};

const NEUTRAL_ACTION_TRANSFORM: ActionTransform = {
  offsetX: 0,
  offsetY: 0,
  rotationRad: 0,
  scaleX: 1,
  scaleY: 1,
  headPitchRad: 0,
  headYawRad: 0,
  lidClosureOverride: 0,
};

/**
 * Pure parametric evaluator for all 6 Actions at normalized progress p in [0, 1].
 * Guarantees C0/C1 smooth return to neutral transform at p = 0 and p = 1.
 */
export function evaluateActionTransform(
  action: Action,
  progress: number,
): ActionTransform {
  const p = clamp(progress, 0, 1);
  if (action === "none" || p <= 0 || p >= 1) {
    return { ...NEUTRAL_ACTION_TRANSFORM };
  }

  switch (action) {
    case "nod": {
      // Smooth affirmative dip with soft second micro-nod & cubic settle.
      let dip = 0;
      if (p < 0.42) {
        const u = p / 0.42;
        dip = Math.sin(u * Math.PI);
      } else if (p < 0.78) {
        const u = (p - 0.42) / 0.36;
        dip = 0.55 * Math.sin(u * Math.PI);
      } else {
        const u = (p - 0.78) / 0.22;
        dip = -0.06 * Math.sin(u * Math.PI) * (1 - easeOutCubic(u));
      }
      const offsetY = dip * 0.105;
      const scaleY = 1 - dip * 0.065;
      const scaleX = 1 + dip * 0.045;
      return {
        offsetX: 0,
        offsetY,
        rotationRad: 0,
        scaleX,
        scaleY,
        headPitchRad: dip * 0.34,
        headYawRad: 0,
        lidClosureOverride: 0,
      };
    }

    case "shake_head": {
      // Rapid horizontal damped oscillation with smooth envelope at both ends.
      const envelope =
        Math.sin(Math.min(1, p / 0.14) * (Math.PI / 2)) *
        Math.pow(1 - p, 1.35);
      const wave = Math.sin(p * Math.PI * 5.0);
      const swing = wave * envelope;
      return {
        offsetX: swing * 0.145,
        offsetY: Math.abs(swing) * 0.015,
        rotationRad: swing * 0.12,
        scaleX: 1 - Math.abs(swing) * 0.03,
        scaleY: 1 + Math.abs(swing) * 0.02,
        headPitchRad: 0,
        headYawRad: swing * 0.45,
        lidClosureOverride: 0,
      };
    }

    case "bounce": {
      // Anticipation squash -> joyful parabolic hop -> landing squash -> spring settle.
      let offsetY = 0;
      let scaleX = 1;
      let scaleY = 1;
      let pitch = 0;

      if (p < 0.16) {
        // Anticipation crouch
        const u = easeInOutCubic(p / 0.16);
        offsetY = 0.045 * u;
        scaleX = 1 + 0.09 * u;
        scaleY = 1 - 0.1 * u;
        pitch = 0.1 * u;
      } else if (p < 0.62) {
        // Parabolic upward arc with continuous blend out of crouch
        const u = (p - 0.16) / 0.46;
        const crouchDecay = 1 - easeOutCubic(Math.min(1, u / 0.25));
        const arc = Math.sin(u * Math.PI);
        const launch = Math.sin(Math.min(1, u * 2) * Math.PI);
        offsetY = 0.045 * crouchDecay - arc * 0.22;
        scaleX = 1 + 0.09 * crouchDecay - 0.075 * launch;
        scaleY = 1 - 0.1 * crouchDecay + 0.095 * launch;
        pitch = 0.1 * crouchDecay - 0.22 * arc;
      } else if (p < 0.8) {
        // Landing squash
        const u = (p - 0.62) / 0.18;
        const squash = Math.sin(u * Math.PI);
        offsetY = squash * 0.05;
        scaleX = 1 + squash * 0.1;
        scaleY = 1 - squash * 0.11;
        pitch = 0.08 * squash;
      } else {
        // Gentle elastic rebound settle
        const u = (p - 0.8) / 0.2;
        const settle = Math.sin(u * Math.PI) * (1 - u);
        offsetY = -settle * 0.025;
        scaleX = 1 - settle * 0.025;
        scaleY = 1 + settle * 0.03;
      }

      return {
        offsetX: 0,
        offsetY,
        rotationRad: 0,
        scaleX,
        scaleY,
        headPitchRad: pitch,
        headYawRad: 0,
        lidClosureOverride: 0,
      };
    }

    case "wiggle": {
      // Affectionate nuzzle sway (tilt + soft lateral follow-through + cozy squish).
      const fadeIn = easeOutCubic(Math.min(1, p / 0.18));
      const fadeOut = 1 - easeInOutCubic(Math.max(0, (p - 0.68) / 0.32));
      const env = fadeIn * fadeOut;
      const sway = Math.sin(p * Math.PI * 4.0) * env;
      const squish = Math.sin(p * Math.PI * 2.0) * env;
      return {
        offsetX: sway * 0.075,
        offsetY: Math.abs(sway) * -0.022 + Math.max(0, squish) * 0.015,
        rotationRad: sway * 0.17,
        scaleX: 1 + Math.abs(sway) * 0.045,
        scaleY: 1 - Math.abs(sway) * 0.035,
        headPitchRad: -0.06 * env,
        headYawRad: sway * 0.26,
        lidClosureOverride: 0,
      };
    }

    case "sleep_curl": {
      // Cozy downward tuck + horizontal compress + soft eye closure + smooth settle.
      let curl = 0;
      if (p < 0.32) {
        curl = easeInOutCubic(p / 0.32);
      } else if (p < 0.72) {
        // Cozy tucked hold with gentle exhale pulse
        const u = (p - 0.32) / 0.4;
        curl = 1.0 + 0.06 * Math.sin(u * Math.PI);
      } else {
        const u = (p - 0.72) / 0.28;
        curl = 1 - easeInOutCubic(u);
      }
      return {
        offsetX: 0,
        offsetY: curl * 0.12,
        rotationRad: curl * 0.055,
        scaleX: 1 + curl * 0.11,
        scaleY: 1 - curl * 0.15,
        headPitchRad: curl * 0.36,
        headYawRad: curl * 0.08,
        lidClosureOverride: clamp(curl * 1.15, 0, 1),
      };
    }
  }
}

/* --------------------------------------------------------------------------
   Pure State Machine Types & Step Functions
   -------------------------------------------------------------------------- */

export interface PetAnimationState {
  timeSec: number;
  emotion: Emotion;
  emotionElapsedSec: number;

  activeAction: Action;
  actionElapsedSec: number;
  actionDurationSec: number;

  // Automatic blinking state
  blinkTimerSec: number;
  blinkProgress: number; // < 0 means idle, [0, 1] means blinking
  blinkPendingDouble: boolean;

  // Subtle idle eye-gaze micro-shift state
  gazeTimerSec: number;
  idleGazeTargetX: number;
  idleGazeTargetY: number;

  // Optional external pointer look-at target (clamped to [-1, 1])
  hasLookTarget: boolean;
  lookTargetX: number;
  lookTargetY: number;

  // Smoothed continuous pose channels (frame-rate independent)
  curEyeWidth: number;
  curEyeHeight: number;
  curCornerRadius: number;
  curUpperLidLeft: number;
  curUpperLidRight: number;
  curLowerLid: number;
  curInwardTilt: number;
  curGazeX: number;
  curGazeY: number;
  curPupilScale: number;
  curHighlightAlpha: number;
  curEyeSpacing: number;
  curEyeGlowIntensity: number;

  curBlushAlpha: number;
  curBlushStripeAlpha: number;
  curMouthAlpha: number;

  curRestOffsetY: number;
  curRestScaleX: number;
  curRestScaleY: number;

  curEyeRgb: RgbTuple;
  curGlowRgb: RgbTuple;
  curBlushRgb: RgbTuple;

  // Smoothed effect alphas
  curListeningAlpha: number;
  curThinkingAlpha: number;
  curZzzAlpha: number;
  curDizzyAlpha: number;
  curSurprisedAlpha: number;
  curShyAlpha: number;

  // Continuous phases
  breathPhase: number;
  spiralPhase: number;
  surprisedBurstElapsed: number;

  // Deterministic PRNG state
  prngSeed: number;
}

const BLINK_DURATION_SEC = 0.16;
const MAX_STEP_DT_SEC = 0.1;

function nextBlinkInterval(seed: number, sleepy: boolean): {
  seed: number;
  intervalSec: number;
} {
  const step = nextPrng(seed);
  // 3.0s – 5.2s natural blink interval (slightly slower when sleepy)
  const minSec = sleepy ? 3.8 : 3.0;
  const spanSec = sleepy ? 2.6 : 2.2;
  return { seed: step.seed, intervalSec: minSec + step.value * spanSec };
}

function nextIdleGaze(seed: number): {
  seed: number;
  x: number;
  y: number;
  holdSec: number;
} {
  const s1 = nextPrng(seed);
  const s2 = nextPrng(s1.seed);
  const s3 = nextPrng(s2.seed);

  // 45% chance to return to center gaze for natural resting eye contact
  if (s1.value < 0.45) {
    return {
      seed: s3.seed,
      x: 0,
      y: 0,
      holdSec: 2.0 + s3.value * 2.4,
    };
  }

  return {
    seed: s3.seed,
    x: (s1.value * 2 - 1) * 0.26,
    y: (s2.value * 2 - 1) * 0.16,
    holdSec: 1.8 + s3.value * 2.2,
  };
}

export function createAnimationState(
  initialEmotion: Emotion = "idle",
  seed = 0x517cc1b7,
): PetAnimationState {
  const preset = EMOTION_PRESETS[initialEmotion];
  const firstBlink = nextBlinkInterval(seed, initialEmotion === "sleepy");
  const firstGaze = nextIdleGaze(firstBlink.seed);

  return {
    timeSec: 0,
    emotion: initialEmotion,
    emotionElapsedSec: 0,

    activeAction: "none",
    actionElapsedSec: 0,
    actionDurationSec: 0,

    blinkTimerSec: firstBlink.intervalSec,
    blinkProgress: -1,
    blinkPendingDouble: false,

    gazeTimerSec: firstGaze.holdSec,
    idleGazeTargetX: 0,
    idleGazeTargetY: 0,

    hasLookTarget: false,
    lookTargetX: 0,
    lookTargetY: 0,

    curEyeWidth: preset.eyeWidth,
    curEyeHeight: preset.eyeHeight,
    curCornerRadius: preset.cornerRadius,
    curUpperLidLeft: preset.upperLidLeft,
    curUpperLidRight: preset.upperLidRight,
    curLowerLid: preset.lowerLid,
    curInwardTilt: preset.inwardTiltRad,
    curGazeX: preset.baseGazeX,
    curGazeY: preset.baseGazeY,
    curPupilScale: preset.pupilScale,
    curHighlightAlpha: preset.highlightAlpha,
    curEyeSpacing: preset.eyeSpacing,
    curEyeGlowIntensity: preset.eyeGlowIntensity,

    curBlushAlpha: preset.blushAlpha,
    curBlushStripeAlpha: preset.blushStripeAlpha,
    curMouthAlpha: preset.mouthAlpha,

    curRestOffsetY: preset.restingOffsetY,
    curRestScaleX: preset.restingScaleX,
    curRestScaleY: preset.restingScaleY,

    curEyeRgb: preset.eyeRgb,
    curGlowRgb: preset.glowRgb,
    curBlushRgb: preset.blushRgb,

    curListeningAlpha: initialEmotion === "listening" ? 1 : 0,
    curThinkingAlpha: initialEmotion === "thinking" ? 1 : 0,
    curZzzAlpha: initialEmotion === "sleepy" ? 1 : 0,
    curDizzyAlpha: initialEmotion === "dizzy" ? 1 : 0,
    curSurprisedAlpha: initialEmotion === "surprised" ? 1 : 0,
    curShyAlpha: initialEmotion === "shy" ? 1 : 0,

    breathPhase: 0,
    spiralPhase: 0,
    surprisedBurstElapsed: initialEmotion === "surprised" ? 0 : 1,

    prngSeed: firstGaze.seed,
  };
}

export function setAnimationEmotion(
  state: PetAnimationState,
  emotion: Emotion,
): PetAnimationState {
  if (state.emotion === emotion) {
    return state;
  }
  return {
    ...state,
    emotion,
    emotionElapsedSec: 0,
    surprisedBurstElapsed: emotion === "surprised" ? 0 : state.surprisedBurstElapsed,
  };
}

export function triggerAnimationAction(
  state: PetAnimationState,
  action: Action,
): PetAnimationState {
  if (action === "none") {
    return {
      ...state,
      activeAction: "none",
      actionElapsedSec: 0,
      actionDurationSec: 0,
    };
  }
  return {
    ...state,
    activeAction: action,
    actionElapsedSec: 0,
    actionDurationSec: ACTION_DURATIONS_SEC[action],
  };
}

export function computeRenderFrame(state: PetAnimationState): PetRenderFrame {
  const preset = EMOTION_PRESETS[state.emotion];
  const actionProgress =
    state.activeAction !== "none" && state.actionDurationSec > 0
      ? clamp(state.actionElapsedSec / state.actionDurationSec, 0, 1)
      : 0;
  const actionTx = evaluateActionTransform(state.activeAction, actionProgress);

  // Surprised pop-in impulse on entering surprised
  let surprisedPopScale = 0;
  if (state.emotion === "surprised" && state.surprisedBurstElapsed < 0.35) {
    const u = state.surprisedBurstElapsed / 0.35;
    surprisedPopScale = Math.sin(u * Math.PI) * 0.08 * (1 - u * 0.5);
  }

  // Gentle dizzy continuous sway + shy bashful sway
  const dizzySwayX =
    state.curDizzyAlpha > 0.01
      ? Math.sin(state.timeSec * 4.4) * 0.025 * state.curDizzyAlpha
      : 0;
  const dizzyTilt =
    state.curDizzyAlpha > 0.01
      ? Math.sin(state.timeSec * 3.8) * 0.065 * state.curDizzyAlpha
      : 0;
  const shyTilt =
    state.curShyAlpha > 0.01
      ? Math.sin(state.timeSec * 2.3) * 0.045 * state.curShyAlpha
      : 0;

  // Natural chest-expansion breathing: inhale gently lifts & expands torso
  // slightly in both axes (never squishing Y flat while widening X).
  const breathWave = Math.sin(state.breathPhase);
  const breathInhale = 0.5 + 0.5 * breathWave; // smooth [0, 1] chest rise
  const breathAmp = preset.breathAmpScale * 0.65;
  const breathOffsetY = -breathInhale * preset.breathAmpY * 0.55;
  const breathScaleX = 1 + breathInhale * breathAmp * 0.45;
  const breathScaleY = 1 + breathInhale * breathAmp;

  const body: BodyPose = {
    offsetX: actionTx.offsetX + dizzySwayX,
    offsetY: state.curRestOffsetY + breathOffsetY + actionTx.offsetY,
    rotationRad: actionTx.rotationRad + dizzyTilt + shyTilt,
    scaleX:
      state.curRestScaleX *
      breathScaleX *
      actionTx.scaleX *
      (1 + surprisedPopScale * 0.4),
    scaleY:
      state.curRestScaleY *
      breathScaleY *
      actionTx.scaleY *
      (1 + surprisedPopScale),
    headPitchRad: actionTx.headPitchRad,
    headYawRad: actionTx.headYawRad,
    breathWave,
  };

  // Blink openness curve (0 = fully shut, 1 = open)
  let blinkClose = 0;
  if (state.blinkProgress >= 0 && state.blinkProgress <= 1) {
    const bp = state.blinkProgress;
    if (bp < 0.4) {
      blinkClose = easeOutCubic(bp / 0.4);
    } else if (bp < 0.54) {
      blinkClose = 1;
    } else {
      blinkClose = 1 - easeInOutCubic((bp - 0.54) / 0.46);
    }
  }

  // Combine blink + action lid closure override (e.g. sleep_curl)
  const effectiveLidClosure = clamp(
    Math.max(blinkClose, actionTx.lidClosureOverride),
    0,
    1,
  );

  // In sleepy mode during sleep_curl or deep exhale, gracefully switch to peaceful closed downward arc
  const useSleepArc =
    (state.emotion === "sleepy" && actionTx.lidClosureOverride > 0.55) ||
    (state.activeAction === "sleep_curl" && actionTx.lidClosureOverride > 0.65);

  const eyeStyle: EyeStyle = useSleepArc ? "arc_down" : preset.eyeStyle;

  // Thinking gaze subtle searching drift
  const thinkingDriftX =
    state.curThinkingAlpha > 0.01
      ? Math.sin(state.timeSec * 1.6) * 0.1 * state.curThinkingAlpha
      : 0;
  const thinkingDriftY =
    state.curThinkingAlpha > 0.01
      ? Math.cos(state.timeSec * 1.2) * 0.05 * state.curThinkingAlpha
      : 0;

  // Listening subtle alert pulse on eye glow & height
  const listeningPulse =
    state.curListeningAlpha > 0.01
      ? Math.sin(state.timeSec * 5.2) * 0.06 * state.curListeningAlpha
      : 0;

  const dizzyEyeOffsetY =
    state.curDizzyAlpha > 0.01
      ? Math.sin(state.timeSec * 5.5) * 0.08 * state.curDizzyAlpha
      : 0;

  const openness =
    eyeStyle === "capsule" ? clamp(1 - effectiveLidClosure * 0.94, 0.06, 1) : 1;

  const commonGazeX = clamp(state.curGazeX + thinkingDriftX, -1, 1);
  const commonGazeY = clamp(state.curGazeY + thinkingDriftY, -1, 1);

  const leftEye: EyePose = {
    style: eyeStyle,
    width: state.curEyeWidth,
    height: state.curEyeHeight * (1 + listeningPulse),
    openness,
    cornerRadius: state.curCornerRadius,
    upperLid: clamp(
      Math.max(state.curUpperLidLeft, actionTx.lidClosureOverride * 0.9),
      0,
      1,
    ),
    lowerLid: state.curLowerLid,
    tiltRad: state.curInwardTilt,
    gazeX: commonGazeX,
    gazeY: commonGazeY,
    pupilScale: state.curPupilScale,
    highlightAlpha: state.curHighlightAlpha * openness,
    offsetY: dizzyEyeOffsetY,
    spiralPhaseRad: state.spiralPhase,
  };

  const rightEye: EyePose = {
    style: eyeStyle,
    width: state.curEyeWidth,
    height: state.curEyeHeight * (1 + listeningPulse),
    openness,
    cornerRadius: state.curCornerRadius,
    upperLid: clamp(
      Math.max(state.curUpperLidRight, actionTx.lidClosureOverride * 0.9),
      0,
      1,
    ),
    lowerLid: state.curLowerLid,
    tiltRad: -state.curInwardTilt,
    gazeX: commonGazeX,
    gazeY: commonGazeY,
    pupilScale: state.curPupilScale,
    highlightAlpha: state.curHighlightAlpha * openness,
    offsetY: -dizzyEyeOffsetY,
    spiralPhaseRad: -state.spiralPhase * 1.08,
  };

  const face: FaceExtras = {
    blushAlpha: state.curBlushAlpha,
    blushStripeAlpha: state.curBlushStripeAlpha,
    mouthStyle: preset.mouthStyle,
    mouthAlpha: state.curMouthAlpha,
    eyeSpacing: state.curEyeSpacing,
    eyeGlowIntensity: state.curEyeGlowIntensity + listeningPulse * 2.2,
  };

  const effects: EmotionEffects = {
    listeningAlpha: state.curListeningAlpha,
    listeningPhase: state.timeSec * 4.2,
    thinkingAlpha: state.curThinkingAlpha,
    thinkingPhase: state.timeSec * 2.6,
    zzzAlpha: state.curZzzAlpha,
    zzzPhase: state.timeSec * 0.85,
    dizzyAlpha: state.curDizzyAlpha,
    dizzyPhase: state.timeSec * 3.1,
    surprisedAlpha: state.curSurprisedAlpha,
    surprisedBurst: clamp(state.surprisedBurstElapsed / 0.45, 0, 1),
  };

  const palette: EmotionPalette = {
    eyeRgb: state.curEyeRgb,
    glowRgb: state.curGlowRgb,
    blushRgb: state.curBlushRgb,
  };

  return {
    emotion: state.emotion,
    activeAction: state.activeAction,
    actionProgress,
    timeSec: state.timeSec,
    body,
    leftEye,
    rightEye,
    face,
    effects,
    palette,
  };
}

/**
 * Pure time-step transition function.
 * Advances clocks, action easing, auto-blinking, idle gaze micro-shifts, and
 * frame-rate independent parameter smoothing, returning the next immutable state
 * and its ready-to-render frame snapshot.
 */
export function stepAnimationState(
  prev: PetAnimationState,
  rawDtSec: number,
): { state: PetAnimationState; frame: PetRenderFrame } {
  const dt = Number.isFinite(rawDtSec)
    ? clamp(rawDtSec, 0, MAX_STEP_DT_SEC)
    : 0;
  const preset = EMOTION_PRESETS[prev.emotion];

  const timeSec = prev.timeSec + dt;
  const emotionElapsedSec = prev.emotionElapsedSec + dt;
  let prngSeed = prev.prngSeed;

  // 1. Advance active one-shot action and settle cleanly back to "none"
  let activeAction = prev.activeAction;
  let actionElapsedSec = prev.actionElapsedSec;
  let actionDurationSec = prev.actionDurationSec;

  if (activeAction !== "none") {
    actionElapsedSec += dt;
    if (actionDurationSec <= 0 || actionElapsedSec >= actionDurationSec) {
      activeAction = "none";
      actionElapsedSec = 0;
      actionDurationSec = 0;
    }
  }

  // 2. Advance automatic blink timer (3–5s natural cadence with occasional double-blink)
  let blinkTimerSec = prev.blinkTimerSec;
  let blinkProgress = prev.blinkProgress;
  let blinkPendingDouble = prev.blinkPendingDouble;

  if (blinkProgress >= 0) {
    blinkProgress += dt / BLINK_DURATION_SEC;
    if (blinkProgress >= 1) {
      blinkProgress = -1;
      if (blinkPendingDouble) {
        blinkPendingDouble = false;
        blinkTimerSec = 0.14;
      } else {
        const nextBlink = nextBlinkInterval(prngSeed, prev.emotion === "sleepy");
        prngSeed = nextBlink.seed;
        blinkTimerSec = nextBlink.intervalSec;
      }
    }
  } else if (preset.allowAutoBlink) {
    blinkTimerSec -= dt;
    if (blinkTimerSec <= 0) {
      blinkProgress = 0;
      // ~18% chance of a natural quick double blink when awake
      if (prev.emotion !== "sleepy") {
        const roll = nextPrng(prngSeed);
        prngSeed = roll.seed;
        blinkPendingDouble = roll.value < 0.18;
      }
    }
  }

  // 3. Advance subtle idle eye-gaze micro-shifts
  let gazeTimerSec = prev.gazeTimerSec;
  let idleGazeTargetX = prev.idleGazeTargetX;
  let idleGazeTargetY = prev.idleGazeTargetY;

  if (preset.allowIdleGaze) {
    gazeTimerSec -= dt;
    if (gazeTimerSec <= 0) {
      const nextGaze = nextIdleGaze(prngSeed);
      prngSeed = nextGaze.seed;
      idleGazeTargetX = nextGaze.x;
      idleGazeTargetY = nextGaze.y;
      gazeTimerSec = nextGaze.holdSec;
    }
  } else {
    idleGazeTargetX = 0;
    idleGazeTargetY = 0;
  }

  // Combine preset base gaze + idle micro-shift + subtle external pointer look-at
  const lookWeight = preset.allowIdleGaze ? 0.34 : 0.14;
  const targetGazeX = clamp(
    preset.baseGazeX +
      (prev.hasLookTarget ? prev.lookTargetX * lookWeight : idleGazeTargetX),
    -1,
    1,
  );
  const targetGazeY = clamp(
    preset.baseGazeY +
      (prev.hasLookTarget ? prev.lookTargetY * lookWeight : idleGazeTargetY),
    -1,
    1,
  );

  // 4. Frame-rate independent exponential smoothing
  const fastAlpha = expSmoothingFactor(11.0, dt);
  const medAlpha = expSmoothingFactor(7.5, dt);
  const gazeAlpha = expSmoothingFactor(6.0, dt);
  const colorAlpha = expSmoothingFactor(6.5, dt);

  const nextState: PetAnimationState = {
    ...prev,
    timeSec,
    emotionElapsedSec,
    activeAction,
    actionElapsedSec,
    actionDurationSec,
    blinkTimerSec,
    blinkProgress,
    blinkPendingDouble,
    gazeTimerSec,
    idleGazeTargetX,
    idleGazeTargetY,
    prngSeed,

    curEyeWidth: lerp(prev.curEyeWidth, preset.eyeWidth, fastAlpha),
    curEyeHeight: lerp(prev.curEyeHeight, preset.eyeHeight, fastAlpha),
    curCornerRadius: lerp(prev.curCornerRadius, preset.cornerRadius, fastAlpha),
    curUpperLidLeft: lerp(prev.curUpperLidLeft, preset.upperLidLeft, fastAlpha),
    curUpperLidRight: lerp(prev.curUpperLidRight, preset.upperLidRight, fastAlpha),
    curLowerLid: lerp(prev.curLowerLid, preset.lowerLid, fastAlpha),
    curInwardTilt: lerp(prev.curInwardTilt, preset.inwardTiltRad, fastAlpha),
    curGazeX: lerp(prev.curGazeX, targetGazeX, gazeAlpha),
    curGazeY: lerp(prev.curGazeY, targetGazeY, gazeAlpha),
    curPupilScale: lerp(prev.curPupilScale, preset.pupilScale, fastAlpha),
    curHighlightAlpha: lerp(
      prev.curHighlightAlpha,
      preset.highlightAlpha,
      medAlpha,
    ),
    curEyeSpacing: lerp(prev.curEyeSpacing, preset.eyeSpacing, medAlpha),
    curEyeGlowIntensity: lerp(
      prev.curEyeGlowIntensity,
      preset.eyeGlowIntensity,
      medAlpha,
    ),

    curBlushAlpha: lerp(prev.curBlushAlpha, preset.blushAlpha, medAlpha),
    curBlushStripeAlpha: lerp(
      prev.curBlushStripeAlpha,
      preset.blushStripeAlpha,
      medAlpha,
    ),
    curMouthAlpha: lerp(prev.curMouthAlpha, preset.mouthAlpha, fastAlpha),

    curRestOffsetY: lerp(prev.curRestOffsetY, preset.restingOffsetY, medAlpha),
    curRestScaleX: lerp(prev.curRestScaleX, preset.restingScaleX, medAlpha),
    curRestScaleY: lerp(prev.curRestScaleY, preset.restingScaleY, medAlpha),

    curEyeRgb: lerpRgb(prev.curEyeRgb, preset.eyeRgb, colorAlpha),
    curGlowRgb: lerpRgb(prev.curGlowRgb, preset.glowRgb, colorAlpha),
    curBlushRgb: lerpRgb(prev.curBlushRgb, preset.blushRgb, colorAlpha),

    curListeningAlpha: lerp(
      prev.curListeningAlpha,
      prev.emotion === "listening" ? 1 : 0,
      medAlpha,
    ),
    curThinkingAlpha: lerp(
      prev.curThinkingAlpha,
      prev.emotion === "thinking" ? 1 : 0,
      medAlpha,
    ),
    curZzzAlpha: lerp(
      prev.curZzzAlpha,
      prev.emotion === "sleepy" ? 1 : 0,
      medAlpha,
    ),
    curDizzyAlpha: lerp(
      prev.curDizzyAlpha,
      prev.emotion === "dizzy" ? 1 : 0,
      fastAlpha,
    ),
    curSurprisedAlpha: lerp(
      prev.curSurprisedAlpha,
      prev.emotion === "surprised" ? 1 : 0,
      fastAlpha,
    ),
    curShyAlpha: lerp(
      prev.curShyAlpha,
      prev.emotion === "shy" ? 1 : 0,
      medAlpha,
    ),

    breathPhase: (prev.breathPhase + dt * preset.breathSpeedRad) % (Math.PI * 2),
    spiralPhase: (prev.spiralPhase + dt * 7.2) % (Math.PI * 2),
    surprisedBurstElapsed: Math.min(2, prev.surprisedBurstElapsed + dt),
  };

  return {
    state: nextState,
    frame: computeRenderFrame(nextState),
  };
}

/* --------------------------------------------------------------------------
   Stateful Convenience Controller (Wraps Pure State Machine)
   -------------------------------------------------------------------------- */

export class PetAnimationController {
  private state: PetAnimationState;
  private lastFrame: PetRenderFrame;

  constructor(initialEmotion: Emotion = "idle", seed?: number) {
    this.state = createAnimationState(initialEmotion, seed);
    this.lastFrame = computeRenderFrame(this.state);
  }

  public setEmotion(emotion: Emotion): void {
    this.state = setAnimationEmotion(this.state, emotion);
  }

  public triggerAction(action: Action): void {
    this.state = triggerAnimationAction(this.state, action);
  }

  public setLookTarget(normalizedX: number, normalizedY: number): void {
    this.state = {
      ...this.state,
      hasLookTarget: true,
      lookTargetX: clamp(normalizedX, -1, 1),
      lookTargetY: clamp(normalizedY, -1, 1),
    };
  }

  public clearLookTarget(): void {
    if (!this.state.hasLookTarget) return;
    this.state = {
      ...this.state,
      hasLookTarget: false,
      lookTargetX: 0,
      lookTargetY: 0,
    };
  }

  public triggerManualBlink(): void {
    if (this.state.blinkProgress < 0) {
      this.state = {
        ...this.state,
        blinkProgress: 0,
        blinkPendingDouble: false,
      };
    }
  }

  public step(dtSec: number): PetRenderFrame {
    const result = stepAnimationState(this.state, dtSec);
    this.state = result.state;
    this.lastFrame = result.frame;
    return result.frame;
  }

  public getState(): Readonly<PetAnimationState> {
    return this.state;
  }

  public getCurrentFrame(): PetRenderFrame {
    return this.lastFrame;
  }

  public reset(emotion: Emotion = "idle"): void {
    this.state = createAnimationState(emotion, this.state.prngSeed);
    this.lastFrame = computeRenderFrame(this.state);
  }
}
