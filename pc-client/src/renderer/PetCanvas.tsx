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

export const DEFAULT_PET_CANVAS_WIDTH = 220;
export const DEFAULT_PET_CANVAS_HEIGHT = 200;
/** Deterministic default pet_head intensity (protocol.md §3.4 & §6.2 -> happy). */
export const DEFAULT_PET_HEAD_INTENSITY = 0.7;

const DRAG_THRESHOLD_PX = 5;
const MAX_DPR = 3;
const PAT_RIPPLE_DURATION_SEC = 0.48;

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
  /** Logical CSS width in pixels (defaults to 220). */
  width?: number;
  /** Logical CSS height in pixels (defaults to 200). */
  height?: number;
  /** Optional extra CSS class name on wrapper. */
  className?: string;
  /** Invoked with intensity 0.7 when clicking the pet head without dragging. */
  onPetHead?: (intensity: number) => void;
  /** Invoked when pointer-down on the character moves past the drag threshold. */
  onDragStart?: () => void;
  /** Invoked on right-click with viewport coordinates `{ x, y }`. */
  onContextMenu?: (pos: { x: number; y: number }) => void;
  /** Invoked whenever pointer enters or leaves the character silhouette. */
  onHoverCharacterChange?: (overCharacter: boolean) => void;
}

export interface PetHitTestResult {
  overCharacter: boolean;
  inHeadRegion: boolean;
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
  dragStarted: boolean;
}

interface PatRipple {
  x: number;
  y: number;
  ageSec: number;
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
  const overCharacter = inHeadRegion || inCollar || inDndBadge;

  return { overCharacter, inHeadRegion };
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

    // Upper & lower eyelid occlusion masks (obsidian visor color)
    if (eye.upperLid > 0.01) {
      ctx.save();
      ctx.shadowBlur = 0;
      const lidH = h * clamp(eye.upperLid, 0, 1) + 2;
      ctx.fillStyle = "#050914";
      ctx.fillRect(-w * 0.58, -h * 0.54, w * 1.16, lidH);

      // Soft glowing lid crease edge
      const lidEdgeY = -h * 0.54 + lidH;
      if (eye.upperLid < 0.95) {
        ctx.beginPath();
        ctx.moveTo(-w * 0.48, lidEdgeY);
        ctx.lineTo(w * 0.48, lidEdgeY);
        ctx.strokeStyle = rgbToCss(eyeRgb, 0.55);
        ctx.lineWidth = 1.4;
        ctx.lineCap = "round";
        ctx.stroke();
      }
      ctx.restore();
    }

