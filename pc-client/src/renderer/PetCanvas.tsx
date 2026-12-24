/**
 * AI Desktop Pet — High-DPI HTML5 Canvas Renderer
 *
 * Implements the PC digital-twin pet visual body (architecture.md §2.2,
 * roadmap.md §2.3 Wave 2 `p0-pc-renderer`):
 * - 60fps requestAnimationFrame loop driving the pure ESP32-portable
 *   `PetAnimationController` from `./animations.ts`.
 * - Fully transparent Canvas background with high-DPI scaling.
 * - Charming minimalist companion silhouette + glossy OLED visor +
 *   expressive glowing vector eyes (all 8 Emotions & 6 Actions) +
 *   cheek blush, micro-effects, streaming pulse, connection cue, and DND badge.
 * - Accurate silhouette hit-testing for click-through coordination
 *   (`onHoverCharacterChange`), head pat (`onPetHead(0.7)`), window drag
 *   (`onDragStart`), and right-click context menu (`onContextMenu`).
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import type { Action, Emotion } from "../types/protocol";
import {
  PetAnimationController,
  clamp,
  rgbToCss,
  type EyePose,
  type PetRenderFrame,
  type RgbTuple,
} from "./animations";
import {
  TAIL_PIVOT_NORM,
  WALK_RIG_SOCKETS,
  getCowCatDeepSleepSprite,
  getCowCatDragSprite,
  getCowCatMicroPoseSprite,
  getCowCatPeekSprite,
  getCowCatPerchSprite,
  getCowCatYawnMouthSprite,
  getCowCatGrumpySprite,
  getCowCatStudySprite,
  getCowCatDrinkSprite,
  getCowCatSleepTransitionSprite,
  getCowCatSprite,
  getCowCatTailSprite,
  getCowCatTopPeekSprite,
  getCowCatWalkRigSprites,
  preloadCowCatSprites,
  type DeepSleepPose,
  type DragPose,
  type PeekPose,
} from "./petSprites";
import {
  drawPaperDollCostume,
  syncPaperDollAccessoryCache,
  type HeadSocketTransform,
  type PaperDollPoseMode,
  type PerchTailSocketTransform,
} from "./paperDollRig";
import type { PetCostumeSettings } from "../ws/localBrain";

export const DEFAULT_PET_CANVAS_WIDTH = 192;
export const DEFAULT_PET_CANVAS_HEIGHT = 176;
/** Deterministic default pet_head intensity (protocol.md §3.4 & §6.2 -> happy). */
export const DEFAULT_PET_HEAD_INTENSITY = 0.7;

const DRAG_THRESHOLD_PX = 5;
const MAX_DPR = 3;
const PAT_RIPPLE_DURATION_SEC = 0.48;

export type PetBodyZone =
  | "head"
  | "ears"
  | "eye_left"
  | "eye_right"
  | "nose"
  | "mouth"
  | "chin"
  | "chest"
  | "back"
  | "belly"
  | "paws"
  | "hind_paws"
  | "bell"
  | "tail";

export interface PetEdgePeekState {
  side: "left" | "right" | "bottom" | "top" | "bottom_peek";
  pose: PeekPose;
}

export interface PetCanvasProps {
  /** Authoritative pet emotion from `pet-core` (`intent` / `state_sync`). */
  emotion: Emotion;
  /** Latest one-shot abstract action from `pet-core`. */
  action: Action;
  /** Monotonic trigger counter incremented each time an action should fire. */
  actionTriggerKey: number;
  /** Displays a subtle Do-Not-Disturb crescent badge when true. */
  dndMode?: boolean;
  /** Subtle connection health cue on the companion antenna crest (defaults to true). */
  connected?: boolean;
  /** Subtle pulsing activity aura / equalizer cue while L2 is streaming. */
  isStreaming?: boolean;
  /** True while the user is actively dragging/lifting the pet window. */
  isDragging?: boolean;
  /** Context-aware pose shown while dragging (`scruff`, `flail`, or `pout`). */
  dragPose?: DragPose;
  /** Active screen/window side-edge peek state (`left`/`right` + `normal`/`timid`). */
  edgePeek?: PetEdgePeekState | null;
  /** Active 2D layered costume accessories (NOVA 沉浸剧场). */
  costume?: PetCostumeSettings;
  /** True while the pet is autonomously strolling across the desktop (Phase 2). */
  isWalking?: boolean;
  /** True while the pet is sprinting/bounding (escape flee or fast teaser chase) vs calm 4-beat stroll. */
  isRunning?: boolean;
  /** True while the pet is cozily perched on top of an application window (Phase 4). */
  isPerched?: boolean;
  /** Two-stage sleep state: `"drowsy"` (sitting nodding off) -> `"deep"` (lying asleep). */
  sleepStage?: "awake" | "drowsy" | "deep";
  /** Multi-beat Moon-mode sleep/wake transition phase. */
  sleepPhase?: "none" | "closing_eyes" | "undressing" | "settling" | "waking_up";
  /** Selected lying deep-sleep pose (`"curl"` or `"loaf"`). */
  deepSleepPose?: DeepSleepPose;
  /** Relaxed awake desktop idle posture (`"sit"` or `"crouch"`). */
  idlePosture?: "sit" | "crouch";
  /** True while performing a gentle modular open-mouth yawn (works on sitting, crouch & perch). */
  isYawning?: boolean;
  /** True while calmly resting closed eyes (perch sun-nap or upside-down doze). */
  isRestingEyes?: boolean;
  /** Horizontal facing direction (`1` = default right, `-1` = mirrored left). */
  facingDir?: -1 | 1;
  /** Continuous walk gait phase in radians (Phase 2 + Phase 3). */
  walkPhaseRad?: number;
  /** Walk leg cadence in rad/s (default 6.0 for calm stroll, ~8.6 for escape sprint). */
  walkCadence?: number;
  /** True while Cat Teaser Wand (逗猫棒) chase mode is active. */
  isFishTeaseMode?: boolean;
  /** Monotonic counter incremented when user feeds the pet a fish treat. */
  feedTriggerKey?: number;
  /** Monotonic counter incremented on repeated tail pokes to trigger the grumpy floor-thump animation. */
  tailThumpTriggerKey?: number;
  /** Monotonic counter incremented on repeated face (eye/nose/mouth) pokes for a brief grumpy pout (no tail thump). */
  grumpyPoutTriggerKey?: number;
  /** True while the cat is in a sustained mild sulking mood (keeps grumpy.webp until coaxed or timed out). */
  isSulking?: boolean;
  /** True while the cat is in Focus Study DND mode (glasses + open book, calm & quiet). */
  isFocusStudy?: boolean;
  /** Monotonic counter incremented on 30-min silent study milestones to float subtle golden sparkles. */
  studyMilestoneTriggerKey?: number;
  /** True while the cat is playing the periodic 2-frame goblet drinking-water idle animation. */
  isDrinking?: boolean;
  /** Logical CSS width in pixels (defaults to 220). */
  width?: number;
  /** Logical CSS height in pixels (defaults to 200). */
  height?: number;
  /** Optional extra CSS class name on wrapper. */
  className?: string;
  /** Invoked with intensity 0.7 when clicking the pet head without dragging. */
  onPetHead?: (intensity: number) => void;
  /** Invoked when clicking any body zone (head / bell / belly / tail). */
  onTouchZone?: (zone: PetBodyZone, isDoubleTap: boolean) => void;
  /** Invoked when gently rubbing back and forth across the pet's head. */
  onRubHead?: () => void;
  /** Invoked when pointer-down on the character moves past the drag threshold. */
  onDragStart?: (zone: PetBodyZone | null) => void;
  /** Invoked on right-click with viewport coordinates `{ x, y }`. */
  onContextMenu?: (pos: { x: number; y: number }) => void;
  /** Invoked whenever pointer enters or leaves the character silhouette. */
  onHoverCharacterChange?: (overCharacter: boolean) => void;
}

export interface PetHitTestResult {
  overCharacter: boolean;
  inHeadRegion: boolean;
  zone: PetBodyZone | null;
}

interface PetGeometry {
  unit: number;
  cx: number;
  cy: number;
  bodyW: number;
  bodyH: number;
  bodyR: number;
  visorW: number;
  visorH: number;
  visorR: number;
  earW: number;
  earH: number;
  earOffsetX: number;
  antennaStemH: number;
  antennaOrbR: number;
  collarW: number;
  collarH: number;
  collarY: number;
  dndCenterX: number;
  dndCenterY: number;
  dndW: number;
  dndH: number;
}

interface PointerTrackState {
  pointerId: number;
  startX: number;
  startY: number;
  inHeadRegion: boolean;
  zone: PetBodyZone | null;
  dragStarted: boolean;
}

interface PatRipple {
  x: number;
  y: number;
  ageSec: number;
}

interface FloatingParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  symbol: string;
  color: string;
  size: number;
  ageSec: number;
  maxAgeSec: number;
}

const EMOTION_ARIA_LABELS: Record<Emotion, string> = {
  idle: "待机",
  happy: "开心",
  listening: "倾听中",
  thinking: "思考中",
  sleepy: "困倦",
  dizzy: "眩晕",
  surprised: "惊讶",
  shy: "害羞",
};

function computePetGeometry(width: number, height: number): PetGeometry {
  const unit = Math.min(width, height);
  const cx = width * 0.5;
  const cy = height * 0.54;
  const bodyW = unit * 0.58;
  const bodyH = unit * 0.47;
  const bodyR = bodyH * 0.42;
  const visorW = bodyW * 0.82;
  const visorH = bodyH * 0.69;
  const visorR = visorH * 0.34;
  const earW = bodyW * 0.088;
  const earH = bodyH * 0.35;
  const earOffsetX = bodyW * 0.5 + earW * 0.32;
  const antennaStemH = unit * 0.095;
  const antennaOrbR = unit * 0.032;
  const collarW = bodyW * 0.44;
  const collarH = bodyH * 0.135;
  const collarY = bodyH * 0.5 + collarH * 0.52;
  const dndW = unit * 0.23;
  const dndH = unit * 0.105;
  const dndCenterX = bodyW * 0.38;
  const dndCenterY = -bodyH * 0.49;

  return {
    unit,
    cx,
    cy,
    bodyW,
    bodyH,
    bodyR,
    visorW,
    visorH,
    visorR,
    earW,
    earH,
    earOffsetX,
    antennaStemH,
    antennaOrbR,
    collarW,
    collarH,
    collarY,
    dndCenterX,
    dndCenterY,
    dndW,
    dndH,
  };
}

/** Exact signed-distance check for a centered rounded rectangle. */
function isPointInRoundedRect(
  px: number,
  py: number,
  halfW: number,
  halfH: number,
  radius: number,
): boolean {
  const r = Math.min(radius, halfW, halfH);
  const qx = Math.abs(px) - (halfW - r);
  const qy = Math.abs(py) - (halfH - r);
  if (qx <= 0 && qy <= 0) {
    return true;
  }
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return ox * ox + oy * oy <= r * r;
}

/**
 * Pure hit-test against the live transformed companion silhouette.
 * Transparent margin outside the character returns `overCharacter: false`
 * so the host overlay can enable OS click-through.
 */
export function hitTestPetCharacter(
  x: number,
  y: number,
  width: number,
  height: number,
  frame: PetRenderFrame,
  dndMode = false,
  facingDir: -1 | 1 = 1,
  isPerchPose = false,
): PetHitTestResult {
  const g = computePetGeometry(width, height);
  const { body } = frame;

  // Inverse of draw transform: translate -> rotate -> scale
  const tx = g.cx + body.offsetX * g.bodyW;
  const ty = g.cy + body.offsetY * g.bodyH;
  const dx = x - tx;
  const dy = y - ty;

  const cos = Math.cos(-body.rotationRad);
  const sin = Math.sin(-body.rotationRad);
  const rx = dx * cos - dy * sin;
  const ry = dx * sin + dy * cos;

  const safeScaleX = Math.abs(body.scaleX) > 1e-4 ? body.scaleX : 1;
  const safeScaleY = Math.abs(body.scaleY) > 1e-4 ? body.scaleY : 1;
  const lx = rx / safeScaleX;
  const ly = ry / safeScaleY;

  const pad = 4;

  // 1. Main companion head capsule
  const inHeadBody = isPointInRoundedRect(
    lx,
    ly,
    g.bodyW * 0.5 + pad,
    g.bodyH * 0.5 + pad,
    g.bodyR + pad * 0.5,
  );

  // 2. Side ear nubs
  const inEars =
    isPointInRoundedRect(
      Math.abs(lx) - g.earOffsetX,
      ly,
      g.earW * 0.5 + pad * 0.75,
      g.earH * 0.5 + pad * 0.75,
      g.earW * 0.5,
    );

  // 3. Top antenna orb & stem
  const orbY = -g.bodyH * 0.5 - g.antennaStemH;
  const orbDistSq = lx * lx + (ly - orbY) * (ly - orbY);
  const inAntenna =
    orbDistSq <= Math.pow(g.antennaOrbR + pad + 2, 2) ||
    (Math.abs(lx) <= pad + 3 && ly <= -g.bodyH * 0.48 && ly >= orbY);

  // 4. Lower floating collar/base pad
  const inCollar = isPointInRoundedRect(
    lx,
    ly - g.collarY,
    g.collarW * 0.5 + pad,
    g.collarH * 0.5 + pad,
    g.collarH * 0.5,
  );

  // 5. Optional DND badge pill
  const inDndBadge =
    dndMode &&
    isPointInRoundedRect(
      lx - g.dndCenterX,
      ly - g.dndCenterY,
      g.dndW * 0.5 + 2,
      g.dndH * 0.5 + 2,
      g.dndH * 0.5,
    );

  const inHeadRegion = inHeadBody || inEars || inAntenna;

  // Extended sprite hit bounds (head, golden bell, curled tail, belly)
  const spriteHalf = g.unit * (isPerchPose ? 0.47 : 0.43);
  const inSpriteBounds =
    Math.abs(lx) <= spriteHalf &&
    ly >= -spriteHalf * 0.96 &&
    ly <= spriteHalf * 0.96;

  let zone: PetBodyZone | null = null;
  if (inSpriteBounds || inHeadRegion || inCollar) {
    if (isPerchPose) {
      // Dedicated normalized coordinates matching perch.webp (drawn at 1.03 * g.unit)
      const perchSpriteSize = g.unit * 1.03;
      const pnx = (lx * facingDir) / perchSpriteSize + 0.5;
      const pny = ly / perchSpriteSize + 0.49;

      if (pnx >= 0.64 && pnx <= 0.79 && pny >= 0.72 && pny <= 0.82) {
        zone = "hind_paws";
      } else if ((pnx >= 0.80 && pny >= 0.62) || (pnx >= 0.68 && pny >= 0.80)) {
        zone = "tail";
      } else if (pnx >= 0.14 && pnx <= 0.54 && pny >= 0.72) {
        zone = "paws";
      } else if (pnx >= 0.28 && pnx <= 0.39 && pny >= 0.60 && pny <= 0.70) {
        zone = "bell";
      } else if (pnx >= 0.18 && pnx <= 0.48 && pny >= 0.60 && pny <= 0.71) {
        zone = "chest";
      } else if (pnx >= 0.24 && pnx <= 0.44 && pny >= 0.53 && pny < 0.60) {
        zone = "chin";
      } else if (pnx >= 0.54 && pny >= 0.44) {
        // Perched back/spine/flank: gentle back-rub purr + happy tail wag (never angry tail-pinch!)
        zone = "back";
      } else if (
        pny >= 0.14 &&
        pny <= 0.34 &&
        ((pnx >= 0.10 && pnx <= 0.25) || (pnx >= 0.43 && pnx <= 0.57))
      ) {
        zone = "ears";
      } else if (Math.hypot((pnx - 0.245) / 0.08, (pny - 0.435) / 0.075) <= 1.0) {
        zone = "eye_left";
      } else if (Math.hypot((pnx - 0.435) / 0.08, (pny - 0.435) / 0.075) <= 1.0) {
        zone = "eye_right";
      } else if (Math.hypot((pnx - 0.335) / 0.05, (pny - 0.485) / 0.045) <= 1.0) {
        zone = "nose";
      } else if (
        (pny >= 0.45 && pny <= 0.56 && ((pnx >= 0.04 && pnx <= 0.24) || (pnx >= 0.44 && pnx <= 0.61))) ||
        (Math.abs(pnx - 0.335) <= 0.09 && pny >= 0.49 && pny < 0.53)
      ) {
        zone = "mouth";
      } else {
        zone = "head";
      }
    } else {
      const sittingSpriteSize = g.unit * 0.8;
      const snx = (lx * facingDir) / sittingSpriteSize + 0.5;
      const sny = ly / sittingSpriteSize + 0.49;

      if (snx >= 0.43 && snx <= 0.53 && sny >= 0.59 && sny <= 0.69) {
        zone = "bell";
      } else if (snx >= 0.29 && snx <= 0.67 && sny >= 0.59 && sny <= 0.72) {
        zone = "chest";
      } else if (snx >= 0.37 && snx <= 0.60 && sny >= 0.51 && sny < 0.59) {
        zone = "chin";
      } else if (ly >= g.unit * 0.24 && Math.abs(lx) <= g.unit * 0.125) {
        zone = "paws";
      } else if (lx * facingDir >= g.unit * 0.21 && ly >= g.unit * 0.02) {
        zone = "tail";
      } else if (ly >= g.unit * 0.215 && Math.abs(lx) <= g.unit * 0.22) {
        zone = "hind_paws";
      } else if (ly >= g.unit * 0.11) {
        zone = "belly";
      } else if (
        ly <= -g.unit * 0.18 &&
        Math.abs(lx) >= g.unit * 0.09 &&
        Math.abs(lx) <= spriteHalf * 0.94
      ) {
        zone = "ears";
      } else if (Math.hypot((snx - 0.355) / 0.085, (sny - 0.365) / 0.075) <= 1.0) {
        zone = "eye_left";
      } else if (Math.hypot((snx - 0.598) / 0.085, (sny - 0.365) / 0.075) <= 1.0) {
        zone = "eye_right";
      } else if (Math.hypot((snx - 0.478) / 0.052, (sny - 0.425) / 0.045) <= 1.0) {
        zone = "nose";
      } else if (
        (sny >= 0.42 && sny <= 0.52 && ((snx >= 0.14 && snx <= 0.37) || (snx >= 0.60 && snx <= 0.84))) ||
        (Math.abs(snx - 0.478) <= 0.105 && sny >= 0.445 && sny < 0.51)
      ) {
        zone = "mouth";
      } else {
        zone = "head";
      }
    }
  }

  const overCharacter = inHeadRegion || inCollar || inDndBadge || inSpriteBounds;

  return {
    overCharacter,
    inHeadRegion: inHeadRegion || zone === "head" || zone === "ears",
    zone,
  };
}