    if (eye.lowerLid > 0.01) {
      ctx.save();
      ctx.shadowBlur = 0;
      const lidH = h * clamp(eye.lowerLid, 0, 1) + 2;
      ctx.fillStyle = "#050914";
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
  if (mouthStyle === "none" || mouthAlpha <= 0.02) {
    return;
  }

  const y = g.visorH * 0.245;
  const mouthW = g.visorW * 0.13;
  const color = rgbToCss(brightenRgb(frame.palette.eyeRgb, 0.35), mouthAlpha * 0.9);

  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(1.6, g.unit * 0.011);

  switch (mouthStyle) {
    case "smile": {
      ctx.beginPath();
      ctx.moveTo(-mouthW * 0.55, y - 1.2);
      ctx.quadraticCurveTo(0, y + mouthW * 0.46, mouthW * 0.55, y - 1.2);
      ctx.stroke();
      break;
    }
    case "open_o": {
      const rx = mouthW * 0.3;
      const ry = mouthW * 0.36;
      ctx.beginPath();
      ctx.ellipse(0, y + 0.5, rx, ry, 0, 0, Math.PI * 2);
      ctx.fillStyle = rgbToCss(frame.palette.eyeRgb, mouthAlpha * 0.28);
      ctx.fill();
      ctx.stroke();
      break;
    }
    case "shy_w": {
      const half = mouthW * 0.55;
      ctx.beginPath();
      ctx.moveTo(-half, y - 0.8);
      ctx.quadraticCurveTo(-half * 0.5, y + mouthW * 0.36, 0, y - 0.5);
      ctx.quadraticCurveTo(half * 0.5, y + mouthW * 0.36, half, y - 0.8);
      ctx.stroke();
      break;
    }
    case "sleep_soft": {
      const pulse = 1 + frame.body.breathWave * 0.18;
      ctx.beginPath();
      ctx.ellipse(0, y + 1, mouthW * 0.22 * pulse, mouthW * 0.14 * pulse, 0, 0, Math.PI * 2);
      ctx.fillStyle = rgbToCss(frame.palette.eyeRgb, mouthAlpha * 0.55);
      ctx.fill();
      break;
    }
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
): void {
  const { effects, palette } = frame;

  // 1. Listening sound-wave ripples beside both ears
  if (effects.listeningAlpha > 0.02) {
    ctx.save();
    ctx.lineCap = "round";
    for (const side of [-1, 1] as const) {
      const originX = side * (g.earOffsetX + g.earW * 0.55);
      for (let ring = 0; ring < 2; ring += 1) {
        const wave = ((effects.listeningPhase * 0.28 + ring * 0.5) % 1);
        const radius = g.unit * (0.045 + wave * 0.08);
        const alpha = effects.listeningAlpha * (1 - wave) * 0.78;
        ctx.beginPath();
        if (side > 0) {
          ctx.arc(originX, 0, radius, -0.58, 0.58);
        } else {
          ctx.arc(originX, 0, radius, Math.PI - 0.58, Math.PI + 0.58);
        }
        ctx.strokeStyle = rgbToCss(palette.eyeRgb, alpha);
        ctx.lineWidth = Math.max(1.5, g.unit * 0.0095);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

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

  // 3. Sleepy floating Zzz glyphs rising gently from top-right
  if (effects.zzzAlpha > 0.02) {
    ctx.save();
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const labels = ["z", "z", "Z"];
    for (let i = 0; i < 3; i += 1) {
      const cycle = (effects.zzzPhase * 0.35 + i / 3) % 1;
      const alpha =
        effects.zzzAlpha *
        Math.sin(cycle * Math.PI) *
        0.92;
      const fontSize = Math.round(g.unit * (0.048 + cycle * 0.032));
      const zx = g.bodyW * 0.32 + cycle * g.unit * 0.12 + Math.sin(cycle * Math.PI * 2) * 3;
      const zy = -g.bodyH * 0.44 - cycle * g.unit * 0.22;
      ctx.font = `700 ${fontSize}px Inter, system-ui, sans-serif`;
      ctx.fillStyle = rgbToCss(palette.eyeRgb, alpha);
      ctx.fillText(labels[i], zx, zy);
    }
    ctx.restore();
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

  // 5. Surprised crisp radial accent sparks
  if (effects.surprisedAlpha > 0.02) {
    ctx.save();
    const burstScale = 0.8 + 0.35 * Math.sin(effects.surprisedBurst * Math.PI);
    const angles = [-2.45, -2.05, -1.1, -0.7];
    const startR = g.bodyH * 0.58;
    const len = g.unit * 0.065 * burstScale;
    ctx.strokeStyle = rgbToCss(palette.eyeRgb, effects.surprisedAlpha * 0.92);
    ctx.lineWidth = Math.max(1.8, g.unit * 0.011);
    ctx.lineCap = "round";
    for (const a of angles) {
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      ctx.beginPath();
      ctx.moveTo(cos * startR * 1.12, sin * startR);
      ctx.lineTo(cos * (startR * 1.12 + len), sin * (startR + len));
      ctx.stroke();
    }
    ctx.restore();
  }
}

function drawDndBadge(ctx: CanvasRenderingContext2D, g: PetGeometry): void {
  const x = g.dndCenterX - g.dndW * 0.5;
  const y = g.dndCenterY - g.dndH * 0.5;
  const r = g.dndH * 0.5;

  ctx.save();
  traceRoundedRect(ctx, x, y, g.dndW, g.dndH, r);
  ctx.fillStyle = "rgba(15, 23, 42, 0.9)";
  ctx.fill();
  ctx.strokeStyle = "rgba(251, 191, 36, 0.65)";
  ctx.lineWidth = 1.1;
  ctx.stroke();

  // Crisp crescent moon icon on left side of pill
  const moonX = x + r * 0.92;
  const moonY = g.dndCenterY;
  const moonR = g.dndH * 0.27;
  ctx.beginPath();
  ctx.arc(moonX, moonY, moonR, 0.35, Math.PI * 1.68, false);
  ctx.arc(moonX + moonR * 0.42, moonY - moonR * 0.14, moonR * 0.8, Math.PI * 1.55, 0.48, true);
  ctx.closePath();
  ctx.fillStyle = "#fbbf24";
  ctx.fill();

  // Micro "DND" label
  ctx.fillStyle = "#fde68a";
  ctx.font = `700 ${Math.max(8, Math.round(g.dndH * 0.46))}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("DND", moonX + moonR + 3.5, g.dndCenterY + 0.5);
  ctx.restore();
}

function drawPetFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  frame: PetRenderFrame,
  options: {
    dndMode: boolean;
    connected: boolean;
    isStreaming: boolean;
    ripples: readonly PatRipple[];
  },
): void {
  ctx.clearRect(0, 0, width, height);

  const g = computePetGeometry(width, height);
  const { body, palette } = frame;

  // 1. Soft transparent ambient shadow underneath the companion
  const lift = Math.max(0, -body.offsetY);
  const shadowScale = clamp(1 - lift * 1.45, 0.55, 1.18) * body.scaleX;
  const shadowAlpha = clamp(0.24 - lift * 0.42, 0.08, 0.28);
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

  // 2. Transform into companion body space
  ctx.save();
  ctx.translate(g.cx + body.offsetX * g.bodyW, g.cy + body.offsetY * g.bodyH);
  ctx.rotate(body.rotationRad);
  ctx.scale(body.scaleX, body.scaleY);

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

  // 2a. Compact floating lower collar / cushion pad
  ctx.save();
  const collarGrad = ctx.createLinearGradient(
    0,
    g.collarY - g.collarH * 0.5,
    0,
    g.collarY + g.collarH * 0.5,
  );
  collarGrad.addColorStop(0, "#1e293b");
  collarGrad.addColorStop(1, "#0b1220");
  traceRoundedRect(
    ctx,
    -g.collarW * 0.5,
    g.collarY - g.collarH * 0.5,
    g.collarW,
    g.collarH,
    g.collarH * 0.5,
  );
  ctx.fillStyle = collarGrad;
  ctx.fill();
  ctx.strokeStyle = "rgba(226, 232, 240, 0.2)";
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();

  // 2b. Top companion antenna / crest
  ctx.save();
  const stemBaseY = -g.bodyH * 0.48;
  const orbY = -g.bodyH * 0.5 - g.antennaStemH;
  const stemSwayX = Math.sin(frame.timeSec * 2.4) * 1.4 - body.headYawRad * 4.5;

  ctx.beginPath();
  ctx.moveTo(0, stemBaseY);
  ctx.quadraticCurveTo(stemSwayX * 0.5, (stemBaseY + orbY) * 0.5, stemSwayX, orbY);
  ctx.strokeStyle = "#334155";
  ctx.lineWidth = Math.max(2.4, g.unit * 0.015);
  ctx.lineCap = "round";
  ctx.stroke();

  const orbRgb: RgbTuple = options.connected ? palette.eyeRgb : [148, 163, 184];
  const orbGlow: RgbTuple = options.connected ? palette.glowRgb : [248, 113, 113];
  const orbPulse = options.isStreaming
    ? 1 + 0.16 * Math.sin(frame.timeSec * 8.0)
    : 1;
  ctx.beginPath();
  ctx.arc(stemSwayX, orbY, g.antennaOrbR * orbPulse, 0, Math.PI * 2);
  ctx.fillStyle = rgbToCss(orbRgb, options.connected ? 0.96 : 0.72);
  ctx.shadowColor = rgbToCss(orbGlow, options.connected ? 0.85 : 0.55);
  ctx.shadowBlur = options.connected ? 10 : 6;
  ctx.fill();

  // Tiny disconnected dot accent on orb when offline
  if (!options.connected) {
    ctx.shadowBlur = 0;
    ctx.beginPath();
    ctx.arc(stemSwayX, orbY, g.antennaOrbR * 0.42, 0, Math.PI * 2);
    ctx.fillStyle = "#f87171";
    ctx.fill();
  }
  ctx.restore();

  // 2c. Side ear-nubs / acoustic pods
  for (const side of [-1, 1] as const) {
    ctx.save();
    const ex = side * g.earOffsetX - g.earW * 0.5;
    const ey = -g.earH * 0.5;
    traceRoundedRect(ctx, ex, ey, g.earW, g.earH, g.earW * 0.48);
    ctx.fillStyle = "#182234";
    ctx.fill();
    ctx.strokeStyle = "rgba(226, 232, 240, 0.22)";
    ctx.lineWidth = 1;
    ctx.stroke();

    // Luminous side indicator strip
    const stripAlpha = options.isStreaming
      ? 0.85
      : frame.emotion === "listening"
        ? 0.95
        : 0.42;
    const stripX = side > 0 ? ex + g.earW * 0.55 : ex + g.earW * 0.25;
    ctx.beginPath();
    ctx.moveTo(stripX, ey + g.earH * 0.28);
    ctx.lineTo(stripX, ey + g.earH * 0.72);
    ctx.strokeStyle = rgbToCss(palette.eyeRgb, stripAlpha);
    ctx.lineWidth = 1.6;
    ctx.lineCap = "round";
    ctx.stroke();
    ctx.restore();
  }

  // 2d. Main rounded companion head shell
  ctx.save();
  const shellGrad = ctx.createLinearGradient(0, -g.bodyH * 0.5, 0, g.bodyH * 0.5);
  shellGrad.addColorStop(0, "#2b3b54");
  shellGrad.addColorStop(0.45, "#172133");
  shellGrad.addColorStop(1, "#0d1424");

  traceRoundedRect(ctx, -g.bodyW * 0.5, -g.bodyH * 0.5, g.bodyW, g.bodyH, g.bodyR);
  ctx.fillStyle = shellGrad;
  ctx.shadowColor = "rgba(2, 6, 23, 0.42)";
  ctx.shadowBlur = 12;
  ctx.shadowOffsetY = 4;
  ctx.fill();

  // Crisp outer rim stroke for contrast on both light and dark wallpapers
  ctx.shadowBlur = 0;
  ctx.shadowOffsetY = 0;
  ctx.strokeStyle = "rgba(226, 232, 240, 0.3)";
  ctx.lineWidth = 1.4;
  ctx.stroke();

  // Subtle top glossy highlight rim
  ctx.beginPath();
  ctx.moveTo(-g.bodyW * 0.26, -g.bodyH * 0.44);
  ctx.quadraticCurveTo(0, -g.bodyH * 0.48, g.bodyW * 0.26, -g.bodyH * 0.44);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.22)";
  ctx.lineWidth = 1.6;
  ctx.lineCap = "round";
  ctx.stroke();
  ctx.restore();

  // 2e. Inner OLED visor screen with subtle pseudo-3D pitch/yaw parallax
  const visorShiftX = body.headYawRad * g.bodyW * 0.085;
  const visorShiftY = body.headPitchRad * g.bodyH * 0.085;

  ctx.save();
  ctx.translate(visorShiftX, visorShiftY);

  traceRoundedRect(ctx, -g.visorW * 0.5, -g.visorH * 0.5, g.visorW, g.visorH, g.visorR);
  ctx.fillStyle = "#050914";
  ctx.fill();
  ctx.strokeStyle = "rgba(148, 163, 184, 0.2)";
  ctx.lineWidth = 1.1;
  ctx.stroke();

  // Clip face details to visor interior
  ctx.save();
  traceRoundedRect(ctx, -g.visorW * 0.5, -g.visorH * 0.5, g.visorW, g.visorH, g.visorR);
  ctx.clip();

  // Subtle visor glass reflection band
  ctx.beginPath();
  ctx.ellipse(
    -g.visorW * 0.22,
    -g.visorH * 0.44,
    g.visorW * 0.38,
    g.visorH * 0.2,
    -0.16,
    0,
    Math.PI * 2,
  );
  ctx.fillStyle = "rgba(255, 255, 255, 0.045)";
  ctx.fill();

  // Cheek blush & shy stripes
  drawBlush(ctx, frame, g);

  // Expressive minimalist vector eyes
  const eyeOffsetX = g.visorW * 0.225 * frame.face.eyeSpacing;
  const eyeCenterY = -g.visorH * 0.035;
  const baseEyeW = g.visorW * 0.215;
  const baseEyeH = g.visorH * 0.43;

  drawEye(
    ctx,
    frame.leftEye,
    -eyeOffsetX,
    eyeCenterY,
    baseEyeW,
    baseEyeH,
    palette.eyeRgb,
    palette.glowRgb,
    frame.face.eyeGlowIntensity,
  );
  drawEye(
    ctx,
    frame.rightEye,
    eyeOffsetX,
    eyeCenterY,
    baseEyeW,
    baseEyeH,
    palette.eyeRgb,
    palette.glowRgb,
    frame.face.eyeGlowIntensity,
  );

  // Minimalist vector mouth
  drawMouth(ctx, frame, g);

  // Subtle streaming micro-equalizer along lower visor edge
  if (options.isStreaming) {
    ctx.save();
    const barCount = 5;
    const spacing = 4.6;
    const baseY = g.visorH * 0.41;
    for (let i = 0; i < barCount; i += 1) {
      const idx = i - (barCount - 1) / 2;
      const amp = 0.35 + 0.65 * Math.abs(Math.sin(frame.timeSec * 8.5 + i * 0.95));
      const barH = 2.0 + amp * 3.8;
      ctx.fillStyle = rgbToCss(palette.eyeRgb, 0.55 + amp * 0.3);
      traceRoundedRect(ctx, idx * spacing - 1, baseY - barH * 0.5, 2, barH, 1);
      ctx.fill();
    }
    ctx.restore();
  }

  ctx.restore(); // end visor clip
  ctx.restore(); // end visor shift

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
  width = DEFAULT_PET_CANVAS_WIDTH,
  height = DEFAULT_PET_CANVAS_HEIGHT,
  className,
  onPetHead,
  onDragStart,
  onContextMenu,
  onHoverCharacterChange,
}: PetCanvasProps): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [controller] = useState<PetAnimationController>(
    () => new PetAnimationController(emotion),
  );
  const lastActionKeyRef = useRef<number | null>(null);

  // Mutable refs read inside 60fps rAF loop without restarting the loop
  const renderOptsRef = useRef({ dndMode, connected, isStreaming });
  renderOptsRef.current = { dndMode, connected, isStreaming };

  const sizeRef = useRef({ width, height });
  sizeRef.current = { width, height };

  const hoverRef = useRef(false);
  const pointerTrackRef = useRef<PointerTrackState | null>(null);
  const suppressNextClickRef = useRef(false);
  const ripplesRef = useRef<PatRipple[]>([]);

  const [cursorMode, setCursorMode] = useState<"default" | "pointer" | "grabbing">(
    "default",
  );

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
      }
    }
  }, [action, actionTriggerKey, controller]);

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

    const renderFrame = (nowMs: number) => {
      if (cancelled) {
        return;
      }

      const dtSec =
        lastTimeMs === null ? 1 / 60 : Math.max(0, (nowMs - lastTimeMs) / 1000);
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

      const frame = controller.step(dtSec);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawPetFrame(ctx, logicalW, logicalH, frame, {
        dndMode: renderOptsRef.current.dndMode,
        connected: renderOptsRef.current.connected,
        isStreaming: renderOptsRef.current.isStreaming,
        ripples: ripplesRef.current,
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

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      const active = pointerTrackRef.current;
      // Native OS window dragging (Tauri startDragging) can swallow pointerup.
      if (active && active.dragStarted && (event.buttons & 1) === 0) {
        pointerTrackRef.current = null;
      }

      const { x, y } = getLocalCoords(event.clientX, event.clientY);
      const frame = controller.getCurrentFrame();
      const hit = hitTestPetCharacter(x, y, width, height, frame, dndMode);

      updateHoverState(hit.overCharacter);

      // Subtle eye gaze tracking toward cursor
      const nx = clamp((x - width * 0.5) / (width * 0.5), -1, 1);
      const ny = clamp((y - height * 0.54) / (height * 0.5), -1, 1);
      controller.setLookTarget(nx, ny);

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
          // Release pointer capture before delegating native OS window dragging
          try {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId);
            }
          } catch {
            // Ignore in non-supporting environments (e.g. jsdom).
          }
          onDragStart?.();
        }
      }
    },
    [controller, dndMode, getLocalCoords, height, onDragStart, updateHoverState, width],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      if (event.button !== 0) {
        return;
      }

      suppressNextClickRef.current = false;

      const { x, y } = getLocalCoords(event.clientX, event.clientY);
      const frame = controller.getCurrentFrame();
      const hit = hitTestPetCharacter(x, y, width, height, frame, dndMode);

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
        dragStarted: false,
      };

      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore in environments without pointer capture (e.g. jsdom).
      }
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
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore in jsdom.
      }

      const { x, y } = getLocalCoords(event.clientX, event.clientY);
      const frame = controller.getCurrentFrame();
      const hit = hitTestPetCharacter(x, y, width, height, frame, dndMode);
      updateHoverState(hit.overCharacter);

      if (!active.dragStarted && active.inHeadRegion) {
        suppressNextClickRef.current = true;
        emitPatRipple(x, y);
        onPetHead?.(DEFAULT_PET_HEAD_INTENSITY);
      }
    },
    [controller, dndMode, emitPatRipple, getLocalCoords, height, onPetHead, updateHoverState, width],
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
      const hit = hitTestPetCharacter(x, y, width, height, frame, dndMode);
      if (hit.inHeadRegion) {
        emitPatRipple(x, y);
        onPetHead?.(DEFAULT_PET_HEAD_INTENSITY);
      }
    },
    [controller, dndMode, emitPatRipple, getLocalCoords, height, onPetHead, width],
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