/* --------------------------------------------------------------------------
   Canvas 2D Drawing Primitives (Cross-WebView & jsdom Safe)
   -------------------------------------------------------------------------- */

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): void {
  const r = clamp(radius, 0, Math.min(w, h) * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function brightenRgb(rgb: RgbTuple, amount: number): RgbTuple {
  return [
    rgb[0] + (255 - rgb[0]) * amount,
    rgb[1] + (255 - rgb[1]) * amount,
    rgb[2] + (255 - rgb[2]) * amount,
  ];
}

function drawEye(
  ctx: CanvasRenderingContext2D,
  eye: EyePose,
  centerX: number,
  centerY: number,
  baseW: number,
  baseH: number,
  eyeRgb: RgbTuple,
  glowRgb: RgbTuple,
  glowIntensity: number,
): void {
  const gazeShiftX = eye.gazeX * baseW * 0.28;
  const gazeShiftY = eye.gazeY * baseH * 0.18 + eye.offsetY * baseH;

  ctx.save();
  ctx.translate(centerX + gazeShiftX, centerY + gazeShiftY);
  ctx.rotate(eye.tiltRad);

  const w = Math.max(4, baseW * eye.width);
  const fullH = Math.max(4, baseH * eye.height);
  const h = Math.max(2.5, fullH * eye.openness);
  const glowBlur = Math.max(0, 12 * glowIntensity);

  ctx.shadowColor = rgbToCss(glowRgb, clamp(0.65 * glowIntensity, 0, 0.95));
  ctx.shadowBlur = glowBlur;

  if (eye.style === "capsule") {
    const r = Math.min(w, h) * clamp(eye.cornerRadius, 0, 0.5);
    const brightCore = brightenRgb(eyeRgb, 0.45);
    const eyeGrad = ctx.createRadialGradient(
      -w * 0.12,
      -h * 0.18,
      Math.min(w, h) * 0.08,
      0,
      0,
      Math.max(w, h) * 0.72,
    );
    eyeGrad.addColorStop(0, rgbToCss(brightCore, 1));
    eyeGrad.addColorStop(0.55, rgbToCss(eyeRgb, 0.98));
    eyeGrad.addColorStop(1, rgbToCss(glowRgb, 0.92));

    traceRoundedRect(ctx, -w * 0.5, -h * 0.5, w, h, r);
    ctx.fillStyle = eyeGrad;
    ctx.fill();

    // Subtle crisp inner focus ring for surprised (pupilScale < 0.75)
    if (eye.pupilScale < 0.75 && eye.openness > 0.5) {
      ctx.save();
      ctx.shadowBlur = 0;
      const focusR = Math.min(w, h) * 0.24 * eye.pupilScale;
      ctx.beginPath();
      ctx.arc(eye.gazeX * w * 0.08, eye.gazeY * h * 0.08, focusR, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
      ctx.fill();
      ctx.restore();
    }

    // Specular catchlight highlights
    if (eye.highlightAlpha > 0.04 && eye.openness > 0.28) {
      ctx.save();
      ctx.shadowBlur = 0;
      const glintR = Math.min(w, h) * 0.15 * clamp(eye.pupilScale, 0.55, 1.2);
      const gx = -w * 0.16 + eye.gazeX * w * 0.08;
      const gy = -h * 0.2 + eye.gazeY * h * 0.06;
      ctx.beginPath();
      ctx.arc(gx, gy, Math.max(1.2, glintR), 0, Math.PI * 2);
      ctx.fillStyle = `rgba(255, 255, 255, ${(eye.highlightAlpha * 0.85).toFixed(3)})`;
      ctx.fill();

      if (eye.openness > 0.55) {
        ctx.beginPath();
        ctx.arc(
          gx + glintR * 1.45,
          gy + glintR * 1.55,
          Math.max(0.8, glintR * 0.45),
          0,
          Math.PI * 2,
        );
        ctx.fillStyle = `rgba(255, 255, 255, ${(eye.highlightAlpha * 0.55).toFixed(3)})`;
        ctx.fill();
      }
      ctx.restore();
    }

    // Upper & lower eyelid occlusion masks (matched to cow-cat creamy-white fur)
    if (eye.upperLid > 0.01) {
      ctx.save();
      ctx.shadowBlur = 0;
      const lidH = h * clamp(eye.upperLid, 0, 1) + 2;
      ctx.fillStyle = "#f8fafc";
      ctx.fillRect(-w * 0.58, -h * 0.54, w * 1.16, lidH);

      // Soft eyelid crease line
      const lidEdgeY = -h * 0.54 + lidH;
      if (eye.upperLid < 0.95) {
        ctx.beginPath();
        ctx.moveTo(-w * 0.48, lidEdgeY);
        ctx.lineTo(w * 0.48, lidEdgeY);
        ctx.strokeStyle = rgbToCss(eyeRgb, 0.72);
        ctx.lineWidth = 1.6;
        ctx.lineCap = "round";
        ctx.stroke();
      }
      ctx.restore();
    }

    if (eye.lowerLid > 0.01) {
      ctx.save();
      ctx.shadowBlur = 0;
      const lidH = h * clamp(eye.lowerLid, 0, 1) + 2;
      ctx.fillStyle = "#f8fafc";
      ctx.beginPath();
      ctx.ellipse(
        0,
        h * 0.54,
        w * 0.62,
        Math.max(2, lidH * 0.95),
        0,
        Math.PI,
        Math.PI * 2,
      );
      ctx.fill();
      ctx.restore();
    }
  } else if (eye.style === "arc_up") {
    // Joyful upward smiling crescent eye
    const halfSpan = w * 0.54;
    const archH = fullH * 0.34;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    ctx.beginPath();
    ctx.moveTo(-halfSpan, archH * 0.35);
    ctx.quadraticCurveTo(0, -archH * 0.95, halfSpan, archH * 0.35);
    ctx.strokeStyle = rgbToCss(eyeRgb, 1);
    ctx.lineWidth = Math.max(3.2, w * 0.22);
    ctx.stroke();

    // Inner bright core highlight
    ctx.shadowBlur = 0;
    ctx.beginPath();
    ctx.moveTo(-halfSpan * 0.85, archH * 0.24);
    ctx.quadraticCurveTo(0, -archH * 0.82, halfSpan * 0.85, archH * 0.24);
    ctx.strokeStyle = rgbToCss(brightenRgb(eyeRgb, 0.55), 0.85);
    ctx.lineWidth = Math.max(1.4, w * 0.085);
    ctx.stroke();
  } else if (eye.style === "arc_down") {
    // Peaceful closed sleeping downward curve
    const halfSpan = w * 0.5;
    const dipH = fullH * 0.24;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(-halfSpan, -dipH * 0.2);
    ctx.quadraticCurveTo(0, dipH * 0.95, halfSpan, -dipH * 0.2);
    ctx.strokeStyle = rgbToCss(eyeRgb, 0.92);
    ctx.lineWidth = Math.max(2.6, w * 0.16);
    ctx.stroke();
  } else if (eye.style === "spiral") {
    // Animated Archimedean spiral for dizzy state
    const maxR = Math.min(w, fullH) * 0.48;
    const turns = 2.25;
    const steps = 42;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const angle = eye.spiralPhaseRad + t * turns * Math.PI * 2;
      const radius = t * maxR;
      const sx = Math.cos(angle) * radius;
      const sy = Math.sin(angle) * radius;
      if (i === 0) {
        ctx.moveTo(sx, sy);
      } else {
        ctx.lineTo(sx, sy);
      }
    }
    ctx.strokeStyle = rgbToCss(eyeRgb, 0.98);
    ctx.lineWidth = Math.max(2.2, w * 0.125);
    ctx.stroke();
  }

  ctx.restore();
}

function drawMouth(
  ctx: CanvasRenderingContext2D,
  frame: PetRenderFrame,
  g: PetGeometry,
): void {
  const { mouthStyle, mouthAlpha } = frame.face;
  const noseY = g.visorH * 0.14;
  const mouthY = g.visorH * 0.23;
  const mouthW = g.visorW * 0.15;

  ctx.save();
  // Cute tiny pink inverted-triangle cat nose
  const noseW = Math.max(4.4, g.unit * 0.028);
  const noseH = Math.max(3.2, g.unit * 0.02);
  ctx.beginPath();
  ctx.moveTo(-noseW * 0.5, noseY - noseH * 0.35);
  ctx.quadraticCurveTo(0, noseY - noseH * 0.55, noseW * 0.5, noseY - noseH * 0.35);
  ctx.quadraticCurveTo(noseW * 0.18, noseY + noseH * 0.55, 0, noseY + noseH * 0.6);
  ctx.quadraticCurveTo(-noseW * 0.18, noseY + noseH * 0.55, -noseW * 0.5, noseY - noseH * 0.35);
  ctx.closePath();
  ctx.fillStyle = "#fb7185";
  ctx.fill();

  // Expressive cat mouth (always shows subtle :3 in idle, adapts for emotions)
  const inkColor = "rgba(30, 41, 59, 0.88)";
  ctx.strokeStyle = inkColor;
  ctx.fillStyle = "#fda4af";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(1.5, g.unit * 0.01);

  if (mouthStyle === "open_o" && mouthAlpha > 0.05) {
    const rx = mouthW * 0.28;
    const ry = mouthW * 0.34;
    ctx.beginPath();
    ctx.ellipse(0, mouthY + 1.5, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  } else if (mouthStyle === "sleep_soft" && mouthAlpha > 0.05) {
    const pulse = 1 + frame.body.breathWave * 0.18;
    ctx.beginPath();
    ctx.ellipse(0, mouthY + 1, mouthW * 0.2 * pulse, mouthW * 0.13 * pulse, 0, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(251, 113, 133, 0.65)";
    ctx.fill();
  } else {
    // Classic cat ":3" / "w" mouth (slightly wider/happier when smiling or shy)
    const half = mouthW * (mouthStyle === "smile" ? 0.62 : 0.52);
    const dip = mouthW * (mouthStyle === "smile" ? 0.42 : 0.28);
    ctx.beginPath();
    ctx.moveTo(0, noseY + noseH * 0.55);
    ctx.lineTo(0, mouthY - 1.2);
    ctx.moveTo(-half, mouthY - 0.6);
    ctx.quadraticCurveTo(-half * 0.5, mouthY + dip, 0, mouthY - 1.0);
    ctx.quadraticCurveTo(half * 0.5, mouthY + dip, half, mouthY - 0.6);
    ctx.stroke();
  }

  // Delicate curved cat whiskers on both cheeks
  ctx.strokeStyle = "rgba(51, 65, 85, 0.45)";
  ctx.lineWidth = Math.max(1.0, g.unit * 0.0065);
  for (const side of [-1, 1] as const) {
    const wx0 = side * g.visorW * 0.36;
    const wx1 = side * g.visorW * 0.56;
    ctx.beginPath();
    ctx.moveTo(wx0, noseY + 1);
    ctx.quadraticCurveTo(side * g.visorW * 0.46, noseY - 1, wx1, noseY - 3.2);
    ctx.moveTo(wx0, noseY + 5.5);
    ctx.quadraticCurveTo(side * g.visorW * 0.46, noseY + 5.5, wx1, noseY + 6.8);
    ctx.stroke();
  }

  ctx.restore();
}

function drawBlush(
  ctx: CanvasRenderingContext2D,
  frame: PetRenderFrame,
  g: PetGeometry,
): void {
  const { blushAlpha, blushStripeAlpha } = frame.face;
  if (blushAlpha <= 0.02 && blushStripeAlpha <= 0.02) {
    return;
  }

  const blushX = g.visorW * 0.305;
  const blushY = g.visorH * 0.21;
  const rx = g.visorW * 0.115;
  const ry = g.visorH * 0.09;

  for (const side of [-1, 1] as const) {
    const cx = side * blushX;

    if (blushAlpha > 0.02) {
      ctx.save();
      ctx.translate(cx, blushY);
      ctx.scale(1, ry / rx);
      const grad = ctx.createRadialGradient(0, 0, rx * 0.1, 0, 0, rx);
      grad.addColorStop(0, rgbToCss(frame.palette.blushRgb, blushAlpha * 0.55));
      grad.addColorStop(1, rgbToCss(frame.palette.blushRgb, 0));
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.restore();
    }

    if (blushStripeAlpha > 0.03) {
      ctx.save();
      ctx.strokeStyle = rgbToCss(frame.palette.blushRgb, blushStripeAlpha * 0.78);
      ctx.lineWidth = Math.max(1.2, g.unit * 0.0075);
      ctx.lineCap = "round";
      const stripeGap = rx * 0.42;
      const stripeLen = ry * 0.65;
      for (let i = -1; i <= 1; i += 1) {
        const sx = cx + i * stripeGap;
        ctx.beginPath();
        ctx.moveTo(sx - stripeLen * 0.35, blushY + stripeLen * 0.5);
        ctx.lineTo(sx + stripeLen * 0.35, blushY - stripeLen * 0.5);
        ctx.stroke();
      }
      ctx.restore();
    }
  }
}

function drawFourPointStar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  outerR: number,
  innerR: number,
): void {
  ctx.beginPath();
  for (let i = 0; i < 8; i += 1) {
    const angle = (i * Math.PI) / 4;
    const r = i % 2 === 0 ? outerR : innerR;
    const px = x + Math.cos(angle) * r;
    const py = y + Math.sin(angle) * r;
    if (i === 0) {
      ctx.moveTo(px, py);
    } else {
      ctx.lineTo(px, py);
    }
  }
  ctx.closePath();
  ctx.fill();
}

function drawEmotionEffects(
  ctx: CanvasRenderingContext2D,
  frame: PetRenderFrame,
  g: PetGeometry,
  opts?: { suppressZzz?: boolean },
): void {
  const { effects, palette } = frame;

  // 1. (Listening radar waves intentionally omitted — avoids cryptic "((" arcs floating over perched whiskers/rump)

  // 2. Thinking floating glowing dots above top-right of head
  if (effects.thinkingAlpha > 0.02) {
    ctx.save();
    const baseX = g.bodyW * 0.34;
    const baseY = -g.bodyH * 0.56;
    const radii = [2.2, 3.0, 3.8];
    for (let i = 0; i < 3; i += 1) {
      const bob = Math.sin(effects.thinkingPhase - i * 0.85) * 3.0;
      const dx = baseX + i * 7.5;
      const dy = baseY - i * 5.2 + bob;
      const pulse = 0.65 + 0.35 * Math.sin(effects.thinkingPhase - i * 0.85);
      ctx.beginPath();
      ctx.arc(dx, dy, radii[i], 0, Math.PI * 2);
      ctx.fillStyle = rgbToCss(palette.eyeRgb, effects.thinkingAlpha * pulse * 0.92);
      ctx.shadowColor = rgbToCss(palette.glowRgb, effects.thinkingAlpha * 0.6);
      ctx.shadowBlur = 6;
      ctx.fill();
    }
    ctx.restore();
  }

  // 3. Calm intermittent floating Zzz glyphs (~3.2s gentle drift, then ~6.3s quiet pause)
  if (!opts?.suppressZzz && effects.zzzAlpha > 0.02) {
    const burstPhase = (effects.zzzPhase * 0.105) % 1;
    if (burstPhase < 0.36) {
      ctx.save();
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const labels = ["z", "Z"];
      for (let i = 0; i < 2; i += 1) {
        const local = (burstPhase - i * 0.08) / 0.28;
        if (local <= 0 || local >= 1) continue;
        const alpha =
          effects.zzzAlpha *
          Math.sin(local * Math.PI) *
          0.86;
        const fontSize = Math.round(g.unit * (0.046 + local * 0.028));
        const zx = g.bodyW * 0.32 + local * g.unit * 0.11 + Math.sin(local * Math.PI * 2) * 2.5;
        const zy = -g.bodyH * 0.44 - local * g.unit * 0.21;
        ctx.font = `700 ${fontSize}px "Georgia", Inter, serif`;
        ctx.lineWidth = 2.0;
        ctx.strokeStyle = `rgba(32, 22, 16, ${(alpha * 0.62).toFixed(3)})`;
        ctx.strokeText(labels[i], zx, zy);
        ctx.fillStyle = rgbToCss(palette.eyeRgb, alpha);
        ctx.fillText(labels[i], zx, zy);
      }
      ctx.restore();
    }
  }

  // 4. Dizzy orbiting 4-point sparkles above head
  if (effects.dizzyAlpha > 0.02) {
    ctx.save();
    const haloY = -g.bodyH * 0.61;
    const rx = g.bodyW * 0.34;
    const ry = g.bodyH * 0.11;
    ctx.shadowColor = rgbToCss(palette.glowRgb, effects.dizzyAlpha * 0.8);
    ctx.shadowBlur = 6;
    for (let i = 0; i < 3; i += 1) {
      const angle = effects.dizzyPhase + (i * Math.PI * 2) / 3;
      const sx = Math.cos(angle) * rx;
      const sy = haloY + Math.sin(angle) * ry;
      const depth = 0.72 + 0.28 * Math.sin(angle);
      ctx.fillStyle = rgbToCss(palette.eyeRgb, effects.dizzyAlpha * depth);
      drawFourPointStar(ctx, sx, sy, 4.6 * depth, 1.7 * depth);
    }
    ctx.restore();
  }

  // 5. Surprised crisp comic "!" pop above head
  if (effects.surprisedAlpha > 0.02) {
    ctx.save();
    const popScale = 0.88 + 0.24 * Math.sin(effects.surprisedBurst * Math.PI);
    const fontSize = Math.round(g.unit * 0.105 * popScale);
    const exX = g.bodyW * 0.30;
    const exY = -g.bodyH * 0.62 - popScale * 3;
    ctx.font = `800 ${fontSize}px "Georgia", Inter, serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 2.4;
    ctx.strokeStyle = `rgba(32, 22, 16, ${(effects.surprisedAlpha * 0.72).toFixed(3)})`;
    ctx.strokeText("!", exX, exY);
    ctx.fillStyle = rgbToCss(palette.eyeRgb, effects.surprisedAlpha * 0.96);
    ctx.fillText("!", exX, exY);
    ctx.restore();
  }
}

function drawDndBadge(ctx: CanvasRenderingContext2D, g: PetGeometry): void {
  const x = g.dndCenterX - g.dndW * 0.5;
  const y = g.dndCenterY - g.dndH * 0.5;
  const r = g.dndH * 0.5;

  ctx.save();
  traceRoundedRect(ctx, x, y, g.dndW, g.dndH, r);
  ctx.fillStyle = "rgba(11, 29, 22, 0.92)";
  ctx.fill();
  ctx.strokeStyle = "rgba(212, 175, 55, 0.78)";
  ctx.lineWidth = 1.15;
  ctx.stroke();

  // Crisp antique-gold crescent moon icon on left side of pill
  const moonX = x + r * 0.92;
  const moonY = g.dndCenterY;
  const moonR = g.dndH * 0.27;
  ctx.beginPath();
  ctx.arc(moonX, moonY, moonR, 0.35, Math.PI * 1.68, false);
  ctx.arc(moonX + moonR * 0.42, moonY - moonR * 0.14, moonR * 0.8, Math.PI * 1.55, 0.48, true);
  ctx.closePath();
  ctx.fillStyle = "#e6c26e";
  ctx.fill();

  // Micro "勿扰" label in warm champagne gold
  ctx.fillStyle = "#f3d580";
  ctx.font = `600 ${Math.max(8, Math.round(g.dndH * 0.48))}px "PingFang SC", "Microsoft YaHei", sans-serif`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("勿扰", moonX + moonR + 3.2, g.dndCenterY + 0.5);
  ctx.restore();
}

/**
 * Opacity-preserving Porter-Duff `source-over` cross-fade alphas.
 * Linear `(1 - b, b)` drops combined body opacity to `0.75` at `b = 0.5`,
 * causing visible transparency flicker on transparent desktop overlays.
 * `(1 - b^2, sqrt(b))` keeps combined opaque alpha >= 0.93 across [0, 1].
 */
export function computeCrossFadeAlphas(blend: number): {
  prevAlpha: number;
  nextAlpha: number;
} {
  const b = clamp(blend, 0, 1);
  return {
    prevAlpha: clamp(1 - b * b * b, 0, 1),
    nextAlpha: clamp(Math.sqrt(b), 0, 1),
  };
}

/**
 * Pure emotion- and gait-driven tail sway angle in radians (Phase 3).
 * Rotates the isolated `tail.png` smoothly around `TAIL_PIVOT_NORM`.
 */
export function computeTailWagAngleRad(
  emotion: Emotion,
  timeSec: number,
  isWalking: boolean,
  walkPhaseRad: number,
  isStreaming: boolean,
): number {
  if (isWalking) {
    return Math.sin(walkPhaseRad * 1.15) * 0.28;
  }
  if (emotion === "happy" || emotion === "shy" || isStreaming) {
    return Math.sin(timeSec * 5.2) * 0.26;
  }
  if (emotion === "surprised" || emotion === "dizzy") {
    return Math.sin(timeSec * 9.5) * 0.14;
  }
  if (emotion === "sleepy") {
    return -0.12 + Math.sin(timeSec * 0.9) * 0.06;
  }
  return Math.sin(timeSec * 1.7) * 0.17;
}

export interface QuadrupedLegPose {
  /** Hip/shoulder swing angle in radians (positive = swinging forward). */
  angleRad: number;
  /** Vertical paw lift ratio in [0, 0.04] during forward swing (0 = planted on ground). */
  liftNorm: number;
  /** Soft ankle/paw curl in radians while lifted in mid-air. */
  pawCurlRad: number;
}

export interface QuadrupedWalkRigPose {
  nearFront: QuadrupedLegPose;
  farFront: QuadrupedLegPose;
  nearHind: QuadrupedLegPose;
  farHind: QuadrupedLegPose;
  tailAngleRad: number;
  bodyBobPx: number;
  bodyPitchRad: number;
  bodyStretchX: number;
  bodyStretchY: number;
}

function solveLegPose(
  theta: number,
  maxSwingRad: number,
  maxLiftNorm = 0.036,
): QuadrupedLegPose {
  // Swing forward while cos(theta) > 0 (airborne), sweep backward while cos(theta) <= 0 (planted)
  const airSwing = Math.max(0, Math.cos(theta));
  return {
    angleRad: -Math.sin(theta) * maxSwingRad,
    liftNorm: airSwing * maxLiftNorm,
    pawCurlRad: airSwing * 0.2,
  };
}

/**
 * Quadruped feline locomotion kinematics:
 * - `isRunning = false` (calm stroll): Pure 4-beat feline lateral-sequence walk
 *   with exact 180° left/right alternation and authentic ~67.5% lateral lag (`RH -> RF -> LH -> LF`).
 * - `isRunning = true` (sprint / chase): Rotary bounding gallop where the front pair reaches
 *   together and the hind pair drives together half a cycle later (~π), with spine pitch,
 *   buoyant airborne suspension, subtle gather-and-extend stretch, and horizontal streaming tail.
 */
export function computeQuadrupedWalkRig(
  phaseRad: number,
  isRunning = false,
): QuadrupedWalkRigPose {
  if (isRunning) {
    const boundArc = Math.max(0, Math.sin(phaseRad));
    const stretchWave = Math.sin(phaseRad);
    return {
      nearFront: solveLegPose(phaseRad, 0.46, 0.068),
      farFront: solveLegPose(phaseRad + 0.32, 0.44, 0.064),
      nearHind: solveLegPose(phaseRad + Math.PI, 0.44, 0.066),
      farHind: solveLegPose(phaseRad + Math.PI + 0.28, 0.42, 0.062),
      tailAngleRad: -0.36 + Math.sin(phaseRad + 0.4) * 0.14,
      bodyBobPx: -boundArc * 6.4,
      bodyPitchRad: Math.cos(phaseRad) * 0.082,
      bodyStretchX: 1 + stretchWave * 0.045,
      bodyStretchY: 1 - stretchWave * 0.035,
    };
  }
  return {
    nearFront: solveLegPose(phaseRad, 0.27),
    farFront: solveLegPose(phaseRad + Math.PI, 0.27),
    nearHind: solveLegPose(phaseRad + Math.PI * 1.35, 0.22),
    farHind: solveLegPose(phaseRad + Math.PI * 0.35, 0.22),
    tailAngleRad: Math.sin(phaseRad * 2 + 0.5) * 0.12,
    bodyBobPx: -Math.abs(Math.sin(phaseRad)) * 1.8,
    bodyPitchRad: Math.sin(phaseRad) * 0.015,
    bodyStretchX: 1,
    bodyStretchY: 1,
  };
}

function drawPaintedCatLeg(
  ctx: CanvasRenderingContext2D,
  legImg: HTMLImageElement,
  hipX: number,
  hipY: number,
  legH: number,
  pivotU: number,
  pivotV: number,
  pose: QuadrupedLegPose,
  spriteSize: number,
): void {
  const aspect =
    legImg.naturalWidth > 0 && legImg.naturalHeight > 0
      ? legImg.naturalWidth / legImg.naturalHeight
      : 83 / 144;
  const legW = legH * aspect;

  ctx.save();
  ctx.translate(hipX, hipY - pose.liftNorm * spriteSize);
  ctx.rotate(pose.angleRad);
  ctx.drawImage(legImg, -legW * pivotU, -legH * pivotV, legW, legH);
  ctx.restore();
}

type CostumeRenderMode =
  | "sitting"
  | "walking"
  | "perch"
  | "drag_scruff"
  | "drag_flail"
  | "drag_pout"
  | "edge_peek"
  | "deep_sleep";

function drawPetFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  frame: PetRenderFrame,
  options: {
    dndMode: boolean;
    connected: boolean;
    isStreaming: boolean;
    isDragging: boolean;
    dragPose: DragPose;
    costume?: PetCostumeSettings;
    costumeMode: CostumeRenderMode;
    isVerticalPeek?: boolean;
    isStudying?: boolean;
    isDrinking?: boolean;
    isPawTucked?: boolean;
    isWalking: boolean;
    isRunning?: boolean;
    facingDir: -1 | 1;
    walkPhaseRad: number;
    idleTiltRad: number;
    earFlutterSec: number;
    tailFlickSec: number;
    tailThumpSec?: number;
    pawShakeSec: number;
    hindJumpSec: number;
    headPatSec: number;
    chinPurrSec: number;
    bellRingSec: number;
    curiousTiltSec: number;
    usingMicroPoseSprite?: boolean;
    winkSide: "left" | "right" | null;
    winkSec: number;
    noseScrunchSec: number;
    whiskerTwitchSec: number;
    drowsyEyelidProgress: number;
    isClosingEyes?: boolean;
    inSleepTransition?: boolean;
    isBlinking?: boolean;
    undressShimmerSec: number;
    wakeStretchSec: number;
    settleProgress: number;
    poseTransitionKind: "none" | "to_perch" | "from_perch" | "to_deep_sleep";
    poseTransitionProgress: number;
    isFishTeaseMode?: boolean;
    isBottomEdgePeek?: boolean;
    isSleepLoaf?: boolean;
    isSleepCrouch?: boolean;
    isYawning?: boolean;
    isRestingEyes?: boolean;
    yawnMouthSprite?: HTMLImageElement | null;
    dreamTwitchSec?: number;
    dreamBubble?: { progress: number; icon: "fish" | "music" | "heart" } | null;
    rotateSprite180?: boolean;
    hideGroundShadow?: boolean;
    sprite: CanvasImageSource | null;
    prevSprite: CanvasImageSource | null;
    blinkSprite: CanvasImageSource | null;
    sleepySprite: CanvasImageSource | null;
    tailSprite: HTMLImageElement | null;
    walkRig: {
      body: HTMLImageElement;
      tail: HTMLImageElement;
      legFrontNear: HTMLImageElement;
      legFrontFar: HTMLImageElement;
      legHindNear: HTMLImageElement;
      legHindFar: HTMLImageElement;
      nearFrontOverBody: boolean;
    } | null;
    spriteBlendAlpha: number;
    ripples: readonly PatRipple[];
    particles: readonly FloatingParticle[];
  },
): void {
  ctx.clearRect(0, 0, width, height);

  const g = computePetGeometry(width, height);
  const { body, palette } = frame;

  const walkRigPose =
    options.isWalking && options.walkRig
      ? computeQuadrupedWalkRig(options.walkPhaseRad, Boolean(options.isRunning))
      : null;

  // Smooth subtle stride lift complementing the articulated quadruped walk/run rig
  const walkStep = options.isWalking ? Math.abs(Math.sin(options.walkPhaseRad)) : 0;
  const walkBobY = walkRigPose
    ? walkRigPose.bodyBobPx
    : options.isWalking
      ? -walkStep * 1.8
      : 0;
  const walkRollRad = walkRigPose ? walkRigPose.bodyPitchRad : 0;
  const walkSquashX = walkRigPose ? walkRigPose.bodyStretchX : 1;
  const walkSquashY = walkRigPose ? walkRigPose.bodyStretchY : 1;

  // 1. Soft transparent ambient shadow underneath the companion
  if (!options.hideGroundShadow) {
    const lift =
      Math.max(0, -body.offsetY) +
      (options.isDragging ? 0.16 : 0) +
      (options.isWalking ? walkStep * (options.isRunning ? 0.1 : 0.04) : 0);
    const shadowScale = clamp(1 - lift * 1.45, 0.45, 1.18) * body.scaleX;
    const shadowAlpha = clamp(0.24 - lift * 0.42, 0.05, 0.28);
    const shadowX = g.cx + body.offsetX * g.bodyW * 0.72;
    const shadowY = g.cy + g.bodyH * 0.69;
    const shadowRx = g.bodyW * 0.39 * shadowScale;
    const shadowRy = g.bodyH * 0.115 * clamp(shadowScale, 0.65, 1.15);

    ctx.save();
    ctx.translate(shadowX, shadowY);
    ctx.scale(1, shadowRy / Math.max(1, shadowRx));
    const shadowGrad = ctx.createRadialGradient(0, 0, shadowRx * 0.1, 0, 0, shadowRx);
    shadowGrad.addColorStop(0, `rgba(2, 6, 23, ${shadowAlpha.toFixed(3)})`);
    shadowGrad.addColorStop(1, "rgba(2, 6, 23, 0)");
    ctx.beginPath();
    ctx.arc(0, 0, shadowRx, 0, Math.PI * 2);
    ctx.fillStyle = shadowGrad;
    ctx.fill();
    ctx.restore();
  }

  // 2. Transform into companion body space (pose-aware dangle sway when lifted/dragged)
  let dragSwayRad = 0;
  let dragLiftY = 0;
  let dragStretchX = 1;
  let dragStretchY = 1;
  if (options.isDragging) {
    dragLiftY = -6;
    if (options.dragPose === "scruff") {
      // Gentle pendulum dangle when lifted by the scruff of the neck
      dragSwayRad = Math.sin(frame.timeSec * 6.2) * 0.075;
      dragStretchX = 0.985;
      dragStretchY = 1.025;
    } else if (options.dragPose === "flail") {
      // Energetic side-to-side struggle when flailing paws
      dragSwayRad = Math.sin(frame.timeSec * 14.0) * 0.09;
      dragStretchX = 1.01;
      dragStretchY = 1.01;
    } else {
      // Subtle shy quiver when pouting/aggrieved
      dragSwayRad = Math.sin(frame.timeSec * 8.5) * 0.038;
      dragStretchX = 0.99;
      dragStretchY = 1.015;
    }
  }

  // Lively double-bounce ear-perk / "耳朵起飞" elastic motion (fish treat & ear click)
  const earFlutterNorm = clamp(options.earFlutterSec / 0.78, 0, 1);
  const earFlutterEnv =
    earFlutterNorm > 0
      ? Math.sin((1 - earFlutterNorm) * Math.PI) * (0.35 + earFlutterNorm * 0.65)
      : 0;
  const earFlapWave =
    earFlutterNorm > 0
      ? Math.sin((1 - earFlutterNorm) * Math.PI * 5.5) * earFlutterEnv
      : 0;
  // Keep whole body steady when ears flutter — only the ear region twitches locally
  const earPerkScaleX = 1;
  const earPerkScaleY = 1;
  const earPerkTiltRad = 0;

  // Natural feline front-paw tuck ("缩爪子") — quick retract inward/upward, brief hold, soft release.
  // Whole body stays completely steady (no unnatural vibration).
  const pawTuckElapsed = clamp(1 - options.pawShakeSec / 0.65, 0, 1);
  const pawTuckEnv =
    options.pawShakeSec <= 0
      ? 0
      : pawTuckElapsed < 0.22
        ? pawTuckElapsed / 0.22
        : pawTuckElapsed < 0.62
          ? 1
          : clamp((1 - pawTuckElapsed) / 0.38, 0, 1);
  const pawShakeOffsetX = 0;
  const pawShakeLiftY = 0;
  const pawShakeTiltRad = 0;

  // Startled vertical hop ("戳后爪原地蹦起来")
  const hindJumpNorm = clamp(options.hindJumpSec / 0.62, 0, 1);
  const hindJumpArc = hindJumpNorm > 0 ? Math.sin((1 - hindJumpNorm) * Math.PI) : 0;
  const hindJumpLiftY = -hindJumpArc * 22.0;
  const hindJumpScaleX = 1 - hindJumpArc * 0.03;
  const hindJumpScaleY = 1 + hindJumpArc * 0.055;

  // Tail-flick rump swish when in perch/bottom-edge pose (where tail is baked into sprite)
  const perchTailNorm = !options.tailSprite ? clamp(options.tailFlickSec / 0.85, 0, 1) : 0;
  const perchTailEnv =
    perchTailNorm > 0
      ? Math.sin((1 - perchTailNorm) * Math.PI) * (0.4 + perchTailNorm * 0.6)
      : 0;
  const perchTailWave =
    perchTailNorm > 0
      ? Math.sin((1 - perchTailNorm) * Math.PI * 6.5) * perchTailEnv
      : 0;
  const perchTailTiltRad = perchTailWave * 0.075;
  const perchTailOffsetX = perchTailWave * 3.2;

  // Gentle nose-scrunch recoil ("皱鼻子"), Moon-mode undress wiggle, and cozy wake-up stretch
  const noseNorm = clamp(options.noseScrunchSec / 0.65, 0, 1);
  const noseLiftY = noseNorm > 0 ? -Math.sin((1 - noseNorm) * Math.PI) * 3.0 : 0;
  const undressSwayRad = 0;
  // Hand-painted sleep_settle.webp & wake_stretch.webp handle sleep/wake poses natively (no rubber squash/stretch)
  const wakeStretchScaleX = 1;
  const wakeStretchScaleY = 1;
  const settleOffsetY = 0;
  const settleScaleX = 1;
  const settleScaleY = 1;
  const settleTiltRad = 0;

  // Smooth pose transition physics for sitting <-> perch (sleep uses dedicated hand-painted frames)
  const pt = clamp(options.poseTransitionProgress, 0, 1);
  const ptPulse = pt > 0 && pt < 1 ? Math.sin(pt * Math.PI) : 0;
  const ptEaseOut = pt > 0 && pt < 1 ? 1 - Math.pow(1 - pt, 3) : 1;
  let poseTransOffsetY = 0;
  let poseTransScaleX = 1;
  let poseTransScaleY = 1;
  let poseTransTiltRad = 0;
  if (options.poseTransitionKind === "to_perch" && pt < 1) {
    // Gentle smooth settle onto the window ledge / screen bottom (zero rubbery jitter)
    poseTransOffsetY = (1 - ptEaseOut) * -3.0;
  } else if (options.poseTransitionKind === "from_perch" && pt < 1) {
    // Calm smooth rise back to sitting without double-bounce or tilt wobble
    poseTransOffsetY = -ptPulse * 2.6;
  }

  // Dedicated ultra-calm ribcage breath during sleep entry & deep sleep (never squashes the cat)
  const isDeepSleepMode = options.costumeMode === "deep_sleep";
  const isCalmSleep = isDeepSleepMode || Boolean(options.inSleepTransition);
  const effectiveBodyScaleX = isCalmSleep ? 1 + body.breathWave * 0.004 : body.scaleX;
  const effectiveBodyScaleY = isCalmSleep ? 1 + body.breathWave * 0.009 : body.scaleY;
  const effectiveBodyOffsetX = isCalmSleep ? 0 : body.offsetX * g.bodyW;
  const effectiveBodyOffsetY = isCalmSleep ? 0 : body.offsetY * g.bodyH;
  const effectiveBodyRotationRad = isCalmSleep ? 0 : body.rotationRad;
  const effectiveIdleTiltRad = isCalmSleep ? 0 : options.idleTiltRad;

  // Anchor breathing scale near the paws (or belly cushion in deep sleep) so the cat stays grounded
  const finalScaleX =
    effectiveBodyScaleX *
    dragStretchX *
    walkSquashX *
    earPerkScaleX *
    hindJumpScaleX *
    wakeStretchScaleX *
    settleScaleX *
    poseTransScaleX;
  const finalScaleY =
    effectiveBodyScaleY *
    dragStretchY *
    walkSquashY *
    earPerkScaleY *
    hindJumpScaleY *
    wakeStretchScaleY *
    settleScaleY *
    poseTransScaleY;
  const pawsAnchorY = g.bodyH * (isDeepSleepMode ? 0.42 : 0.62);
  const breathAnchorCompY = options.isDragging ? 0 : (1 - finalScaleY) * pawsAnchorY;

  // Subtle, realistic dream micro-twitch (~1.5 deg) while deeply asleep
  const dreamTwitchSec = isDeepSleepMode && !options.isDragging ? (options.dreamTwitchSec ?? 0) : 0;
  const dreamTwitchNorm = clamp(dreamTwitchSec / 0.48, 0, 1);
  const dreamTwitchWave =
    dreamTwitchNorm > 0
      ? Math.sin((1 - dreamTwitchNorm) * Math.PI * 3.0) *
        Math.sin((1 - dreamTwitchNorm) * Math.PI)
      : 0;
  const dreamTwitchOffsetX = dreamTwitchWave * 1.1;
  const dreamTwitchOffsetY = -Math.abs(dreamTwitchWave) * 0.9;
  const dreamTwitchRotRad = dreamTwitchWave * 0.026;

  ctx.save();
  ctx.translate(
    g.cx + effectiveBodyOffsetX + pawShakeOffsetX + perchTailOffsetX + dreamTwitchOffsetX,
    g.cy +
      effectiveBodyOffsetY +
      dragLiftY +
      walkBobY +
      breathAnchorCompY +
      pawShakeLiftY +
      hindJumpLiftY +
      noseLiftY +
      settleOffsetY +
      poseTransOffsetY +
      dreamTwitchOffsetY,
  );
  ctx.rotate(
    effectiveBodyRotationRad +
      dragSwayRad +
      effectiveIdleTiltRad +
      walkRollRad +
      earPerkTiltRad +
      pawShakeTiltRad +
      perchTailTiltRad +
      undressSwayRad +
      settleTiltRad +
      poseTransTiltRad +
      dreamTwitchRotRad,
  );
  ctx.scale(finalScaleX, finalScaleY);

  const sprite = options.sprite;

  if (sprite || (options.walkRig && walkRigPose)) {
    // 2s-a. Soft ambient glow behind the illustrated cow cat while speaking/streaming
    if (options.isStreaming) {
      const pulse = 0.5 + 0.5 * Math.sin(frame.timeSec * 6.0);
      const auraR = g.unit * (0.43 + pulse * 0.04);
      const auraGrad = ctx.createRadialGradient(0, 0, auraR * 0.35, 0, 0, auraR);
      auraGrad.addColorStop(0, rgbToCss(palette.glowRgb, 0.22 + pulse * 0.14));
      auraGrad.addColorStop(1, rgbToCss(palette.glowRgb, 0));
      ctx.save();
      ctx.beginPath();
      ctx.arc(0, 0, auraR, 0, Math.PI * 2);
      ctx.fillStyle = auraGrad;
      ctx.fill();
      ctx.restore();
    }

    // 2s-b. 2D Layered chibi cat — head-width-matched scale across sitting, perched, sleeping, edge-peek, walking & lifted poses
    const poseScaleFactor =
      options.costumeMode === "sitting"
        ? options.isSleepCrouch
          ? 0.85
          : 0.83
        : options.costumeMode === "perch"
          ? 0.93
          : options.costumeMode === "deep_sleep"
            ? options.isSleepLoaf
              ? 1.12
              : 1.02
            : options.costumeMode === "edge_peek"
              ? 0.86
              : 0.96;
    const spriteSize = g.unit * poseScaleFactor;
    const parallaxX = body.headYawRad * g.unit * 0.028;
    const parallaxY = body.headPitchRad * g.unit * 0.022;
    const drawX = -spriteSize * 0.5 + parallaxX * options.facingDir;
    const drawY = -spriteSize * 0.49 + parallaxY;

    ctx.save();
    if (options.rotateSprite180) {
      ctx.rotate(Math.PI);
    }
    // Mirror horizontally when walking left (keeps Zzz/badges/particles un-mirrored outside this block)
    if (options.facingDir < 0) {
      ctx.scale(-1, 1);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.shadowColor = "rgba(15, 23, 42, 0.24)";
    ctx.shadowBlur = 10;
    ctx.shadowOffsetY = 4;

    let accessoryDrawY = drawY;
    let activeHeadSocket: HeadSocketTransform | null = null;
    let activePerchTailSocket: PerchTailSocketTransform | null = null;

    if (options.walkRig && walkRigPose) {
      const walkDrawY = drawY - spriteSize * 0.055;
      accessoryDrawY = walkDrawY;
      const legSpec = WALK_RIG_SOCKETS.legs;
      const tailSpec = WALK_RIG_SOCKETS.tailRoot;
      const frontLegH = spriteSize * legSpec.frontHeightScale;
      const hindLegH = spriteSize * legSpec.hindHeightScale;

      // Layer 1: Hand-painted impasto side-view walking tail anchored at top-back of rump
      const tailImg = options.walkRig.tail;
      const tailAspect =
        tailImg.naturalWidth > 0 && tailImg.naturalHeight > 0
          ? tailImg.naturalWidth / tailImg.naturalHeight
          : 72 / 144;
      const tailH = spriteSize * tailSpec.heightScale;
      const tailW = tailH * tailAspect;
      const tailPivotX = drawX + spriteSize * tailSpec.x;
      const tailPivotY = walkDrawY + spriteSize * tailSpec.y;
      ctx.save();
      ctx.translate(tailPivotX, tailPivotY);
      ctx.rotate(walkRigPose.tailAngleRad);
      ctx.drawImage(
        tailImg,
        -tailW * tailSpec.pivotU,
        -tailH * tailSpec.pivotV,
        tailW,
        tailH,
      );
      ctx.restore();

      // Layer 2: Far-side legs tucked naturally behind the belly and white chest
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      drawPaintedCatLeg(
        ctx,
        options.walkRig.legHindFar,
        drawX + spriteSize * legSpec.farHind.x,
        walkDrawY + spriteSize * legSpec.farHind.y,
        hindLegH * legSpec.farScale,
        legSpec.hindPivotU,
        legSpec.hindPivotV,
        walkRigPose.farHind,
        spriteSize,
      );
      drawPaintedCatLeg(
        ctx,
        options.walkRig.legFrontFar,
        drawX + spriteSize * legSpec.farFront.x,
        walkDrawY + spriteSize * legSpec.farFront.y,
        frontLegH * legSpec.farScale,
        legSpec.frontPivotU,
        legSpec.frontPivotV,
        walkRigPose.farFront,
        spriteSize,
      );

      // When wearing Gentleman's waistcoat or Lady's capelet, draw near front leg behind the garment hem
      if (!options.walkRig.nearFrontOverBody) {
        drawPaintedCatLeg(
          ctx,
          options.walkRig.legFrontNear,
          drawX + spriteSize * legSpec.nearFront.x,
          walkDrawY + spriteSize * legSpec.nearFront.y,
          frontLegH,
          legSpec.frontPivotU,
          legSpec.frontPivotV,
          walkRigPose.nearFront,
          spriteSize,
        );
      }

      // Layer 3: Crisp side-view head, outfit waistcoat/capelet & torso
      ctx.shadowColor = "rgba(15, 23, 42, 0.22)";
      ctx.shadowBlur = 9;
      ctx.shadowOffsetY = 3;
      ctx.drawImage(options.walkRig.body, drawX, walkDrawY, spriteSize, spriteSize);

      // Layer 4: Seamless alpha-feathered near legs blending directly over dark flank fur
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      drawPaintedCatLeg(
        ctx,
        options.walkRig.legHindNear,
        drawX + spriteSize * legSpec.nearHind.x,
        walkDrawY + spriteSize * legSpec.nearHind.y,
        hindLegH,
        legSpec.hindPivotU,
        legSpec.hindPivotV,
        walkRigPose.nearHind,
        spriteSize,
      );
      if (options.walkRig.nearFrontOverBody) {
        drawPaintedCatLeg(
          ctx,
          options.walkRig.legFrontNear,
          drawX + spriteSize * legSpec.nearFront.x,
          walkDrawY + spriteSize * legSpec.nearFront.y,
          frontLegH,
          legSpec.frontPivotU,
          legSpec.frontPivotV,
          walkRigPose.nearFront,
          spriteSize,
        );
      }
    } else if (sprite) {
      // Layer 1: Independent animated tail pivoted at the hip root behind the body
      const thumpRemaining =
        options.costumeMode === "sitting" ? (options.tailThumpSec ?? 0) : 0;
      if (thumpRemaining > 0.01) {
        // Real flexible feline floor-thump: 3 rhythmic beats over 2.1s (0.70s each)
        const elapsed = clamp(2.1 - thumpRemaining, 0, 2.1);
        const beatU = (elapsed % 0.7) / 0.7;
        const cLift: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] = [
          [196 / 288, 245 / 288],
          [232 / 288, 232 / 288],
          [220 / 288, 186 / 288],
          [240 / 288, 162 / 288],
        ];
        const cMid: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] = [
          [196 / 288, 245 / 288],
          [238 / 288, 242 / 288],
          [260 / 288, 224 / 288],
          [270 / 288, 206 / 288],
        ];
        const cSlap: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] = [
          [196 / 288, 245 / 288],
          [232 / 288, 257 / 288],
          [264 / 288, 258 / 288],
          [290 / 288, 248 / 288],
        ];
        const cReb: readonly [readonly [number, number], readonly [number, number], readonly [number, number], readonly [number, number]] = [
          [196 / 288, 245 / 288],
          [232 / 288, 253 / 288],
          [262 / 288, 249 / 288],
          [286 / 288, 236 / 288],
        ];
        const lerpCurve = (
          a: typeof cLift,
          b: typeof cLift,
          t: number,
        ): [[number, number], [number, number], [number, number], [number, number]] => [
          [a[0][0] + (b[0][0] - a[0][0]) * t, a[0][1] + (b[0][1] - a[0][1]) * t],
          [a[1][0] + (b[1][0] - a[1][0]) * t, a[1][1] + (b[1][1] - a[1][1]) * t],
          [a[2][0] + (b[2][0] - a[2][0]) * t, a[2][1] + (b[2][1] - a[2][1]) * t],
          [a[3][0] + (b[3][0] - a[3][0]) * t, a[3][1] + (b[3][1] - a[3][1]) * t],
        ];

        let curve: [[number, number], [number, number], [number, number], [number, number]];
        let impact = 0;
        if (beatU < 0.34) {
          const u = beatU / 0.34;
          const ue = u * u * (3 - 2 * u);
          curve = lerpCurve(cMid, cLift, ue);
        } else if (beatU < 0.42) {
          const u = (beatU - 0.34) / 0.08;
          curve = lerpCurve(cLift, cMid, u * u);
        } else if (beatU < 0.5) {
          const u = (beatU - 0.42) / 0.08;
          curve = lerpCurve(cMid, cSlap, u);
          impact = Math.max(0, (u - 0.45) / 0.55);
        } else if (beatU < 0.66) {
          const u = (beatU - 0.5) / 0.16;
          curve = lerpCurve(cSlap, cReb, Math.sin(u * Math.PI) * 0.75);
          impact = 1 - u;
        } else {
          const u = (beatU - 0.66) / 0.34;
          curve = lerpCurve(cSlap, cMid, u * u);
        }

        const p0x = drawX + spriteSize * curve[0][0];
        const p0y = drawY + spriteSize * curve[0][1];
        const p1x = drawX + spriteSize * curve[1][0];
        const p1y = drawY + spriteSize * curve[1][1];
        const p2x = drawX + spriteSize * curve[2][0];
        const p2y = drawY + spriteSize * curve[2][1];
        const p3x = drawX + spriteSize * curve[3][0];
        const p3y = drawY + spriteSize * curve[3][1];
        const tailW = spriteSize * (14.4 / 288);

        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        // Pass 1: Dark espresso storybook outline
        ctx.strokeStyle = "#221a16";
        ctx.lineWidth = tailW + spriteSize * (3.6 / 288);
        ctx.beginPath();
        ctx.moveTo(p0x, p0y);
        ctx.bezierCurveTo(p1x, p1y, p2x, p2y, p3x, p3y);
        ctx.stroke();

        // Pass 2: Deep velvety warm-black fur body
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        ctx.strokeStyle = "#342b27";
        ctx.lineWidth = tailW;
        ctx.stroke();

        // Pass 3: Subtle warm-brown top impasto sheen
        ctx.strokeStyle = "#443933";
        ctx.lineWidth = tailW * 0.42;
        ctx.beginPath();
        ctx.moveTo(p0x - spriteSize * 0.003, p0y - spriteSize * 0.005);
        ctx.bezierCurveTo(
          p1x - spriteSize * 0.003,
          p1y - spriteSize * 0.005,
          p2x - spriteSize * 0.003,
          p2y - spriteSize * 0.005,
          p3x - spriteSize * 0.003,
          p3y - spriteSize * 0.005,
        );
        ctx.stroke();

        // Crisp ground-slap impact marks where the tail hits the floor
        if (impact > 0.05) {
          const ix = p3x - spriteSize * 0.014;
          const iy = Math.min(p3y + spriteSize * 0.025, drawY + spriteSize * 0.925);
          const spread = (1 - impact) * spriteSize * 0.028;
          ctx.strokeStyle = `rgba(186, 146, 92, ${(impact * 0.9).toFixed(3)})`;
          ctx.lineWidth = Math.max(1.4, spriteSize * 0.008);
          ctx.beginPath();
          ctx.moveTo(ix - spriteSize * 0.028 - spread, iy - spriteSize * 0.02 - spread * 0.5);
          ctx.lineTo(ix - spriteSize * 0.055 - spread, iy - spriteSize * 0.045 - spread * 0.5);
          ctx.moveTo(ix + spriteSize * 0.014 + spread, iy - spriteSize * 0.024 - spread * 0.5);
          ctx.lineTo(ix + spriteSize * 0.042 + spread, iy - spriteSize * 0.048 - spread * 0.5);
          ctx.moveTo(ix - spriteSize * 0.004, iy - spriteSize * 0.035 - spread * 0.6);
          ctx.lineTo(ix - spriteSize * 0.004, iy - spriteSize * 0.066 - spread * 0.6);
          ctx.stroke();
        }
        ctx.restore();
      } else if (options.tailSprite) {
        const tailFlickNorm = clamp(options.tailFlickSec / 0.85, 0, 1);
        const tailFlickBoost =
          tailFlickNorm > 0
            ? Math.sin((1 - tailFlickNorm) * Math.PI * 6.5) *
              Math.sin((1 - tailFlickNorm) * Math.PI) *
              0.44
            : 0;
        const tailAngle =
          computeTailWagAngleRad(
            frame.emotion,
            frame.timeSec,
            options.isWalking,
            options.walkPhaseRad,
            options.isStreaming,
          ) + tailFlickBoost;
        const pivotX = drawX + spriteSize * TAIL_PIVOT_NORM.x;
        const pivotY = drawY + spriteSize * TAIL_PIVOT_NORM.y;
        ctx.save();
        ctx.translate(pivotX, pivotY);
        ctx.rotate(tailAngle);
        ctx.drawImage(
          options.tailSprite,
          drawX - pivotX,
          drawY - pivotY,
          spriteSize,
          spriteSize,
        );
        ctx.restore();
      }

      // Layer 2: Tail-free body & expression sprite (opacity-preserving cross-fade on emotion change)
      const isDrawable = (src: CanvasImageSource | null | undefined): src is CanvasImageSource => {
        if (!src) return false;
        if (typeof HTMLCanvasElement !== "undefined" && src instanceof HTMLCanvasElement) {
          return src.width > 0 && src.height > 0;
        }
        if (typeof HTMLImageElement !== "undefined" && src instanceof HTMLImageElement) {
          return src.complete && src.naturalWidth > 0 && src.naturalHeight > 0;
        }
        return true;
      };
      const blend = clamp(options.spriteBlendAlpha, 0, 1);
      if (
        isDrawable(options.prevSprite) &&
        options.prevSprite !== sprite &&
        blend < 0.995
      ) {
        const { prevAlpha, nextAlpha } = computeCrossFadeAlphas(blend);
        ctx.globalAlpha = prevAlpha;
        ctx.drawImage(options.prevSprite, drawX, drawY, spriteSize, spriteSize);
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        if (isDrawable(sprite)) {
          ctx.globalAlpha = nextAlpha;
          ctx.drawImage(sprite, drawX, drawY, spriteSize, spriteSize);
        }
      } else if (
        options.costumeMode === "perch" &&
        options.tailFlickSec > 0.01 &&
        isDrawable(sprite)
      ) {
        // Two-pass clipped perched tail wag: keep body steady while physically swishing
        // the curled tail around the rump root (0.87, 0.70) across all 3 outfits
        const tracePerchTailPoly = () => {
          ctx.moveTo(drawX + spriteSize * 0.86, drawY + spriteSize * 0.65);
          ctx.lineTo(drawX + spriteSize * 0.99, drawY + spriteSize * 0.65);
          ctx.lineTo(drawX + spriteSize * 0.99, drawY + spriteSize * 0.99);
          ctx.lineTo(drawX + spriteSize * 0.66, drawY + spriteSize * 0.97);
          ctx.lineTo(drawX + spriteSize * 0.66, drawY + spriteSize * 0.81);
          ctx.lineTo(drawX + spriteSize * 0.82, drawY + spriteSize * 0.75);
          ctx.closePath();
        };

        // Pass 1: Perched body without the tail region (evenodd exclusion)
        ctx.save();
        ctx.beginPath();
        ctx.rect(drawX - 4, drawY - 4, spriteSize + 8, spriteSize + 8);
        tracePerchTailPoly();
        ctx.clip("evenodd");
        ctx.drawImage(sprite, drawX, drawY, spriteSize, spriteSize);
        ctx.restore();

        // Pass 2: Curled tail swishing briskly around the rump tail-root
        const tailPivotX = drawX + spriteSize * 0.87;
        const tailPivotY = drawY + spriteSize * 0.7;
        const swishRad = perchTailWave * 0.36;
        activePerchTailSocket = {
          pivotX: tailPivotX,
          pivotY: tailPivotY,
          rotateRad: swishRad,
        };
        ctx.save();
        ctx.translate(tailPivotX, tailPivotY);
        ctx.rotate(swishRad);
        ctx.translate(-tailPivotX, -tailPivotY);
        ctx.beginPath();
        tracePerchTailPoly();
        ctx.clip();
        ctx.drawImage(sprite, drawX, drawY, spriteSize, spriteSize);
        ctx.restore();

        // Delicate antique-gold motion arc beside the swishing tail tip
        const arcAlpha = clamp(perchTailEnv * 0.85, 0, 0.85);
        if (arcAlpha > 0.05) {
          ctx.save();
          ctx.shadowBlur = 0;
          ctx.shadowOffsetY = 0;
          ctx.strokeStyle = `rgba(243, 213, 128, ${arcAlpha.toFixed(3)})`;
          ctx.lineWidth = 1.6;
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.arc(
            drawX + spriteSize * 0.72,
            drawY + spriteSize * 0.88,
            8.5,
            Math.PI * 0.55,
            Math.PI * 1.08,
          );
          ctx.stroke();
          ctx.restore();
        }
      } else if (
        ((options.costumeMode === "sitting" && !options.isSleepCrouch) ||
          options.costumeMode === "perch") &&
        (options.headPatSec > 0.01 ||
          options.chinPurrSec > 0.01 ||
          options.curiousTiltSec > 0.01 ||
          Math.abs(options.idleTiltRad) > 0.002) &&
        isDrawable(sprite)
      ) {
        const isPerchHead = options.costumeMode === "perch";
        // Isolated head-only motion (forehead pat / chin purr / curious tilt / idle head-tilt)
        // Uses a soft collar-hugging curved seam + generous torso overlap so the neck NEVER looks broken!
        const neckSplitY = drawY + spriteSize * (isPerchHead ? 0.605 : 0.595);
        const pivotX = drawX + spriteSize * (isPerchHead ? 0.34 : 0.485);
        const pivotY = neckSplitY + spriteSize * 0.02;

        const headNorm = clamp(options.headPatSec / 0.65, 0, 1);
        const headEnv = headNorm > 0 ? Math.sin((1 - headNorm) * Math.PI) : 0;
        const headRot = headEnv * Math.sin((1 - headNorm) * Math.PI * 2.0) * 0.038;
        const headDy = headEnv * 1.1;

        const chinNorm = clamp(options.chinPurrSec / 0.85, 0, 1);
        const chinEnv = chinNorm > 0 ? Math.sin((1 - chinNorm) * Math.PI) : 0;
        const chinRot = chinEnv * Math.sin((1 - chinNorm) * Math.PI * 2.2) * 0.042;
        const chinDy = chinEnv * 0.5;

        // Curious sideways head-tilt ("歪头杀 ？") — gentle 4.3-deg tilt with collar-hugging curved seam
        const curiousElapsed = clamp(1 - options.curiousTiltSec / 0.95, 0, 1);
        const curiousEnv =
          options.curiousTiltSec <= 0
            ? 0
            : curiousElapsed < 0.22
              ? curiousElapsed / 0.22
              : curiousElapsed < 0.72
                ? 1
                : clamp((1 - curiousElapsed) / 0.28, 0, 1);
        const curiousRot = curiousEnv * 0.072;

        // Gentle head-only idle tilt (clamped to ~3.1 deg so body stays planted and neck stays seamless)
        const idleHeadRot = isCalmSleep
          ? 0
          : clamp(options.idleTiltRad * 0.65, -0.055, 0.055);
        const totalHeadRot = clamp(
          headRot + chinRot + curiousRot + idleHeadRot,
          -0.075,
          0.075,
        );
        activeHeadSocket = {
          pivotX,
          pivotY,
          offsetY: headDy + chinDy,
          rotateRad: totalHeadRot,
        };

        // Pass 1: Planted torso & collar extending generously above neckSplitY so no seam can ever open
        ctx.save();
        if (isPerchHead) {
          // Keep full perched body (collar, front paws, right-side back/rump/tail) completely planted,
          // while excluding the upper head region so rotated ears/cheeks never ghost behind Pass 2
          const headLeft = drawX + spriteSize * 0.02;
          const headRight = drawX + spriteSize * 0.565;
          ctx.beginPath();
          ctx.rect(drawX - 4, drawY - 8, spriteSize + 8, spriteSize + 16);
          ctx.rect(
            headLeft,
            drawY - 8,
            headRight - headLeft,
            neckSplitY - 14 - (drawY - 8),
          );
          ctx.clip("evenodd");
          ctx.drawImage(sprite, drawX, drawY, spriteSize, spriteSize);
        } else {
          ctx.beginPath();
          ctx.rect(
            drawX - 4,
            neckSplitY - 16,
            spriteSize + 8,
            drawY + spriteSize - (neckSplitY - 16) + 8,
          );
          ctx.clip();
          ctx.drawImage(sprite, drawX, drawY, spriteSize, spriteSize);
        }
        ctx.restore();

        // Pass 2: Head gently nodding / shaking / tilting along a soft curved arc hugging the upper collar
        ctx.save();
        ctx.translate(pivotX, pivotY + headDy + chinDy);
        ctx.rotate(totalHeadRot);
        ctx.translate(-pivotX, -pivotY);
        ctx.beginPath();
        if (isPerchHead) {
          const headLeft = drawX + spriteSize * 0.02;
          const headRight = drawX + spriteSize * 0.565;
          ctx.moveTo(headLeft, drawY - 8);
          ctx.lineTo(headRight, drawY - 8);
          ctx.lineTo(headRight, neckSplitY - spriteSize * 0.025);
          ctx.quadraticCurveTo(
            pivotX,
            neckSplitY + spriteSize * 0.045,
            headLeft,
            neckSplitY - spriteSize * 0.025,
          );
        } else {
          ctx.moveTo(drawX - 4, drawY - 8);
          ctx.lineTo(drawX + spriteSize + 4, drawY - 8);
          ctx.lineTo(drawX + spriteSize + 4, neckSplitY - spriteSize * 0.025);
          ctx.quadraticCurveTo(
            pivotX,
            neckSplitY + spriteSize * 0.048,
            drawX - 4,
            neckSplitY - spriteSize * 0.025,
          );
        }
        ctx.closePath();
        ctx.clip();
        ctx.drawImage(sprite, drawX, drawY, spriteSize, spriteSize);
        ctx.restore();
      } else if (
        !options.usingMicroPoseSprite &&
        options.costumeMode === "sitting" &&
        options.earFlutterSec > 0.01 &&
        isDrawable(sprite)
      ) {
        // Fallback subtle ear-tip twitch for hatted outfits (no dark shadow blob, skull crown locked)
        const isPerchEars = false;
        const earDefs = isPerchEars
          ? [
              {
                side: -1 as const,
                pivotX: drawX + spriteSize * 0.195,
                pivotY: drawY + spriteSize * 0.295,
                poly: [
                  [0.07, 0.12],
                  [0.29, 0.12],
                  [0.275, 0.245],
                  [0.12, 0.355],
                  [0.07, 0.355],
                ] as const,
              },
              {
                side: 1 as const,
                pivotX: drawX + spriteSize * 0.485,
                pivotY: drawY + spriteSize * 0.295,
                poly: [
                  [0.39, 0.12],
                  [0.60, 0.12],
                  [0.60, 0.355],
                  [0.545, 0.355],
                  [0.405, 0.245],
                ] as const,
              },
            ]
          : [
              {
                side: -1 as const,
                pivotX: drawX + spriteSize * 0.29,
                pivotY: drawY + spriteSize * 0.235,
                poly: [
                  [0.15, 0.03],
                  [0.395, 0.03],
                  [0.38, 0.165],
                  [0.225, 0.285],
                  [0.15, 0.285],
                ] as const,
              },
              {
                side: 1 as const,
                pivotX: drawX + spriteSize * 0.665,
                pivotY: drawY + spriteSize * 0.235,
                poly: [
                  [0.565, 0.03],
                  [0.81, 0.03],
                  [0.81, 0.285],
                  [0.735, 0.285],
                  [0.58, 0.165],
                ] as const,
              },
            ];

        const traceEarPoly = (poly: readonly (readonly [number, number])[]) => {
          ctx.moveTo(drawX + spriteSize * poly[0][0], drawY + spriteSize * poly[0][1]);
          for (let i = 1; i < poly.length; i += 1) {
            ctx.lineTo(drawX + spriteSize * poly[i][0], drawY + spriteSize * poly[i][1]);
          }
          ctx.closePath();
        };

        ctx.save();
        ctx.beginPath();
        ctx.rect(drawX - 4, drawY - 4, spriteSize + 8, spriteSize + 8);
        for (const ear of earDefs) {
          traceEarPoly(ear.poly);
        }
        ctx.clip("evenodd");
        ctx.drawImage(sprite, drawX, drawY, spriteSize, spriteSize);
        ctx.restore();

        for (const ear of earDefs) {
          const rot = ear.side * earFlapWave * (isPerchEars ? 0.135 : 0.085);
          ctx.save();
          ctx.shadowBlur = 0;
          ctx.shadowOffsetY = 0;
          ctx.translate(ear.pivotX, ear.pivotY);
          ctx.rotate(rot);
          ctx.translate(-ear.pivotX, -ear.pivotY);
          ctx.beginPath();
          traceEarPoly(ear.poly);
          ctx.clip();
          ctx.drawImage(sprite, drawX, drawY, spriteSize, spriteSize);
          ctx.restore();
        }
      } else if (isDrawable(sprite)) {
        // Hand-painted ears_back.webp, paws_tuck.webp, and standard poses render cleanly without cutouts
        ctx.drawImage(sprite, drawX, drawY, spriteSize, spriteSize);
      }
    }

    // Layer 5c: Modular hand-painted open-mouth yawn overlay (fits sitting, crouch & perched poses seamlessly)
    if (
      options.isYawning &&
      options.yawnMouthSprite &&
      options.yawnMouthSprite.complete &&
      options.yawnMouthSprite.naturalWidth > 0 &&
      !options.isDragging &&
      (options.costumeMode === "sitting" || options.costumeMode === "perch")
    ) {
      const anchor =
        options.costumeMode === "perch"
          ? { nx: 0.335, ny: 0.479, scale: 0.81 }
          : options.isSleepCrouch
            ? { nx: 0.484, ny: 0.521, scale: 0.96 }
            : { nx: 0.477, ny: 0.429, scale: 1.0 };
      const patchW = spriteSize * (64 / 288) * anchor.scale;
      const patchH = spriteSize * (52 / 288) * anchor.scale;
      const mx = drawX + spriteSize * anchor.nx - patchW * 0.5;
      const my = drawY + spriteSize * anchor.ny - spriteSize * (5.5 / 288) * anchor.scale;
      ctx.save();
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.drawImage(options.yawnMouthSprite, mx, my, patchW, patchH);
      ctx.restore();
    }

    // Layer 6: Subtle specular glint + localized bell-ring jingle ("只动铃铛不动身子")
    const hasNeckwear = Boolean(
      options.costume &&
        options.costume.neckwear !== "none" &&
        options.costumeMode !== "deep_sleep",
    );
    const bellRingNorm = clamp(options.bellRingSec / 0.75, 0, 1);
    const bellRingEnv =
      bellRingNorm > 0 ? Math.sin((1 - bellRingNorm) * Math.PI) : 0;
    const bellRingWave =
      bellRingNorm > 0
        ? Math.sin((1 - bellRingNorm) * Math.PI * 8.0) * bellRingEnv
        : 0;
    const bellNormX =
      options.costumeMode === "perch"
        ? 0.335
        : options.isWalking && !options.tailSprite
          ? 0.695
          : 0.48;
    const bellNormY =
      options.costumeMode === "perch"
        ? 0.655
        : options.isWalking && !options.tailSprite
          ? 0.675
          : 0.642;
    const bellX = drawX + spriteSize * bellNormX;
    const bellY = drawY + spriteSize * bellNormY;

    if (
      bellRingEnv > 0.02 &&
      (options.costumeMode === "sitting" || options.costumeMode === "perch") &&
      sprite &&
      !(sprite instanceof HTMLImageElement && (!sprite.complete || sprite.naturalWidth <= 0))
    ) {
      const bellR = spriteSize * 0.048;
      if (!hasNeckwear) {
        // Gently swing only the tiny circular bell medallion when the classic collar is uncovered
        ctx.save();
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        ctx.translate(bellX, bellY - bellR * 0.6);
        ctx.rotate(bellRingWave * 0.28);
        ctx.translate(-bellX, -(bellY - bellR * 0.6));
        ctx.beginPath();
        ctx.arc(bellX, bellY, bellR, 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(sprite, drawX, drawY, spriteSize, spriteSize);
        ctx.restore();
      }

      // Delicate antique-gold jingle ring arcs flanking the bell / collar brooch
      ctx.save();
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.strokeStyle = `rgba(243, 213, 128, ${(bellRingEnv * 0.92).toFixed(3)})`;
      ctx.lineWidth = 1.45;
      ctx.lineCap = "round";
      const spread = Math.abs(bellRingWave) * 3.0;
      for (const side of [-1, 1] as const) {
        ctx.beginPath();
        ctx.arc(
          bellX + side * (bellR + 2.5 + spread),
          bellY,
          4.2,
          side < 0 ? Math.PI * 0.68 : -Math.PI * 0.32,
          side < 0 ? Math.PI * 1.32 : Math.PI * 0.32,
        );
        ctx.stroke();
      }
      ctx.restore();
    }

    // Only shine brightly when the bell itself is rung (never triggered by ear clicks / listening emotion)
    const bellSparkle =
      !hasNeckwear && (bellRingEnv > 0.04 || options.isWalking)
        ? Math.max(bellRingEnv * 1.15, 0.35 + 0.35 * Math.sin(frame.timeSec * 6.5))
        : !hasNeckwear
          ? Math.max(0, Math.sin(frame.timeSec * 1.1) - 0.9) * 3.5
          : 0;
    if (bellSparkle > 0.08) {
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      ctx.fillStyle = `rgba(255, 251, 235, ${clamp(bellSparkle * 0.85, 0, 0.9).toFixed(3)})`;
      drawFourPointStar(ctx, bellX + 1.5, bellY - 1.5, 4.2 * bellSparkle, 1.3 * bellSparkle);
    }
    // Layer 6b: Vintage antique-gold ear-flutter motion arcs ("耳朵起飞" & ear click)
    if (earFlutterEnv > 0.04) {
      ctx.save();
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      const earAlpha = clamp(earFlutterEnv * 0.92, 0, 0.92);
      const flutterSpread = Math.abs(earFlapWave) * 5.2;
      const isPerchEars = options.costumeMode === "perch";
      const earArcY = drawY + spriteSize * (isPerchEars ? 0.23 : 0.21) - flutterSpread * 0.55;
      ctx.strokeStyle = `rgba(243, 213, 128, ${earAlpha.toFixed(3)})`;
      ctx.lineWidth = 1.65;
      ctx.lineCap = "round";
      for (const side of [-1, 1] as const) {
        const earNormX = isPerchEars ? (side < 0 ? 0.16 : 0.52) : side < 0 ? 0.21 : 0.79;
        const baseX = drawX + spriteSize * earNormX + side * flutterSpread;
        // Inner & outer delicate motion arcs flanking the ear tips
        ctx.beginPath();
        ctx.arc(
          baseX,
          earArcY,
          5.5,
          side < 0 ? Math.PI * 0.72 : -Math.PI * 0.28,
          side < 0 ? Math.PI * 1.28 : Math.PI * 0.28,
        );
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(
          baseX + side * 3.8,
          earArcY - 2.4,
          8.0,
          side < 0 ? Math.PI * 0.78 : -Math.PI * 0.22,
          side < 0 ? Math.PI * 1.22 : Math.PI * 0.22,
        );
        ctx.stroke();

        // Tiny antique-gold four-point star above each fluttering ear
        ctx.fillStyle = `rgba(255, 244, 198, ${(earAlpha * 0.9).toFixed(3)})`;
        drawFourPointStar(
          ctx,
          baseX + side * 4.5,
          earArcY - 9.5 - flutterSpread * 0.4,
          3.4 * earAlpha,
          1.1 * earAlpha,
        );
      }
      ctx.restore();
    }
    // Layer 6b-2: Facial micro-interactions (single-eye wink, nose scrunch)
    if (options.costumeMode === "sitting") {
      // 1) Single-eye wink: composite ONLY the clicked eye half of the real hand-painted blink sprite
      const winkNorm = clamp(options.winkSec / 0.6, 0, 1);
      if (winkNorm > 0 && options.winkSide && options.blinkSprite) {
        const winkEnv = clamp(Math.sin((1 - winkNorm) * Math.PI) * 1.4, 0, 1);
        const noseSplitX = drawX + spriteSize * 0.478;
        const eyeNx = options.winkSide === "left" ? 0.355 : 0.598;
        const ex = drawX + spriteSize * eyeNx;
        const ey = drawY + spriteSize * 0.365;
        ctx.save();
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        ctx.beginPath();
        if (options.winkSide === "left") {
          ctx.rect(drawX, drawY + spriteSize * 0.24, noseSplitX - drawX, spriteSize * 0.24);
        } else {
          ctx.rect(noseSplitX, drawY + spriteSize * 0.24, drawX + spriteSize - noseSplitX, spriteSize * 0.24);
        }
        ctx.clip();
        ctx.globalAlpha = winkEnv;
        ctx.drawImage(options.blinkSprite, drawX, drawY, spriteSize, spriteSize);
        ctx.restore();

        // Tiny golden wink sparkle at the outer eye corner
        ctx.save();
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        ctx.fillStyle = `rgba(243, 213, 128, ${(winkEnv * 0.92).toFixed(3)})`;
        drawFourPointStar(
          ctx,
          ex + (options.winkSide === "left" ? -spriteSize * 0.088 : spriteSize * 0.088),
          ey - spriteSize * 0.036,
          3.2 * winkEnv,
          1.0 * winkEnv,
        );
        ctx.restore();
      }

      // 3) Nose scrunch ("皱鼻子") when clicking the pink nose
      if (noseNorm > 0) {
        const scrunchEnv = Math.sin((1 - noseNorm) * Math.PI);
        const scrunchWave = Math.sin((1 - noseNorm) * Math.PI * 4.5) * scrunchEnv;
        const nx = drawX + spriteSize * 0.478;
        const ny = drawY + spriteSize * 0.422 - Math.abs(scrunchWave) * 2.2;
        ctx.save();
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        ctx.strokeStyle = `rgba(58, 42, 34, ${(scrunchEnv * 0.85).toFixed(3)})`;
        ctx.lineWidth = Math.max(1.3, spriteSize * 0.012);
        ctx.lineCap = "round";
        // Two cute crinkle ticks on either side of the nose bridge
        for (const side of [-1, 1] as const) {
          ctx.beginPath();
          ctx.moveTo(nx + side * spriteSize * 0.032, ny - spriteSize * 0.018);
          ctx.quadraticCurveTo(
            nx + side * spriteSize * 0.048,
            ny - spriteSize * 0.008 + scrunchWave * 1.2,
            nx + side * spriteSize * 0.036,
            ny + spriteSize * 0.006,
          );
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    // Layer 6b-2.5: Paper-doll Rig socket-anchored costume overlays (hats, monocle, coat/capelet, cuffs, tail ring)
    const paperDollPose: PaperDollPoseMode =
      options.costumeMode === "sitting" && options.isSleepCrouch
        ? "crouch"
        : options.costumeMode === "edge_peek" && options.isVerticalPeek
          ? "vertical_peek"
          : options.costumeMode;
    drawPaperDollCostume(ctx, {
      costume: options.costume,
      poseMode: paperDollPose,
      drawX,
      drawY: accessoryDrawY,
      spriteSize,
      breathWave: body.breathWave,
      pawTuckEnv,
      headSocket: activeHeadSocket,
      perchTailSocket: activePerchTailSocket,
      isStudying: options.isStudying,
      isDrinking: options.isDrinking,
      isPawTucked: options.isPawTucked,
    });

    // Layer 6b-3: Animated whisker twitch ("胡子动") in both sitting & perched poses
    if (options.costumeMode === "sitting" || options.costumeMode === "perch") {
      const whiskerNorm = clamp(options.whiskerTwitchSec / 0.75, 0, 1);
      if (whiskerNorm > 0) {
        const wEnv = Math.sin((1 - whiskerNorm) * Math.PI);
        const wWave = Math.sin((1 - whiskerNorm) * Math.PI * 7.0) * wEnv;
        const isPerchWhiskers = options.costumeMode === "perch";
        const my = drawY + spriteSize * (isPerchWhiskers ? 0.505 : 0.465);
        ctx.save();
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        ctx.strokeStyle = `rgba(246, 239, 226, ${(wEnv * 0.88).toFixed(3)})`;
        ctx.lineWidth = Math.max(1.35, spriteSize * 0.011);
        ctx.lineCap = "round";
        for (const side of [-1, 1] as const) {
          const rootNormX = isPerchWhiskers
            ? side < 0
              ? 0.19
              : 0.48
            : side < 0
              ? 0.28
              : 0.68;
          const rootX = drawX + spriteSize * rootNormX;
          for (const row of [-1, 0, 1] as const) {
            const baseAngle = row * 0.18 + wWave * (0.14 + row * 0.03) * side;
            const len = spriteSize * (row === 0 ? 0.15 : 0.13);
            const ry = my + row * spriteSize * 0.022;
            const endX = rootX + side * Math.cos(baseAngle) * len;
            const endY = ry + Math.sin(baseAngle) * len + wWave * 2.4;
            ctx.beginPath();
            ctx.moveTo(rootX, ry);
            ctx.quadraticCurveTo(
              rootX + side * len * 0.5,
              ry - 1.5 + wWave * 1.4,
              endX,
              endY,
            );
            ctx.stroke();
          }
        }
        // Subtle upturned ":3" smile curve ("三瓣嘴微笑弧度微微上扬") + soft rosy warmth
        const mx = drawX + spriteSize * (isPerchWhiskers ? 0.335 : 0.478);
        const mouthY = drawY + spriteSize * (isPerchWhiskers ? 0.506 : 0.462);
        const smileSpan = spriteSize * 0.046;
        const smileLift = spriteSize * 0.015 * wEnv;
        // Soft cream muzzle highlight so the lifted smile reads cleanly over the base :3 line
        ctx.fillStyle = `rgba(252, 247, 238, ${(wEnv * 0.72).toFixed(3)})`;
        ctx.beginPath();
        ctx.ellipse(mx, mouthY + spriteSize * 0.004, smileSpan * 1.12, spriteSize * 0.022, 0, 0, Math.PI * 2);
        ctx.fill();
        // Crisp warm espresso upturned :3 smile curve
        ctx.strokeStyle = `rgba(52, 34, 24, ${(wEnv * 0.92).toFixed(3)})`;
        ctx.lineWidth = Math.max(1.45, spriteSize * 0.012);
        ctx.lineCap = "round";
        ctx.beginPath();
        ctx.moveTo(mx - smileSpan * 1.05, mouthY - smileLift * 0.9);
        ctx.quadraticCurveTo(
          mx - smileSpan * 0.48,
          mouthY + spriteSize * 0.022,
          mx,
          mouthY - spriteSize * 0.004,
        );
        ctx.quadraticCurveTo(
          mx + smileSpan * 0.48,
          mouthY + spriteSize * 0.022,
          mx + smileSpan * 1.05,
          mouthY - smileLift * 0.9,
        );
        ctx.stroke();
        // Delicate rosy corner blush accents
        ctx.fillStyle = `rgba(232, 128, 134, ${(wEnv * 0.36).toFixed(3)})`;
        for (const side of [-1, 1] as const) {
          ctx.beginPath();
          ctx.ellipse(
            mx + side * spriteSize * 0.088,
            mouthY - spriteSize * 0.004,
            spriteSize * 0.026,
            spriteSize * 0.014,
            0,
            0,
            Math.PI * 2,
          );
          ctx.fill();
        }
        ctx.restore();
      }
    }
    // Layer 6c: Subtle antique-gold inward tuck accents when front paws retract ("缩爪子")
    if (pawTuckEnv > 0.06) {
      ctx.save();
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      const pawAlpha = clamp(pawTuckEnv * 0.72, 0, 0.72);
      const isPerchPaws = options.costumeMode === "perch";
      const pawArcY = drawY + spriteSize * (isPerchPaws ? 0.84 : 0.87) - pawTuckEnv * 3.5;
      ctx.strokeStyle = `rgba(243, 213, 128, ${pawAlpha.toFixed(3)})`;
      ctx.lineWidth = 1.4;
      ctx.lineCap = "round";
      for (const side of [-1, 1] as const) {
        const baseX =
          drawX +
          spriteSize * (isPerchPaws ? (side < 0 ? 0.18 : 0.50) : side < 0 ? 0.36 : 0.63);
        ctx.beginPath();
        ctx.arc(
          baseX,
          pawArcY,
          4.2,
          side < 0 ? Math.PI * 0.15 : Math.PI * 0.55,
          side < 0 ? Math.PI * 0.45 : Math.PI * 0.85,
        );
        ctx.stroke();
      }
      ctx.restore();
    }
    // Layer 6c-2: Antique-gold tail-swish motion arcs when clicking tail in perch/bottom-edge pose
    if (perchTailEnv > 0.04) {
      ctx.save();
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
      const tailAlpha = clamp(perchTailEnv * 0.92, 0, 0.92);
      const swishSpread = Math.abs(perchTailWave) * 5.2;
      const tailX = drawX + spriteSize * 0.84 + swishSpread;
      const tailY = drawY + spriteSize * 0.72 + perchTailWave * 3.0;
      ctx.strokeStyle = `rgba(243, 213, 128, ${tailAlpha.toFixed(3)})`;
      ctx.lineWidth = 1.6;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(tailX, tailY, 6.2, -Math.PI * 0.36, Math.PI * 0.34);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(tailX + 4.2, tailY - 2.0, 9.0, -Math.PI * 0.32, Math.PI * 0.28);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();

    // 2s-c. Subtle streaming micro-equalizer below paws when speaking/streaming
    if (options.isStreaming) {
      ctx.save();
      const barCount = 5;
      const spacing = 4.8;
      const baseY = spriteSize * 0.43;
      for (let i = 0; i < barCount; i += 1) {
        const idx = i - (barCount - 1) / 2;
        const amp =
          0.35 + 0.65 * Math.abs(Math.sin(frame.timeSec * 8.5 + i * 0.95));
        const barH = 2.2 + amp * 4.2;
        ctx.fillStyle = rgbToCss(palette.eyeRgb, 0.78 + amp * 0.22);
        traceRoundedRect(ctx, idx * spacing - 1, baseY - barH * 0.5, 2.2, barH, 1.1);
        ctx.fill();
      }
      ctx.restore();
    }

    // 2s-d. Floating emotion micro-effects (Zzz only when eyes are closed and no dream bubble is showing)
    const hasDreamBubble = Boolean(
      isDeepSleepMode && options.dreamBubble && !options.isDragging,
    );
    const eyesClosedForSleep =
      isDeepSleepMode ||
      (options.costumeMode === "sitting" &&
        (options.drowsyEyelidProgress >= 0.72 || Boolean(options.isBlinking)));
    drawEmotionEffects(ctx, frame, g, {
      suppressZzz: !eyesClosedForSleep || hasDreamBubble,
    });

    // 2s-d2. Cute silent dream bubble ("做梦泡泡") during deep sleep
    if (isDeepSleepMode && options.dreamBubble && !options.isDragging) {
      const p = clamp(options.dreamBubble.progress, 0, 1);
      const fadeIn = clamp(p / 0.18, 0, 1);
      const fadeOut = clamp((1 - p) / 0.24, 0, 1);
      const alpha = fadeIn * fadeOut * 0.94;
      if (alpha > 0.02) {
        const floatY = -p * g.unit * 0.08 + Math.sin(p * Math.PI * 2.5) * 1.6;
        const bx = -g.bodyW * 0.34;
        const by = -g.bodyH * 0.56 + floatY;

        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.shadowColor = "rgba(91, 70, 54, 0.16)";
        ctx.shadowBlur = 5;
        ctx.shadowOffsetY = 2;

        // Thought trail dots
        ctx.fillStyle = "rgba(255, 250, 240, 0.95)";
        ctx.strokeStyle = "rgba(176, 146, 114, 0.75)";
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        ctx.arc(bx + 13, by + 18, 2.3, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(bx + 8, by + 12, 3.6, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        // Main soft dream cloud
        ctx.beginPath();
        ctx.ellipse(bx, by, 14.5, 11.2, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        // Tiny icon inside dream bubble (fish / music / heart)
        ctx.shadowBlur = 0;
        ctx.shadowOffsetY = 0;
        if (options.dreamBubble.icon === "fish") {
          ctx.fillStyle = "#d4a24c";
          ctx.strokeStyle = "#7c5822";
          ctx.lineWidth = 0.9;
          // Fish body
          ctx.beginPath();
          ctx.ellipse(bx - 1.5, by, 5.2, 3.1, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          // Fish tail
          ctx.beginPath();
          ctx.moveTo(bx + 3.2, by);
          ctx.lineTo(bx + 7.2, by - 3.0);
          ctx.lineTo(bx + 7.2, by + 3.0);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
          // Tiny eye dot
          ctx.fillStyle = "#3a2a20";
          ctx.beginPath();
          ctx.arc(bx - 3.6, by - 0.5, 0.85, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.font = `700 12px "Georgia", Inter, serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillStyle =
            options.dreamBubble.icon === "heart" ? "#e57a8a" : "#c6923a";
          ctx.fillText(options.dreamBubble.icon === "heart" ? "♥" : "♪", bx, by + 0.5);
        }
        ctx.restore();
      }
    }

    // 2s-e. Subtle quiet-mode badge when dndMode is active (omitted in deep sleep where Zzz suffices)
    if (options.dndMode && !isDeepSleepMode) {
      drawDndBadge(ctx, g);
    }

    ctx.restore(); // end companion body transform

    // 3. Subtle local pat-ripple rings in canvas space (warm antique-gold shimmer)
    for (const ripple of options.ripples) {
      const p = clamp(ripple.ageSec / PAT_RIPPLE_DURATION_SEC, 0, 1);
      const radius = 6 + p * 22;
      const alpha = (1 - p) * 0.52;
      ctx.save();
      ctx.beginPath();
      ctx.arc(ripple.x, ripple.y, radius, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(218, 184, 92, ${alpha.toFixed(3)})`;
      ctx.lineWidth = 1.5 * (1 - p * 0.45);
      ctx.stroke();
      ctx.restore();
    }

    // 4. Floating interactive particles — vintage NOVA Theater painted vector icons
    for (const pt of options.particles) {
      const progress = clamp(pt.ageSec / Math.max(pt.maxAgeSec, 0.1), 0, 1);
      const alpha = progress < 0.2 ? progress / 0.2 : 1 - (progress - 0.2) / 0.8;
      const scale = 0.78 + 0.32 * Math.sin(progress * Math.PI);
      const sz = pt.size * scale;
      ctx.save();
      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.translate(pt.x, pt.y);

      if (pt.symbol === "🐟") {
        // Vintage antique-gold & bronze painted fish treat (replaces plain OS emoji)
        const r = sz * 0.52;
        ctx.rotate(-0.18 + Math.sin(progress * Math.PI * 2) * 0.12);
        ctx.fillStyle = "#d9a94e";
        ctx.strokeStyle = "#4b3326";
        ctx.lineWidth = 1.35;
        // Fish tail fin
        ctx.beginPath();
        ctx.moveTo(-r * 0.65, 0);
        ctx.lineTo(-r * 1.28, -r * 0.56);
        ctx.lineTo(-r * 1.12, 0);
        ctx.lineTo(-r * 1.28, r * 0.56);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        // Fish body oval
        ctx.beginPath();
        ctx.ellipse(r * 0.08, 0, r * 0.88, r * 0.52, 0, 0, Math.PI * 2);
        const fGrad = ctx.createLinearGradient(0, -r * 0.5, 0, r * 0.5);
        fGrad.addColorStop(0, "#f5dc93");
        fGrad.addColorStop(0.55, "#cfa049");
        fGrad.addColorStop(1, "#9a6c2c");
        ctx.fillStyle = fGrad;
        ctx.fill();
        ctx.stroke();
        // Tiny dark eye & gill arc
        ctx.fillStyle = "#3a241b";
        ctx.beginPath();
        ctx.arc(r * 0.54, -r * 0.1, Math.max(1.1, r * 0.11), 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.arc(r * 0.22, 0, r * 0.26, -0.7, 0.7);
        ctx.strokeStyle = "#5c3d28";
        ctx.lineWidth = 1.0;
        ctx.stroke();
      } else if (pt.symbol === "♥") {
        // Deep crimson velvet heart with antique-gold outline
        const s = sz * 0.48;
        ctx.beginPath();
        ctx.moveTo(0, s * 0.85);
        ctx.bezierCurveTo(-s * 1.25, s * 0.15, -s * 1.15, -s * 0.95, 0, -s * 0.28);
        ctx.bezierCurveTo(s * 1.15, -s * 0.95, s * 1.25, s * 0.15, 0, s * 0.85);
        ctx.closePath();
        const hGrad = ctx.createRadialGradient(-s * 0.25, -s * 0.25, s * 0.1, 0, 0, s * 1.2);
        hGrad.addColorStop(0, "#d44b5e");
        hGrad.addColorStop(1, "#7f1d2d");
        ctx.fillStyle = hGrad;
        ctx.fill();
        ctx.strokeStyle = "#e6c26e";
        ctx.lineWidth = 1.15;
        ctx.stroke();
      } else if (pt.symbol === "✦") {
        // Radiant antique-gold NOVA eight-pointed star
        const outer = sz * 0.56;
        const inner = outer * 0.24;
        ctx.fillStyle = "#f2d680";
        ctx.strokeStyle = "#7c5b1e";
        ctx.lineWidth = 0.85;
        drawFourPointStar(ctx, 0, 0, outer, inner);
        ctx.stroke();
        ctx.rotate(Math.PI / 4);
        drawFourPointStar(ctx, 0, 0, outer * 0.62, inner * 0.72);
      } else {
        ctx.font = `700 ${Math.round(sz)}px "Georgia", "PingFang SC", serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillStyle = pt.color === "rgba(148, 163, 184, 0.72)"
          ? "rgba(212, 175, 55, 0.55)"
          : "#e6c26e";
        ctx.fillText(pt.symbol, 0, 0);
      }
      ctx.restore();
    }
    return;
  }

  // Subtle ambient streaming aura around companion while speaking/streaming
  if (options.isStreaming) {
    const pulse = 0.5 + 0.5 * Math.sin(frame.timeSec * 6.0);
    const auraPad = 5 + pulse * 3.5;
    ctx.save();
    traceRoundedRect(
      ctx,
      -g.bodyW * 0.5 - auraPad,
      -g.bodyH * 0.5 - auraPad,
      g.bodyW + auraPad * 2,
      g.bodyH + auraPad * 2,
      g.bodyR + auraPad * 0.6,
    );
    ctx.strokeStyle = rgbToCss(palette.glowRgb, 0.22 + pulse * 0.26);
    ctx.lineWidth = 2.0;
    ctx.stroke();
    ctx.restore();
  }

  // 2a. Wagging cow-cat tail behind body
  ctx.save();
  const tailSpeed =
    frame.emotion === "happy" || frame.emotion === "shy" || options.isStreaming
      ? 6.4
      : frame.emotion === "sleepy"
        ? 1.1
        : 2.8;
  const tailAmp =
    frame.emotion === "happy" || options.isStreaming ? 0.38 : 0.22;
  const tailWag = Math.sin(frame.timeSec * tailSpeed) * tailAmp;
  const tailBaseX = g.bodyW * 0.34;
  const tailBaseY = g.bodyH * 0.44;
  const tailTipX = tailBaseX + g.bodyW * (0.28 + tailWag * 0.28);
  const tailTipY = tailBaseY - g.bodyH * (0.34 + Math.abs(tailWag) * 0.12);
  ctx.beginPath();
  ctx.moveTo(tailBaseX, tailBaseY);
  ctx.bezierCurveTo(
    tailBaseX + g.bodyW * 0.26,
    tailBaseY + g.bodyH * 0.08,
    tailTipX + g.bodyW * 0.08,
    tailTipY + g.bodyH * 0.22,
    tailTipX,
    tailTipY,
  );
  ctx.strokeStyle = "#181d29";
  ctx.lineWidth = Math.max(7, g.unit * 0.052);
  ctx.lineCap = "round";
  ctx.stroke();

  // Cute white cow-cat tail tip highlight
  ctx.beginPath();
  ctx.arc(tailTipX, tailTipY, Math.max(3.2, g.unit * 0.023), 0, Math.PI * 2);
  ctx.fillStyle = "#f8fafc";
  ctx.fill();
  ctx.restore();

  // 2b. Compact plump cat torso + front paws + collar bell
  ctx.save();
  const torsoW = g.bodyW * 0.68;
  const torsoH = g.bodyH * 0.46;
  const torsoY = g.bodyH * 0.48;

  ctx.beginPath();
  ctx.ellipse(0, torsoY, torsoW * 0.5, torsoH * 0.52, 0, 0, Math.PI * 2);
  ctx.fillStyle = "#f8fafc";
  ctx.shadowColor = "rgba(15, 23, 42, 0.28)";
  ctx.shadowBlur = 10;
  ctx.shadowOffsetY = 3;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;

  // Clip torso to draw cow-cat side black patch
  ctx.save();
  ctx.clip();
  ctx.beginPath();
  ctx.ellipse(
    -torsoW * 0.34,
    torsoY - torsoH * 0.05,
    torsoW * 0.32,
    torsoH * 0.46,
    -0.25,
    0,
    Math.PI * 2,
  );
  ctx.fillStyle = "#181d29";
  ctx.fill();
  ctx.restore();

  ctx.beginPath();
  ctx.ellipse(0, torsoY, torsoW * 0.5, torsoH * 0.52, 0, 0, Math.PI * 2);
  ctx.strokeStyle = "#1e293b";
  ctx.lineWidth = 1.6;
  ctx.stroke();

  // Two cute little white front paws resting in front
  for (const side of [-1, 1] as const) {
    const px = side * torsoW * 0.23;
    const py = torsoY + torsoH * 0.34;
    ctx.beginPath();
    ctx.ellipse(px, py, torsoW * 0.145, torsoH * 0.19, side * 0.15, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.strokeStyle = "#1e293b";
    ctx.lineWidth = 1.3;
    ctx.stroke();
  }

  // Cute collar ribbon + glowing status bell
  const collarY = g.bodyH * 0.41;
  ctx.beginPath();
  ctx.moveTo(-torsoW * 0.32, collarY - 1);
  ctx.quadraticCurveTo(0, collarY + 5.5, torsoW * 0.32, collarY - 1);
  ctx.strokeStyle = "#ef4444";
  ctx.lineWidth = Math.max(3.4, g.unit * 0.022);
  ctx.lineCap = "round";
  ctx.stroke();

  const bellR = Math.max(4.0, g.unit * 0.027);
  const bellPulse = options.isStreaming
    ? 1 + 0.16 * Math.sin(frame.timeSec * 8.0)
    : 1;
  ctx.beginPath();
  ctx.arc(0, collarY + 5.5, bellR * bellPulse, 0, Math.PI * 2);
  ctx.fillStyle = options.connected ? "#fbbf24" : "#94a3b8";
  ctx.shadowColor = options.connected
    ? rgbToCss(palette.glowRgb, 0.7)
    : "rgba(248, 113, 113, 0.6)";
  ctx.shadowBlur = options.connected ? 8 : 5;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.strokeStyle = options.connected ? "#b45309" : "#ef4444";
  ctx.lineWidth = 1.1;
  ctx.stroke();
  ctx.restore();

  // 2c. Pointed cow-cat ears (with subtle twitch & soft pink inner triangles)
  const earTwitch =
    frame.emotion === "listening" || frame.emotion === "surprised"
      ? Math.sin(frame.timeSec * 9.0) * 0.06
      : frame.emotion === "sleepy"
        ? -0.14
        : Math.sin(frame.timeSec * 1.9) * 0.02;

  for (const side of [-1, 1] as const) {
    ctx.save();
    const earBaseX = side * g.bodyW * 0.28;
    const earBaseY = -g.bodyH * 0.34;
    ctx.translate(earBaseX, earBaseY);
    ctx.rotate(side * (0.24 - earTwitch));

    const ew = g.bodyW * 0.28;
    const eh = g.bodyH * 0.42;

    // Outer ear triangle with soft rounded tip
    ctx.beginPath();
    ctx.moveTo(-ew * 0.55, eh * 0.28);
    ctx.quadraticCurveTo(-ew * 0.28, -eh * 0.65, 0, -eh * 0.72);
    ctx.quadraticCurveTo(ew * 0.28, -eh * 0.65, ew * 0.55, eh * 0.28);
    ctx.closePath();
    ctx.fillStyle = "#181d29"; // Cow-cat black ears
    ctx.fill();
    ctx.strokeStyle = "#1e293b";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Soft pink inner ear
    ctx.beginPath();
    ctx.moveTo(-ew * 0.28, eh * 0.16);
    ctx.quadraticCurveTo(0, -eh * 0.44, 0, -eh * 0.44);
    ctx.quadraticCurveTo(ew * 0.14, -eh * 0.2, ew * 0.28, eh * 0.16);
    ctx.closePath();
    ctx.fillStyle = "#f9a8d4";
    ctx.fill();
    ctx.restore();
  }

  // 2d. Main plump cow-cat head with signature black-and-white tuxedo patches
  ctx.save();
  const headRx = g.bodyW * 0.52;
  const headRy = g.bodyH * 0.48;
  const headGrad = ctx.createRadialGradient(
    -headRx * 0.15,
    -headRy * 0.25,
    headRx * 0.1,
    0,
    0,
    headRx * 1.15,
  );
  headGrad.addColorStop(0, "#ffffff");
  headGrad.addColorStop(0.72, "#f8fafc");
  headGrad.addColorStop(1, "#e2e8f0");

  ctx.beginPath();
  ctx.ellipse(0, 0, headRx, headRy, 0, 0, Math.PI * 2);
  ctx.fillStyle = headGrad;
  ctx.shadowColor = "rgba(15, 23, 42, 0.34)";
  ctx.shadowBlur = 12;
  ctx.shadowOffsetY = 4;
  ctx.fill();
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;

  // Clip to head ellipse to paint classic cow-cat black spots
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(0, 0, headRx, headRy, 0, 0, Math.PI * 2);
  ctx.clip();

  // Left forehead asymmetrical cow-cat black cap ("偏分刘海")
  ctx.beginPath();
  ctx.ellipse(
    -headRx * 0.48,
    -headRy * 0.56,
    headRx * 0.68,
    headRy * 0.62,
    -0.28,
    0,
    Math.PI * 2,
  );
  ctx.fillStyle = "#181d29";
  ctx.fill();

  // Smaller right-top cow-cat ear-side patch
  ctx.beginPath();
  ctx.ellipse(
    headRx * 0.58,
    -headRy * 0.62,
    headRx * 0.44,
    headRy * 0.42,
    0.32,
    0,
    Math.PI * 2,
  );
  ctx.fillStyle = "#181d29";
  ctx.fill();

  // Playful little cow spot on the lower-right cheek edge
  ctx.beginPath();
  ctx.ellipse(
    headRx * 0.78,
    headRy * 0.34,
    headRx * 0.22,
    headRy * 0.26,
    0.4,
    0,
    Math.PI * 2,
  );
  ctx.fillStyle = "#181d29";
  ctx.fill();
  ctx.restore(); // end cow-cat spot clip

  // Crisp outer outline so the white cat head pops on light AND dark wallpapers
  ctx.beginPath();
  ctx.ellipse(0, 0, headRx, headRy, 0, 0, Math.PI * 2);
  ctx.strokeStyle = "#1e293b";
  ctx.lineWidth = 1.7;
  ctx.stroke();
  ctx.restore();

  // 2e. Expressive cat face details with subtle pitch/yaw parallax
  const faceShiftX = body.headYawRad * g.bodyW * 0.085;
  const faceShiftY = body.headPitchRad * g.bodyH * 0.085;

  ctx.save();
  ctx.translate(faceShiftX, faceShiftY);

  // Cheek blush & shy stripes
  drawBlush(ctx, frame, g);

  // Expressive cat eyes (high-contrast obsidian pupils on creamy-white face)
  const eyeOffsetX = g.visorW * 0.235 * frame.face.eyeSpacing;
  const eyeCenterY = -g.visorH * 0.05;
  const baseEyeW = g.visorW * 0.205;
  const baseEyeH = g.visorH * 0.4;
  const catEyeRgb: RgbTuple =
    frame.emotion === "dizzy" ? [217, 119, 6] : [24, 32, 48];
  const catEyeGlow: RgbTuple = palette.glowRgb;

  drawEye(
    ctx,
    frame.leftEye,
    -eyeOffsetX,
    eyeCenterY,
    baseEyeW,
    baseEyeH,
    catEyeRgb,
    catEyeGlow,
    frame.face.eyeGlowIntensity * 0.35,
  );
  drawEye(
    ctx,
    frame.rightEye,
    eyeOffsetX,
    eyeCenterY,
    baseEyeW,
    baseEyeH,
    catEyeRgb,
    catEyeGlow,
    frame.face.eyeGlowIntensity * 0.35,
  );

  // Pink cat nose, :3 cat mouth & whiskers
  drawMouth(ctx, frame, g);

  // Subtle streaming micro-equalizer under chin when speaking/streaming
  if (options.isStreaming) {
    ctx.save();
    const barCount = 5;
    const spacing = 4.6;
    const baseY = g.visorH * 0.44;
    for (let i = 0; i < barCount; i += 1) {
      const idx = i - (barCount - 1) / 2;
      const amp = 0.35 + 0.65 * Math.abs(Math.sin(frame.timeSec * 8.5 + i * 0.95));
      const barH = 2.0 + amp * 3.8;
      ctx.fillStyle = rgbToCss(palette.eyeRgb, 0.72 + amp * 0.25);
      traceRoundedRect(ctx, idx * spacing - 1, baseY - barH * 0.5, 2, barH, 1);
      ctx.fill();
    }
    ctx.restore();
  }

  ctx.restore(); // end face shift

  // 2f. Floating emotion micro-effects (listening waves, thinking dots, Zzz, dizzy stars, sparks)
  drawEmotionEffects(ctx, frame, g);

  // 2g. Subtle DND badge when dndMode is active
  if (options.dndMode) {
    drawDndBadge(ctx, g);
  }

  ctx.restore(); // end companion body transform

  // 3. Subtle local pat-ripple rings in canvas space
  for (const ripple of options.ripples) {
    const p = clamp(ripple.ageSec / PAT_RIPPLE_DURATION_SEC, 0, 1);
    const radius = 6 + p * 24;
    const alpha = (1 - p) * 0.55;
    ctx.save();
    ctx.beginPath();
    ctx.arc(ripple.x, ripple.y, radius, 0, Math.PI * 2);
    ctx.strokeStyle = rgbToCss(palette.eyeRgb, alpha);
    ctx.lineWidth = 1.6 * (1 - p * 0.5);
    ctx.stroke();
    ctx.restore();
  }
}

/* --------------------------------------------------------------------------
   PetCanvas React Component
   -------------------------------------------------------------------------- */

export function PetCanvas({
  emotion,
  action,
  actionTriggerKey,
  dndMode = false,
  connected = true,
  isStreaming = false,
  isDragging = false,
  dragPose = "scruff",
  edgePeek = null,
  costume,
  isWalking = false,
  isRunning = false,
  isPerched = false,
  sleepStage = "awake",
  sleepPhase = "none",
  deepSleepPose = "curl",
  idlePosture = "sit",
  isYawning = false,
  isRestingEyes = false,
  facingDir = 1,
  walkPhaseRad = 0,
  walkCadence = 6.0,
  isFishTeaseMode = false,
  feedTriggerKey = 0,
  tailThumpTriggerKey = 0,
  grumpyPoutTriggerKey = 0,
  isSulking = false,
  isFocusStudy = false,
  studyMilestoneTriggerKey = 0,
  isDrinking = false,
  width = DEFAULT_PET_CANVAS_WIDTH,
  height = DEFAULT_PET_CANVAS_HEIGHT,
  className,
  onPetHead,
  onTouchZone,
  onRubHead,
  onDragStart,
  onContextMenu,
  onHoverCharacterChange,
}: PetCanvasProps): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [controller] = useState<PetAnimationController>(
    () => new PetAnimationController(emotion),
  );
  const lastActionKeyRef = useRef<number | null>(null);
  const lastFeedKeyRef = useRef<number>(feedTriggerKey);
  const lastTailThumpKeyRef = useRef<number>(tailThumpTriggerKey);
  const lastGrumpyPoutKeyRef = useRef<number>(grumpyPoutTriggerKey);
  const lastStudyMilestoneKeyRef = useRef<number>(studyMilestoneTriggerKey);

  // Mutable refs read inside 60fps rAF loop without restarting the loop
  const renderOptsRef = useRef({
    dndMode,
    connected,
    isStreaming,
    isDragging,
    dragPose,
    edgePeek,
    costume,
    isWalking,
    isRunning,
    isPerched,
    sleepStage,
    sleepPhase,
    deepSleepPose,
    idlePosture,
    isYawning,
    isRestingEyes,
    facingDir,
    walkPhaseRad,
    walkCadence,
    isFishTeaseMode,
    isSulking,
    isFocusStudy,
    isDrinking,
  });
  renderOptsRef.current = {
    dndMode,
    connected,
    isStreaming,
    isDragging,
    dragPose,
    edgePeek,
    costume,
    isWalking,
    isRunning,
    isPerched,
    sleepStage,
    sleepPhase,
    deepSleepPose,
    idlePosture,
    isYawning,
    isRestingEyes,
    facingDir,
    walkPhaseRad,
    walkCadence,
    isFishTeaseMode,
    isSulking,
    isFocusStudy,
    isDrinking,
  };

  const sizeRef = useRef({ width, height });
  sizeRef.current = { width, height };

  const hoverRef = useRef(false);
  const pointerTrackRef = useRef<PointerTrackState | null>(null);
  const suppressNextClickRef = useRef(false);
  const lastHeadTapMsRef = useRef(0);
  const ripplesRef = useRef<PatRipple[]>([]);
  const particlesRef = useRef<FloatingParticle[]>([]);
  const rubStateRef = useRef<{
    lastX: number | null;
    travel: number;
    lastResetMs: number;
    lastTriggerMs: number;
  }>({ lastX: null, travel: 0, lastResetMs: 0, lastTriggerMs: 0 });

  const [cursorMode, setCursorMode] = useState<"default" | "pointer" | "grabbing">(
    "default",
  );

  const spawnParticles = useCallback(
    (
      x: number,
      y: number,
      specs: Array<{ symbol: string; color: string; size?: number }>,
    ) => {
      const created: FloatingParticle[] = specs.map((spec, idx) => ({
        x: x + (idx - (specs.length - 1) * 0.5) * 14 + (Math.random() - 0.5) * 8,
        y: y - idx * 4,
        vx: (Math.random() - 0.5) * 26,
        vy: -(34 + Math.random() * 22),
        symbol: spec.symbol,
        color: spec.color,
        size: spec.size ?? 15,
        ageSec: 0,
        maxAgeSec: 0.95 + Math.random() * 0.25,
      }));
      particlesRef.current = [...particlesRef.current.slice(-16), ...created];
    },
    [],
  );

  // Preload illustrated cow-cat PNG sprites on mount
  useEffect(() => {
    preloadCowCatSprites();
  }, []);

  // Sync authoritative emotion changes
  useEffect(() => {
    controller.setEmotion(emotion);
  }, [controller, emotion]);

  // Trigger one-shot action whenever actionTriggerKey changes
  useEffect(() => {
    if (lastActionKeyRef.current !== actionTriggerKey) {
      lastActionKeyRef.current = actionTriggerKey;
      if (action !== "none") {
        controller.triggerAction(action);
        if (action === "nod") {
          if (isPerched) {
            earFlutterRef.current = 0.55;
          } else {
            headPatRef.current = 0.65;
          }
        } else if (action === "wiggle") {
          if (isPerched) {
            earFlutterRef.current = 0.55;
          } else {
            curiousTiltRef.current = 0.72;
          }
        }
      }
    }
  }, [action, actionTriggerKey, controller, isPerched]);

  const earFlutterRef = useRef<number>(0);
  const tailFlickRef = useRef<number>(0);
  const tailThumpRef = useRef<number>(0);
  useEffect(() => {
    if (tailThumpTriggerKey !== lastTailThumpKeyRef.current) {
      lastTailThumpKeyRef.current = tailThumpTriggerKey;
      tailThumpRef.current = 2.1;
      tailFlickRef.current = 0;
    }
  }, [tailThumpTriggerKey]);
  const grumpyPoutRef = useRef<number>(0);
  useEffect(() => {
    if (grumpyPoutTriggerKey !== lastGrumpyPoutKeyRef.current) {
      lastGrumpyPoutKeyRef.current = grumpyPoutTriggerKey;
      grumpyPoutRef.current = 1.9;
    }
  }, [grumpyPoutTriggerKey]);
  const pawShakeRef = useRef<number>(0);
  const hindJumpRef = useRef<number>(0);
  const headPatRef = useRef<number>(0);
  const chinPurrRef = useRef<number>(0);
  const bellRingRef = useRef<number>(0);
  const curiousTiltRef = useRef<number>(0);
  const winkRef = useRef<{ side: "left" | "right" | null; remainingSec: number }>({
    side: null,
    remainingSec: 0,
  });
  const noseScrunchRef = useRef<number>(0);
  const whiskerTwitchRef = useRef<number>(0);
  const drowsyEyelidProgressRef = useRef<number>(0);
  const undressShimmerRef = useRef<number>(0);
  const wakeStretchRef = useRef<number>(0);

  // Trigger cozy shimmer + wiggle when entering undressing, or stretch + sunrise sparkles on waking_up
  useEffect(() => {
    if (sleepPhase === "undressing") {
      undressShimmerRef.current = 0.95;
      spawnParticles(width * 0.5, height * 0.44, [
        { symbol: "✦", color: "#f3d580", size: 15 },
        { symbol: "✦", color: "#fde047", size: 12 },
        { symbol: "♪", color: "#d4af37", size: 14 },
      ]);
    } else if (sleepPhase === "waking_up") {
      wakeStretchRef.current = 1.05;
      drowsyEyelidProgressRef.current = 1;
      spawnParticles(width * 0.5, height * 0.42, [
        { symbol: "✦", color: "#f3d580", size: 14 },
        { symbol: "♥", color: "#fb7185", size: 13 },
      ]);
    } else if (sleepPhase === "none") {
      undressShimmerRef.current = 0;
      wakeStretchRef.current = 0;
    }
  }, [height, sleepPhase, spawnParticles, width]);

  // Spawn fish treat + heart particles and trigger "耳朵起飞" ear flutter whenever user feeds the cat
  useEffect(() => {
    if (feedTriggerKey !== lastFeedKeyRef.current) {
      lastFeedKeyRef.current = feedTriggerKey;
      tailThumpRef.current = 0;
      grumpyPoutRef.current = 0;
      earFlutterRef.current = 0.78;
      spawnParticles(width * 0.5, height * 0.42, [
        { symbol: "🐟", color: "#e6c26e", size: 20 },
        { symbol: "♥", color: "#fb7185", size: 14 },
        { symbol: "✦", color: "#f3d580", size: 13 },
      ]);
    }
  }, [feedTriggerKey, height, spawnParticles, width]);

  // Spawn quiet floating sparkles on 30-min Focus Study milestones (silent, non-disruptive)
  useEffect(() => {
    if (studyMilestoneTriggerKey !== lastStudyMilestoneKeyRef.current) {
      lastStudyMilestoneKeyRef.current = studyMilestoneTriggerKey;
      spawnParticles(width * 0.5, height * 0.34, [
        { symbol: "✦", color: "#f3d580", size: 14 },
        { symbol: "📖", color: "#e6c26e", size: 15 },
      ]);
    }
  }, [studyMilestoneTriggerKey, height, spawnParticles, width]);

  // Spawn gentle water-drop sparkles when the cat starts drinking from its goblet
  useEffect(() => {
    if (isDrinking) {
      spawnParticles(width * 0.5, height * 0.44, [
        { symbol: "💧", color: "#7dd3fc", size: 14 },
        { symbol: "✦", color: "#f3d580", size: 12 },
      ]);
    }
  }, [isDrinking, height, spawnParticles, width]);

  // Ensure click-through state resets cleanly on unmount
  useEffect(() => {
    return () => {
      if (hoverRef.current) {
        hoverRef.current = false;
        onHoverCharacterChange?.(false);
      }
    };
  }, [onHoverCharacterChange]);

  // 60fps high-DPI requestAnimationFrame render loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }

    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      return;
    }
    if (!ctx) {
      return;
    }

    let rafId = 0;
    let lastTimeMs: number | null = null;
    let cancelled = false;
    let dreamTwitchSec = 0;
    let dreamBubble: { ageSec: number; maxAgeSec: number; icon: "fish" | "music" | "heart" } | null =
      null;
    let nextDreamCountdownSec = 10 + Math.random() * 8;

    // Smooth sprite cross-fade state (only for emotion-to-emotion transitions;
    // pixel-aligned idle <-> blink swaps directly with zero alpha dip).
    let activeSprite: CanvasImageSource | null = null;
    let activeEmotion: Emotion | null = null;
    let prevSprite: CanvasImageSource | null = null;
    let prevCostumeMode: CostumeRenderMode | null = null;
    let blendProgress = 1;
    let blendDurationSec = 0.16;
    let settleProgress = 0;
    let poseTransitionKind: "none" | "to_perch" | "from_perch" | "to_deep_sleep" = "none";
    let poseTransitionProgress = 1;
    let poseTransitionDurationSec = 0.38;
    let walkPuffTimerSec = 0;
    let smoothWalkPhaseRad = 0;

    // Autonomous idle micro-behavior scheduler (look-around / head-tilt / playful micro-hop)
    let nextMicroBehaviorSec = 22 + Math.random() * 14;
    let microTimerSec = 0;
    let activeMicroKind: "none" | "look_around" | "head_tilt" = "none";
    let activeMicroAgeSec = 0;
    let activeMicroDurationSec = 0;
    let activeMicroDir = 1;

    const renderFrame = (nowMs: number) => {
      if (cancelled) {
        return;
      }

      const optsPeek = renderOptsRef.current;
      const curFramePeek = controller.getCurrentFrame();
      const isHighMotion =
        optsPeek.isWalking ||
        optsPeek.isDragging ||
        optsPeek.isStreaming ||
        optsPeek.isFishTeaseMode ||
        optsPeek.isDrinking ||
        hoverRef.current ||
        particlesRef.current.length > 0 ||
        ripplesRef.current.length > 0 ||
        earFlutterRef.current > 0 ||
        tailFlickRef.current > 0 ||
        tailThumpRef.current > 0 ||
        grumpyPoutRef.current > 0 ||
        pawShakeRef.current > 0 ||
        hindJumpRef.current > 0 ||
        headPatRef.current > 0 ||
        chinPurrRef.current > 0 ||
        bellRingRef.current > 0 ||
        curiousTiltRef.current > 0 ||
        winkRef.current.remainingSec > 0 ||
        noseScrunchRef.current > 0 ||
        whiskerTwitchRef.current > 0 ||
        undressShimmerRef.current > 0 ||
        optsPeek.sleepPhase !== "none" ||
        blendProgress < 0.995 ||
        poseTransitionProgress < 0.995 ||
        activeMicroKind !== "none" ||
        curFramePeek.activeAction !== "none";
      const minFrameIntervalMs = isHighMotion
        ? 0
        : optsPeek.sleepStage === "deep" && curFramePeek.emotion === "sleepy"
          ? 100
          : 41;
      if (lastTimeMs !== null && nowMs - lastTimeMs < minFrameIntervalMs) {
        rafId = window.requestAnimationFrame(renderFrame);
        return;
      }

      const dtSec =
        lastTimeMs === null
          ? 1 / 60
          : clamp((nowMs - lastTimeMs) / 1000, 0, 0.12);
      lastTimeMs = nowMs;

      const { width: logicalW, height: logicalH } = sizeRef.current;
      const dpr = clamp(
        typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
        1,
        MAX_DPR,
      );
      const targetPixelW = Math.max(1, Math.round(logicalW * dpr));
      const targetPixelH = Math.max(1, Math.round(logicalH * dpr));

      if (canvas.width !== targetPixelW || canvas.height !== targetPixelH) {
        canvas.width = targetPixelW;
        canvas.height = targetPixelH;
      }

      // Advance pat ripples
      if (ripplesRef.current.length > 0) {
        ripplesRef.current = ripplesRef.current
          .map((r) => ({ ...r, ageSec: r.ageSec + dtSec }))
          .filter((r) => r.ageSec < PAT_RIPPLE_DURATION_SEC);
      }

      // Advance floating particles
      if (particlesRef.current.length > 0) {
        particlesRef.current = particlesRef.current
          .map((p) => ({
            ...p,
            x: p.x + p.vx * dtSec,
            y: p.y + p.vy * dtSec,
            vy: p.vy * (1 - Math.min(0.6, dtSec * 1.4)),
            ageSec: p.ageSec + dtSec,
          }))
          .filter((p) => p.ageSec < p.maxAgeSec);
      }

      const opts = renderOptsRef.current;

      // Spawn soft trailing paw-step puffs while autonomously strolling
      if (opts.isWalking) {
        walkPuffTimerSec += dtSec;
        if (walkPuffTimerSec >= 0.44) {
          walkPuffTimerSec = 0;
          const trailX = logicalW * 0.5 - opts.facingDir * 16;
          const trailY = logicalH * 0.86;
          particlesRef.current = [
            ...particlesRef.current.slice(-14),
            {
              x: trailX,
              y: trailY,
              vx: -opts.facingDir * 14,
              vy: -12,
              symbol: "•",
              color: "rgba(148, 163, 184, 0.72)",
              size: 11,
              ageSec: 0,
              maxAgeSec: 0.55,
            },
          ];
        }
      } else {
        walkPuffTimerSec = 0;
      }

      // Drive autonomous idle micro-behaviors when calm, stationary & unhovered
      const canRunIdleMicro =
        controller.getCurrentFrame().emotion === "idle" &&
        !opts.dndMode &&
        !opts.isStreaming &&
        !opts.isDragging &&
        !opts.isWalking &&
        !hoverRef.current;

      let idleTiltRad = 0;
      if (canRunIdleMicro) {
        if (activeMicroKind !== "none") {
          activeMicroAgeSec += dtSec;
          const p = clamp(activeMicroAgeSec / Math.max(activeMicroDurationSec, 0.1), 0, 1);
          if (activeMicroKind === "head_tilt") {
            idleTiltRad = Math.sin(p * Math.PI) * 0.085 * activeMicroDir;
          } else if (activeMicroKind === "look_around") {
            const lookX = Math.sin(p * Math.PI * 2) * 0.65 * activeMicroDir;
            controller.setLookTarget(lookX, -0.15);
          }
          if (p >= 1) {
            if (activeMicroKind === "look_around") {
              controller.clearLookTarget();
            }
            activeMicroKind = "none";
            activeMicroAgeSec = 0;
          }
        } else {
          microTimerSec += dtSec;
          if (microTimerSec >= nextMicroBehaviorSec) {
            microTimerSec = 0;
            const isPerchIdle = opts.isPerched || opts.edgePeek?.side === "bottom";
            nextMicroBehaviorSec = isPerchIdle
              ? 12 + Math.random() * 12
              : 20 + Math.random() * 18;
            activeMicroDir = Math.random() < 0.5 ? -1 : 1;
            const roll = Math.random();
            if (isPerchIdle ? roll < 0.45 : roll < 0.28) {
              earFlutterRef.current = 0.64;
            } else if (roll < 0.62) {
              activeMicroKind = "look_around";
              activeMicroAgeSec = 0;
              activeMicroDurationSec = 2.2;
            } else if (roll < 0.84) {
              activeMicroKind = "head_tilt";
              activeMicroAgeSec = 0;
              activeMicroDurationSec = 1.8;
            } else {
              controller.triggerAction(Math.random() < 0.5 ? "nod" : "wiggle");
            }
          }
        }
      } else {
        if (activeMicroKind === "look_around") {
          controller.clearLookTarget();
        }
        activeMicroKind = "none";
        microTimerSec = 0;
      }

      const frame = controller.step(dtSec);

      // Advance true 60fps continuous walk phase (calm 6.0 stroll / 8.6 sprint, zero 30Hz stepping)
      if (opts.isWalking) {
        smoothWalkPhaseRad += dtSec * opts.walkCadence;
      } else {
        smoothWalkPhaseRad = 0;
      }

      // Resolve target sprite BEFORE drawing so transitions never flash on frame 0
      const isBlinking =
        frame.leftEye.openness < 0.25 && frame.rightEye.openness < 0.25;
      const effectiveEmotion: Emotion =
        opts.isDragging && frame.emotion !== "dizzy"
          ? "surprised"
          : frame.emotion;
      syncPaperDollAccessoryCache(opts.costume);

      const isBottomEdgePeek = !opts.isDragging && opts.edgePeek?.side === "bottom";
      const isTopEdgePeek = !opts.isDragging && opts.edgePeek?.side === "top";
      const isBottomPeekHead = !opts.isDragging && opts.edgePeek?.side === "bottom_peek";
      const isVerticalEdgePeek = isTopEdgePeek || isBottomPeekHead;
      const isSideEdgePeek =
        !opts.isDragging &&
        (opts.edgePeek?.side === "left" || opts.edgePeek?.side === "right");
      const isPerchDndSleep =
        !opts.isWalking &&
        !opts.isDragging &&
        !isSideEdgePeek &&
        !isVerticalEdgePeek &&
        (isBottomEdgePeek || opts.isPerched) &&
        (opts.dndMode ||
          (effectiveEmotion === "sleepy" && opts.sleepStage === "deep"));

      const isPerchPawTuck = pawShakeRef.current > 0.08;
      const perchOrPeekClosedEyes =
        isBlinking ||
        winkRef.current.remainingSec > 0 ||
        Boolean(opts.isRestingEyes) ||
        Boolean(opts.isYawning);
      const peekSprite = isVerticalEdgePeek
        ? getCowCatTopPeekSprite(perchOrPeekClosedEyes)
        : isSideEdgePeek && opts.edgePeek
          ? getCowCatPeekSprite(
              opts.edgePeek.pose,
              perchOrPeekClosedEyes,
            )
          : isBottomEdgePeek && !isPerchDndSleep
            ? (isPerchPawTuck
                ? getCowCatMicroPoseSprite("perch_paws_tuck")
                : null) ??
              getCowCatPerchSprite(perchOrPeekClosedEyes)
            : null;
      const dragSprite = opts.isDragging
        ? getCowCatDragSprite(opts.dragPose)
        : null;
      const walkRig =
        !opts.isDragging && !peekSprite && !isPerchDndSleep && opts.isWalking
          ? getCowCatWalkRigSprites()
          : null;
      const lidP = drowsyEyelidProgressRef.current;
      const inSleepChoreography = opts.sleepPhase !== "none";
      const isAwakeDesktopIdle =
        !opts.isWalking &&
        !opts.isDragging &&
        !peekSprite &&
        !isPerchDndSleep &&
        !isBottomEdgePeek &&
        !opts.isPerched &&
        !opts.dndMode &&
        !inSleepChoreography &&
        opts.sleepStage === "awake" &&
        effectiveEmotion === "idle";
      const sleepCrouchSprite =
        !opts.isWalking &&
        !opts.isDragging &&
        !peekSprite &&
        !isPerchDndSleep &&
        !isBottomEdgePeek &&
        !opts.isPerched &&
        (opts.sleepPhase === "settling" ||
          (isAwakeDesktopIdle &&
            opts.idlePosture === "crouch" &&
            !opts.isSulking &&
            !opts.isDrinking &&
            tailThumpRef.current <= 0.02 &&
            grumpyPoutRef.current <= 0.02))
          ? getCowCatSleepTransitionSprite("crouch")
          : null;
      const wakeStretchSprite =
        !opts.isWalking &&
        !opts.isDragging &&
        !peekSprite &&
        opts.sleepPhase === "waking_up"
          ? getCowCatSleepTransitionSprite("wake_stretch")
          : null;
      const sleepYawnSprite =
        !opts.isWalking &&
        !opts.isDragging &&
        !peekSprite &&
        !isPerchDndSleep &&
        !isBottomEdgePeek &&
        !opts.isPerched &&
        opts.sleepPhase === "closing_eyes" &&
        lidP >= 0.34 &&
        lidP < 0.72
          ? getCowCatSleepTransitionSprite("yawn")
          : null;
      const sleepTransitionSprite =
        sleepCrouchSprite ?? wakeStretchSprite ?? sleepYawnSprite;
      const deepSleepSprite =
        !sleepTransitionSprite &&
        (isPerchDndSleep ||
          (!opts.isWalking &&
            !opts.isDragging &&
            !peekSprite &&
            effectiveEmotion === "sleepy" &&
            opts.sleepStage === "deep"))
          ? getCowCatDeepSleepSprite(opts.deepSleepPose)
          : null;
      const perchSprite =
        !opts.isWalking &&
        !sleepTransitionSprite &&
        !deepSleepSprite &&
        !peekSprite &&
        opts.isPerched &&
        !opts.isDragging
          ? (isPerchPawTuck
              ? getCowCatMicroPoseSprite("perch_paws_tuck")
              : null) ??
            getCowCatPerchSprite(perchOrPeekClosedEyes)
          : null;
      const studySprite =
        !opts.isWalking &&
        !opts.isDragging &&
        !peekSprite &&
        opts.isFocusStudy
          ? getCowCatStudySprite()
          : null;
      const drinkPhase: "rest" | "lap" =
        Math.floor((nowMs % 720) / 360) === 1 ? "lap" : "rest";
      const drinkSprite =
        !opts.isWalking &&
        !opts.isDragging &&
        !peekSprite &&
        !studySprite &&
        !sleepTransitionSprite &&
        !deepSleepSprite &&
        !perchSprite &&
        opts.isDrinking
          ? getCowCatDrinkSprite(drinkPhase)
          : null;
      const microPoseSprite =
        !opts.isWalking &&
        !opts.isDragging &&
        !peekSprite &&
        !studySprite &&
        !drinkSprite &&
        !sleepTransitionSprite &&
        !deepSleepSprite &&
        !perchSprite
          ? tailThumpRef.current > 0.02 ||
            grumpyPoutRef.current > 0.02 ||
            Boolean(opts.isSulking)
            ? getCowCatGrumpySprite()
            : earFlutterRef.current > 0.08
              ? getCowCatMicroPoseSprite("ears_back")
              : pawShakeRef.current > 0.08
                ? getCowCatMicroPoseSprite("paws_tuck")
                : null
          : null;
      const usingPeekSprite = peekSprite !== null;
      const usingDragSprite = dragSprite !== null;
      const usingWalkVisual = walkRig !== null;
      const usingPerchSprite = perchSprite !== null;
      const usingStudySprite = studySprite !== null;
      const usingDrinkSprite = drinkSprite !== null;
      const usingSleepTransitionSprite = sleepTransitionSprite !== null;
      const usingDeepSleepSprite = deepSleepSprite !== null;
      const usingMicroPoseSprite = microPoseSprite !== null;
      // Crisp 3-step hand-painted eye choreography (idle -> sleepy/yawn -> blink) with zero shadow ghosting
      const spriteEmotion: Emotion = inSleepChoreography
        ? lidP >= 0.34 && lidP < 0.72
          ? "sleepy"
          : "idle"
        : effectiveEmotion;
      const forceClosedBlink = inSleepChoreography
        ? lidP >= 0.72
        : isBlinking || opts.isRestingEyes || opts.isYawning;
      const nextSprite =
        dragSprite ??
        peekSprite ??
        studySprite ??
        drinkSprite ??
        sleepTransitionSprite ??
        deepSleepSprite ??
        perchSprite ??
        microPoseSprite ??
        getCowCatSprite(spriteEmotion, forceClosedBlink);

      const costumeMode: CostumeRenderMode =
        usingDeepSleepSprite || wakeStretchSprite !== null
          ? "deep_sleep"
          : usingPeekSprite
            ? isBottomEdgePeek
              ? "perch"
              : "edge_peek"
            : usingDragSprite
              ? opts.dragPose === "scruff"
                ? "drag_scruff"
                : opts.dragPose === "flail"
                  ? "drag_flail"
                  : "drag_pout"
              : usingWalkVisual
                ? "walking"
                : usingPerchSprite
                  ? "perch"
                  : "sitting";

      // Detect major posture transitions (sit <-> perch, sit -> deep_sleep) for smooth choreography
      const isMajorPoseTransition =
        prevCostumeMode !== null &&
        prevCostumeMode !== costumeMode &&
        (costumeMode === "perch" ||
          prevCostumeMode === "perch" ||
          costumeMode === "deep_sleep");

      if (prevCostumeMode !== null && prevCostumeMode !== costumeMode) {
        if (costumeMode === "perch" && prevCostumeMode === "sitting") {
          poseTransitionKind = "to_perch";
          poseTransitionProgress = 0;
          poseTransitionDurationSec = 0.4;
        } else if (costumeMode === "sitting" && prevCostumeMode === "perch") {
          poseTransitionKind = "from_perch";
          poseTransitionProgress = 0;
          poseTransitionDurationSec = 0.36;
        } else if (costumeMode === "deep_sleep") {
          poseTransitionKind = "to_deep_sleep";
          poseTransitionProgress = 0;
          poseTransitionDurationSec = 0.55;
        }
      }
      prevCostumeMode = costumeMode;

      // Stage-1 sitting drowsy nod ("小鸡啄米"): gentle slow droop when sitting drowsily (paused during settling)
      let drowsyNodRad = 0;
      if (
        effectiveEmotion === "sleepy" &&
        opts.sleepStage === "drowsy" &&
        opts.sleepPhase !== "settling" &&
        !opts.isDragging &&
        !usingDeepSleepSprite &&
        !usingPeekSprite
      ) {
        const cycle = (frame.timeSec % 4.6) / 4.6;
        drowsyNodRad =
          cycle < 0.72
            ? Math.pow(cycle / 0.72, 1.8) * 0.068
            : (1 - (cycle - 0.72) / 0.28) * 0.068;
      }

      if (nextSprite && nextSprite !== activeSprite) {
        const isCrispSwap =
          usingWalkVisual ||
          usingDragSprite ||
          isMajorPoseTransition ||
          usingDeepSleepSprite ||
          sleepCrouchSprite !== null ||
          wakeStretchSprite !== null ||
          (!usingSleepTransitionSprite &&
            !usingMicroPoseSprite &&
            activeEmotion === "idle" &&
            effectiveEmotion === "idle" &&
            !usingPerchSprite &&
            !usingPeekSprite);
        if (isCrispSwap || !activeSprite) {
          prevSprite = null;
          activeSprite = nextSprite;
          blendProgress = 1;
        } else {
          prevSprite = activeSprite;
          activeSprite = nextSprite;
          blendProgress = 0;
          blendDurationSec = inSleepChoreography ? 0.32 : 0.18;
        }
        activeEmotion = effectiveEmotion;
      } else if (activeEmotion === null && nextSprite) {
        activeEmotion = effectiveEmotion;
      }

      // Advance sprite cross-fade & pose transition progress
      if (blendProgress < 1) {
        blendProgress = clamp(blendProgress + dtSec / blendDurationSec, 0, 1);
        if (blendProgress >= 1) {
          prevSprite = null;
        }
      }
      if (poseTransitionProgress < 1) {
        poseTransitionProgress = clamp(
          poseTransitionProgress + dtSec / poseTransitionDurationSec,
          0,
          1,
        );
        if (poseTransitionProgress >= 1) {
          poseTransitionKind = "none";
        }
      }

      // Side peek sprites face left from the right edge by default; mirror on the left edge.
      // Top & bottom_peek sprites stay symmetrical/unmirrored.
      const effectiveFacingDir: -1 | 1 =
        usingPeekSprite && isVerticalEdgePeek
          ? 1
          : usingPeekSprite && isSideEdgePeek && opts.edgePeek
            ? opts.edgePeek.side === "left"
              ? -1
              : 1
            : opts.facingDir;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (earFlutterRef.current > 0) {
        earFlutterRef.current = Math.max(0, earFlutterRef.current - dtSec);
      }
      if (tailFlickRef.current > 0) {
        tailFlickRef.current = Math.max(0, tailFlickRef.current - dtSec);
      }
      if (tailThumpRef.current > 0) {
        if (
          opts.isWalking ||
          opts.isDragging ||
          opts.isPerched ||
          opts.edgePeek !== null
        ) {
          tailThumpRef.current = 0;
        } else {
          tailThumpRef.current = Math.max(0, tailThumpRef.current - dtSec);
        }
      }
      if (grumpyPoutRef.current > 0) {
        if (
          opts.isWalking ||
          opts.isDragging ||
          opts.isPerched ||
          opts.edgePeek !== null
        ) {
          grumpyPoutRef.current = 0;
        } else {
          grumpyPoutRef.current = Math.max(0, grumpyPoutRef.current - dtSec);
        }
      }
      if (pawShakeRef.current > 0) {
        pawShakeRef.current = Math.max(0, pawShakeRef.current - dtSec);
      }
      if (hindJumpRef.current > 0) {
        hindJumpRef.current = Math.max(0, hindJumpRef.current - dtSec);
      }
      if (headPatRef.current > 0) {
        headPatRef.current = Math.max(0, headPatRef.current - dtSec);
      }
      if (chinPurrRef.current > 0) {
        chinPurrRef.current = Math.max(0, chinPurrRef.current - dtSec);
      }
      if (bellRingRef.current > 0) {
        bellRingRef.current = Math.max(0, bellRingRef.current - dtSec);
      }
      if (curiousTiltRef.current > 0) {
        curiousTiltRef.current = Math.max(0, curiousTiltRef.current - dtSec);
      }
      if (winkRef.current.remainingSec > 0) {
        winkRef.current.remainingSec = Math.max(0, winkRef.current.remainingSec - dtSec);
        if (winkRef.current.remainingSec <= 0) {
          winkRef.current.side = null;
        }
      }
      if (noseScrunchRef.current > 0) {
        noseScrunchRef.current = Math.max(0, noseScrunchRef.current - dtSec);
      }
      if (whiskerTwitchRef.current > 0) {
        whiskerTwitchRef.current = Math.max(0, whiskerTwitchRef.current - dtSec);
      }
      if (undressShimmerRef.current > 0) {
        undressShimmerRef.current = Math.max(0, undressShimmerRef.current - dtSec);
      }
      if (wakeStretchRef.current > 0) {
        wakeStretchRef.current = Math.max(0, wakeStretchRef.current - dtSec);
      }
      if (opts.sleepPhase === "closing_eyes") {
        drowsyEyelidProgressRef.current = clamp(
          drowsyEyelidProgressRef.current + dtSec / 1.85,
          0,
          1,
        );
        settleProgress = 0;
      } else if (opts.sleepPhase === "undressing") {
        drowsyEyelidProgressRef.current = 1;
        settleProgress = 0;
      } else if (opts.sleepPhase === "settling") {
        drowsyEyelidProgressRef.current = 1;
        settleProgress = clamp(settleProgress + dtSec / 0.62, 0, 1);
      } else if (opts.sleepPhase === "waking_up") {
        drowsyEyelidProgressRef.current = Math.max(
          0,
          drowsyEyelidProgressRef.current - dtSec / 0.95,
        );
        settleProgress = 0;
      } else {
        drowsyEyelidProgressRef.current = Math.max(
          0,
          drowsyEyelidProgressRef.current - dtSec * 3.5,
        );
        settleProgress = Math.max(0, settleProgress - dtSec * 3.0);
      }

      const needEyeSprites =
        costumeMode === "sitting" &&
        (drowsyEyelidProgressRef.current > 0.02 || winkRef.current.remainingSec > 0);
      const paintedBlinkSprite = needEyeSprites
        ? getCowCatSprite("idle", true)
        : null;
      const paintedSleepySprite =
        needEyeSprites && drowsyEyelidProgressRef.current > 0.02
          ? getCowCatSprite("sleepy", false)
          : null;

      // Silent dream micro-twitch & cute dream bubble every 12-20s while deeply asleep
      if (usingDeepSleepSprite && !opts.isDragging) {
        if (dreamTwitchSec > 0) {
          dreamTwitchSec = Math.max(0, dreamTwitchSec - dtSec);
        }
        if (dreamBubble) {
          dreamBubble.ageSec += dtSec;
          if (dreamBubble.ageSec >= dreamBubble.maxAgeSec) {
            dreamBubble = null;
          }
        }
        nextDreamCountdownSec -= dtSec;
        if (nextDreamCountdownSec <= 0) {
          dreamTwitchSec = 0.48;
          if (Math.random() < 0.72) {
            const roll = Math.random();
            const icon: "fish" | "music" | "heart" =
              roll < 0.5 ? "fish" : roll < 0.8 ? "music" : "heart";
            dreamBubble = { ageSec: 0, maxAgeSec: 2.8, icon };
          }
          nextDreamCountdownSec = 12 + Math.random() * 8;
        }
      } else {
        dreamTwitchSec = 0;
        dreamBubble = null;
      }

      drawPetFrame(ctx, logicalW, logicalH, frame, {
        dndMode: opts.dndMode && !usingStudySprite,
        connected: opts.connected,
        isStreaming: opts.isStreaming,
        isDragging: opts.isDragging,
        dragPose: opts.dragPose,
        costume: opts.costume,
        costumeMode,
        isVerticalPeek: isVerticalEdgePeek,
        isStudying: usingStudySprite,
        isDrinking: usingDrinkSprite,
        isPawTucked: pawShakeRef.current > 0.08,
        isWalking: opts.isWalking && !usingPeekSprite,
        isRunning: Boolean(opts.isRunning) && !usingPeekSprite,
        facingDir: effectiveFacingDir,
        walkPhaseRad: smoothWalkPhaseRad,
        idleTiltRad:
          usingStudySprite || usingDrinkSprite ? 0 : idleTiltRad + drowsyNodRad,
        earFlutterSec: earFlutterRef.current,
        tailFlickSec: tailFlickRef.current,
        tailThumpSec: tailThumpRef.current,
        pawShakeSec: pawShakeRef.current,
        hindJumpSec: hindJumpRef.current,
        headPatSec: headPatRef.current,
        chinPurrSec: chinPurrRef.current,
        bellRingSec: bellRingRef.current,
        curiousTiltSec: curiousTiltRef.current,
        usingMicroPoseSprite,
        winkSide: winkRef.current.side,
        winkSec: winkRef.current.remainingSec,
        noseScrunchSec: noseScrunchRef.current,
        whiskerTwitchSec: whiskerTwitchRef.current,
        drowsyEyelidProgress: drowsyEyelidProgressRef.current,
        isClosingEyes: opts.sleepPhase === "closing_eyes",
        inSleepTransition: inSleepChoreography,
        isBlinking: isBlinking && !usingStudySprite && !usingDrinkSprite,
        undressShimmerSec: undressShimmerRef.current,
        wakeStretchSec: wakeStretchRef.current,
        settleProgress,
        poseTransitionKind,
        poseTransitionProgress,
        isFishTeaseMode: opts.isFishTeaseMode,
        isBottomEdgePeek,
        isSleepLoaf: usingDeepSleepSprite && opts.deepSleepPose === "loaf",
        isSleepCrouch: sleepCrouchSprite !== null,
        isYawning:
          opts.isYawning &&
          !usingStudySprite &&
          !usingDrinkSprite &&
          !usingDeepSleepSprite &&
          !usingDragSprite &&
          !usingWalkVisual,
        isRestingEyes:
          opts.isRestingEyes &&
          !usingStudySprite &&
          !usingDrinkSprite &&
          !usingDeepSleepSprite &&
          !usingDragSprite &&
          !usingWalkVisual,
        yawnMouthSprite:
          opts.isYawning && !usingStudySprite && !usingDrinkSprite
            ? getCowCatYawnMouthSprite()
            : null,
        dreamTwitchSec,
        dreamBubble: dreamBubble
          ? {
              progress: clamp(dreamBubble.ageSec / dreamBubble.maxAgeSec, 0, 1),
              icon: dreamBubble.icon,
            }
          : null,
        rotateSprite180: isBottomPeekHead,
        hideGroundShadow: isVerticalEdgePeek || isSideEdgePeek,
        sprite: nextSprite ?? activeSprite,
        prevSprite,
        blinkSprite: paintedBlinkSprite,
        sleepySprite: paintedSleepySprite,
        tailSprite:
          usingPeekSprite ||
          usingDragSprite ||
          usingWalkVisual ||
          usingPerchSprite ||
          usingStudySprite ||
          usingDrinkSprite ||
          usingSleepTransitionSprite ||
          usingDeepSleepSprite
            ? null
            : getCowCatTailSprite(opts.costume?.tailwear ?? "none"),
        walkRig,
        spriteBlendAlpha: blendProgress,
        ripples: ripplesRef.current,
        particles: particlesRef.current,
      });

      rafId = window.requestAnimationFrame(renderFrame);
    };

    rafId = window.requestAnimationFrame(renderFrame);

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
    };
  }, [controller]);

  const getLocalCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } => {
      const canvas = canvasRef.current;
      if (!canvas) {
        return { x: width * 0.5, y: height * 0.5 };
      }
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return { x: width * 0.5, y: height * 0.5 };
      }
      return {
        x: ((clientX - rect.left) / rect.width) * width,
        y: ((clientY - rect.top) / rect.height) * height,
      };
    },
    [width, height],
  );

  const updateHoverState = useCallback(
    (overCharacter: boolean) => {
      if (hoverRef.current !== overCharacter) {
        hoverRef.current = overCharacter;
        onHoverCharacterChange?.(overCharacter);
      }
      if (!pointerTrackRef.current?.dragStarted) {
        setCursorMode(overCharacter ? "pointer" : "default");
      }
    },
    [onHoverCharacterChange],
  );

  const emitPatRipple = useCallback((x: number, y: number) => {
    ripplesRef.current = [
      ...ripplesRef.current.slice(-3),
      { x, y, ageSec: 0 },
    ];
  }, []);

  const emitZoneReactionParticles = useCallback(
    (zone: PetBodyZone, x: number, y: number, isDoubleTap: boolean) => {
      if (zone === "head") {
        spawnParticles(
          x,
          y - 8,
          isDoubleTap
            ? [
                { symbol: "♥", color: "#fb7185", size: 16 },
                { symbol: "♥", color: "#f472b6", size: 14 },
                { symbol: "✦", color: "#fde047", size: 13 },
              ]
            : [{ symbol: "♥", color: "#fb7185", size: 15 }],
        );
      } else if (zone === "chin") {
        spawnParticles(
          x,
          y - 6,
          isDoubleTap
            ? [
                { symbol: "♥", color: "#fb7185", size: 16 },
                { symbol: "♥", color: "#f9a8d4", size: 14 },
                { symbol: "✦", color: "#f3d580", size: 13 },
              ]
            : [
                { symbol: "♥", color: "#fb7185", size: 15 },
                { symbol: "✦", color: "#f3d580", size: 12 },
              ],
        );
      } else if (zone === "ears") {
        spawnParticles(x, y - 8, [
          { symbol: "✦", color: "#f3d580", size: 15 },
          { symbol: "✦", color: "#fde047", size: 11 },
        ]);
      } else if (zone === "chest") {
        spawnParticles(x, y - 10, [
          { symbol: "?", color: "#f3d580", size: 17 },
        ]);
      } else if (zone === "back") {
        spawnParticles(x, y - 8, [
          { symbol: "♥", color: "#fb7185", size: 15 },
          { symbol: "✦", color: "#f3d580", size: 12 },
        ]);
      } else if (zone === "bell") {
        spawnParticles(x, y - 6, [
          { symbol: "♪", color: "#f3d580", size: 16 },
          { symbol: "✦", color: "#e6c26e", size: 12 },
        ]);
      } else if (zone === "belly") {
        spawnParticles(x, y - 6, [
          { symbol: "✦", color: "#fb923c", size: 14 },
          { symbol: "!", color: "#f43f5e", size: 15 },
        ]);
      } else {
        spawnParticles(x, y - 8, [
          { symbol: "!", color: "#d44b5e", size: 15 },
        ]);
      }
    },
    [spawnParticles],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const active = pointerTrackRef.current;
      // Native OS window dragging (Tauri startDragging) can swallow pointerup.
      if (active && active.dragStarted && (event.buttons & 1) === 0) {
        pointerTrackRef.current = null;
      }

      const { x, y } = getLocalCoords(event.clientX, event.clientY);
      const frame = controller.getCurrentFrame();
      const hit = hitTestPetCharacter(
        x,
        y,
        width,
        height,
        frame,
        dndMode,
        renderOptsRef.current.facingDir,
        renderOptsRef.current.isPerched ||
          renderOptsRef.current.edgePeek?.side === "bottom",
      );

      updateHoverState(hit.overCharacter);

      // Subtle eye gaze tracking toward cursor
      const nx = clamp((x - width * 0.5) / (width * 0.5), -1, 1);
      const ny = clamp((y - height * 0.54) / (height * 0.5), -1, 1);
      controller.setLookTarget(nx, ny);

      // Gentle continuous head-rubbing gesture when hovering over head without pressing down
      if (!active && (event.buttons & 1) === 0 && hit.zone === "head") {
        const now = Date.now();
        const rub = rubStateRef.current;
        if (now - rub.lastResetMs > 1100) {
          rub.travel = 0;
          rub.lastResetMs = now;
        }
        if (rub.lastX !== null) {
          rub.travel += Math.abs(x - rub.lastX);
        }
        rub.lastX = x;

        if (rub.travel >= 155 && now - rub.lastTriggerMs > 1600) {
          rub.travel = 0;
          rub.lastResetMs = now;
          rub.lastTriggerMs = now;
          headPatRef.current = 0.65;
          spawnParticles(x, y - 10, [
            { symbol: "♥", color: "#fb7185", size: 16 },
            { symbol: "♥", color: "#f472b6", size: 13 },
          ]);
          onRubHead?.();
        }
      } else {
        rubStateRef.current.lastX = null;
      }

      const current = pointerTrackRef.current;
      if (current && current.pointerId === event.pointerId && !current.dragStarted) {
        const dist = Math.hypot(
          event.clientX - current.startX,
          event.clientY - current.startY,
        );
        if (dist >= DRAG_THRESHOLD_PX) {
          current.dragStarted = true;
          suppressNextClickRef.current = true;
          setCursorMode("grabbing");
          onDragStart?.(current.zone);
        }
      }
    },
    [
      controller,
      dndMode,
      getLocalCoords,
      height,
      onDragStart,
      onRubHead,
      spawnParticles,
      updateHoverState,
      width,
    ],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      if (event.button !== 0) {
        return;
      }

      suppressNextClickRef.current = false;

      const { x, y } = getLocalCoords(event.clientX, event.clientY);
      const frame = controller.getCurrentFrame();
      const hit = hitTestPetCharacter(
        x,
        y,
        width,
        height,
        frame,
        dndMode,
        renderOptsRef.current.facingDir,
        renderOptsRef.current.isPerched ||
          renderOptsRef.current.edgePeek?.side === "bottom",
      );

      updateHoverState(hit.overCharacter);
      if (!hit.overCharacter) {
        pointerTrackRef.current = null;
        return;
      }

      pointerTrackRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        inHeadRegion: hit.inHeadRegion,
        zone: hit.zone,
        dragStarted: false,
      };
    },
    [controller, dndMode, getLocalCoords, height, updateHoverState, width],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const active = pointerTrackRef.current;
      if (!active || active.pointerId !== event.pointerId) {
        return;
      }

      pointerTrackRef.current = null;

      const { x, y } = getLocalCoords(event.clientX, event.clientY);
      const frame = controller.getCurrentFrame();
      const hit = hitTestPetCharacter(
        x,
        y,
        width,
        height,
        frame,
        dndMode,
        renderOptsRef.current.facingDir,
        renderOptsRef.current.isPerched ||
          renderOptsRef.current.edgePeek?.side === "bottom",
      );
      updateHoverState(hit.overCharacter);

      const zone = active.zone ?? hit.zone;
      if (!active.dragStarted && zone) {
        suppressNextClickRef.current = true;
        const now = Date.now();
        const isDoubleTap = now - lastHeadTapMsRef.current <= 340;
        lastHeadTapMsRef.current = isDoubleTap ? 0 : now;
        emitPatRipple(x, y);
        const isVisuallyDeepAsleep =
          renderOptsRef.current.sleepStage === "deep" ||
          (renderOptsRef.current.dndMode &&
            (renderOptsRef.current.isPerched ||
              renderOptsRef.current.edgePeek?.side === "bottom"));
        if (isVisuallyDeepAsleep) {
          spawnParticles(x, y - 8, [
            { symbol: "💤", color: "#f3d580", size: 15 },
          ]);
          onTouchZone?.(zone, isDoubleTap);
          return;
        }
        const activePeek = renderOptsRef.current.edgePeek;
        const isEdgeHeadPeek = activePeek !== null && activePeek.side !== "bottom";
        const isPerchedPose =
          renderOptsRef.current.isPerched || activePeek?.side === "bottom";
        if (
          isEdgeHeadPeek ||
          (isPerchedPose &&
            (zone === "eye_left" ||
              zone === "eye_right" ||
              zone === "nose" ||
              zone === "ears" ||
              zone === "head"))
        ) {
          winkRef.current = { side: "left", remainingSec: 0.42 };
          onTouchZone?.(zone, isDoubleTap);
          return;
        }
        emitZoneReactionParticles(zone, x, y, isDoubleTap);
        if (zone === "ears") {
          earFlutterRef.current = 0.78;
        } else if (zone === "chest") {
          curiousTiltRef.current = 0.95;
        } else if (zone === "bell") {
          bellRingRef.current = 0.75;
          earFlutterRef.current = 0.55;
        } else if (zone === "head") {
          headPatRef.current = 0.65;
        } else if (zone === "chin") {
          chinPurrRef.current = 0.85;
        } else if (zone === "tail" || zone === "back") {
          tailFlickRef.current = 0.85;
        } else if (zone === "paws") {
          pawShakeRef.current = 0.65;
        } else if (zone === "hind_paws") {
          hindJumpRef.current = 0.62;
        } else if (zone === "eye_left" || zone === "eye_right") {
          winkRef.current = {
            side: zone === "eye_left" ? "left" : "right",
            remainingSec: 0.6,
          };
        } else if (zone === "nose") {
          noseScrunchRef.current = 0.65;
        } else if (zone === "mouth") {
          whiskerTwitchRef.current = 0.75;
        }
        if (zone === "head") {
          onPetHead?.(isDoubleTap ? 0.9 : DEFAULT_PET_HEAD_INTENSITY);
        }
        onTouchZone?.(zone, isDoubleTap);
      }
    },
    [
      controller,
      dndMode,
      emitPatRipple,
      emitZoneReactionParticles,
      getLocalCoords,
      height,
      onPetHead,
      onTouchZone,
      updateHoverState,
      width,
    ],
  );

  const handlePointerCancel = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      if (pointerTrackRef.current?.pointerId === event.pointerId) {
        pointerTrackRef.current = null;
      }
      setCursorMode(hoverRef.current ? "pointer" : "default");
    },
    [],
  );

  const handlePointerLeave = useCallback(() => {
    controller.clearLookTarget();
    rubStateRef.current.lastX = null;
    if (pointerTrackRef.current?.dragStarted) {
      pointerTrackRef.current = null;
    }
    updateHoverState(false);
  }, [controller, updateHoverState]);

  // Fallback click handler for synthetic click events without pointerDown/pointerUp
  const handleClick = useCallback(
    (event: ReactMouseEvent<HTMLCanvasElement>) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      if (event.button !== 0) {
        return;
      }
      const { x, y } = getLocalCoords(event.clientX, event.clientY);
      const frame = controller.getCurrentFrame();
      const hit = hitTestPetCharacter(
        x,
        y,
        width,
        height,
        frame,
        dndMode,
        renderOptsRef.current.facingDir,
        renderOptsRef.current.isPerched ||
          renderOptsRef.current.edgePeek?.side === "bottom",
      );
      if (hit.zone) {
        emitPatRipple(x, y);
        emitZoneReactionParticles(hit.zone, x, y, false);
        if (hit.zone === "head") {
          onPetHead?.(DEFAULT_PET_HEAD_INTENSITY);
        }
        onTouchZone?.(hit.zone, false);
      }
    },
    [
      controller,
      dndMode,
      emitPatRipple,
      emitZoneReactionParticles,
      getLocalCoords,
      height,
      onPetHead,
      onTouchZone,
      width,
    ],
  );

  const handleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLCanvasElement>) => {
      event.preventDefault();
      event.stopPropagation();
      onContextMenu?.({ x: event.clientX, y: event.clientY });
    },
    [onContextMenu],
  );

  const wrapperClass = className
    ? `pet-canvas-wrapper ${className}`
    : "pet-canvas-wrapper";

  return (
    <div className={wrapperClass}>
      <canvas
        ref={canvasRef}
        className="pet-canvas"
        style={{
          width: `${width}px`,
          height: `${height}px`,
          cursor: cursorMode,
        }}
        role="img"
        aria-label={`AI 桌面宠物，当前情绪：${EMOTION_ARIA_LABELS[emotion]}${dndMode ? "，免打扰模式" : ""}`}
        data-testid="pet-canvas"
        data-emotion={emotion}
        data-action={action}
        data-dnd={dndMode ? "true" : "false"}
        data-connected={connected ? "true" : "false"}
        data-walking={isWalking ? "true" : "false"}
        data-perched={isPerched ? "true" : "false"}
        data-sleep-stage={sleepStage}
        data-sleep-pose={sleepStage === "deep" ? deepSleepPose : "none"}
        data-facing={facingDir < 0 ? "left" : "right"}
        onPointerMove={handlePointerMove}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onPointerLeave={handlePointerLeave}
        onClick={handleClick}
        onContextMenu={handleContextMenu}
      />
    </div>
  );
}

export default PetCanvas;
