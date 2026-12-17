/**
 * Illustrated Chibi Kawaii Cow-Cat (奶牛猫) 2D Layered Sprite Registry
 *
 * All 8 emotions + dedicated pixel-aligned `blink` frame share identical
 * union-cropped transparent RGBA framing (384x384).
 *
 * Phase 3 layered decomposition:
 * - `tail.png` holds the isolated cow-cat tail with an extended behind-hip root
 *   so rotating ±20° around `TAIL_PIVOT_NORM` never exposes a seam or gap.
 * - Each loaded emotion sprite is masked once into an offscreen 384x384 canvas
 *   removing the static tail (`TAIL_CUT_POLYGON_NORM`), so the live animated
 *   tail layer renders smoothly behind all 9 expressions.
 */

import type { Emotion } from "../types/protocol";

import idleUrl from "../assets/pet/idle.png";
import blinkUrl from "../assets/pet/blink.png";
import happyUrl from "../assets/pet/happy.png";
import listeningUrl from "../assets/pet/listening.png";
import thinkingUrl from "../assets/pet/thinking.png";
import sleepyUrl from "../assets/pet/sleepy.png";
import dizzyUrl from "../assets/pet/dizzy.png";
import surprisedUrl from "../assets/pet/surprised.png";
import shyUrl from "../assets/pet/shy.png";
import tailUrl from "../assets/pet/tail.png";
import walk0Url from "../assets/pet/walk_0.png";
import walk1Url from "../assets/pet/walk_1.png";
import walk2Url from "../assets/pet/walk_2.png";
import walk3Url from "../assets/pet/walk_3.png";
import perchUrl from "../assets/pet/perch.png";
import sleepCurlUrl from "../assets/pet/sleep_curl.png";
import sleepLoafUrl from "../assets/pet/sleep_loaf.png";

export type PetSpriteKey = Emotion | "blink";
export type DeepSleepPose = "curl" | "loaf";

export const COW_CAT_SPRITE_URLS: Record<PetSpriteKey, string> = {
  idle: idleUrl,
  blink: blinkUrl,
  happy: happyUrl,
  listening: listeningUrl,
  thinking: thinkingUrl,
  sleepy: sleepyUrl,
  dizzy: dizzyUrl,
  surprised: surprisedUrl,
  shy: shyUrl,
};

export const COW_CAT_TAIL_URL: string = tailUrl;

/** Dedicated Phase 4 window-perching / lounging pose sprite (paws over ledge). */
export const COW_CAT_PERCH_URL: string = perchUrl;

/** Two Stage-2 deep sleep lying poses (curled ball & flat belly loaf). */
export const COW_CAT_DEEP_SLEEP_URLS: Record<DeepSleepPose, string> = {
  curl: sleepCurlUrl,
  loaf: sleepLoafUrl,
};

/** 4-frame side-view walking cycle sprites (facing right; mirrored for walking left). */
export const COW_CAT_WALK_URLS: readonly string[] = [
  walk0Url,
  walk1Url,
  walk2Url,
  walk3Url,
];

/** Normalized pivot point of the tail root inside the 384x384 sprite canvas. */
export const TAIL_PIVOT_NORM = {
  x: 266 / 384,
  y: 326 / 384,
} as const;

/** Normalized polygon masking out the static tail from the 384x384 emotion sprites. */
export const TAIL_CUT_POLYGON_NORM: ReadonlyArray<readonly [number, number]> = [
  [281 / 384, 198 / 384],
  [350 / 384, 198 / 384],
  [350 / 384, 358 / 384],
  [264 / 384, 350 / 384],
  [270 / 384, 336 / 384],
  [275 / 384, 322 / 384],
  [278 / 384, 308 / 384],
  [281 / 384, 295 / 384],
];

const spriteCache: Partial<Record<PetSpriteKey, HTMLImageElement>> = {};
const bodyNoTailCache: Partial<Record<PetSpriteKey, HTMLCanvasElement>> = {};
const deepSleepCache: Partial<Record<DeepSleepPose, HTMLImageElement>> = {};
const walkFrameCache: HTMLImageElement[] = [];
let tailSprite: HTMLImageElement | null = null;
let perchSprite: HTMLImageElement | null = null;
let preloaded = false;

/** Preload all cow-cat PNG sprites (tail, walk cycle, window perch, and deep sleep poses). */
export function preloadCowCatSprites(): void {
  if (preloaded || typeof Image === "undefined") {
    return;
  }
  preloaded = true;

  (Object.keys(COW_CAT_SPRITE_URLS) as PetSpriteKey[]).forEach((key) => {
    const img = new Image();
    img.decoding = "async";
    img.src = COW_CAT_SPRITE_URLS[key];
    spriteCache[key] = img;
  });

  const tail = new Image();
  tail.decoding = "async";
  tail.src = COW_CAT_TAIL_URL;
  tailSprite = tail;

  const perch = new Image();
  perch.decoding = "async";
  perch.src = COW_CAT_PERCH_URL;
  perchSprite = perch;

  (Object.keys(COW_CAT_DEEP_SLEEP_URLS) as DeepSleepPose[]).forEach((pose) => {
    const img = new Image();
    img.decoding = "async";
    img.src = COW_CAT_DEEP_SLEEP_URLS[pose];
    deepSleepCache[pose] = img;
  });

  COW_CAT_WALK_URLS.forEach((url, idx) => {
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    walkFrameCache[idx] = img;
  });
}

function isSpriteReady(img: HTMLImageElement | undefined | null): img is HTMLImageElement {
  return Boolean(img && img.complete && img.naturalWidth > 0);
}

/** Returns the loaded window-perching lounging sprite (`perch.png`). */
export function getCowCatPerchSprite(): HTMLImageElement | null {
  preloadCowCatSprites();
  return isSpriteReady(perchSprite) ? perchSprite : null;
}

/** Returns the loaded Stage-2 deep sleep lying sprite (`sleep_curl.png` or `sleep_loaf.png`). */
export function getCowCatDeepSleepSprite(
  pose: DeepSleepPose,
): HTMLImageElement | null {
  preloadCowCatSprites();
  const img = deepSleepCache[pose];
  return isSpriteReady(img) ? img : null;
}

/** Returns the loaded side-view walking sprite for the given cycle index (0..3). */
export function getCowCatWalkSprite(frameIndex: number): HTMLImageElement | null {
  preloadCowCatSprites();
  const count = COW_CAT_WALK_URLS.length;
  if (count === 0) {
    return null;
  }
  const idx = ((Math.floor(frameIndex) % count) + count) % count;
  const img = walkFrameCache[idx];
  return isSpriteReady(img) ? img : null;
}

function getOrBuildBodyWithoutTail(
  key: PetSpriteKey,
  img: HTMLImageElement,
): HTMLCanvasElement | HTMLImageElement {
  const cached = bodyNoTailCache[key];
  if (cached) {
    return cached;
  }
  if (typeof document === "undefined") {
    return img;
  }
  try {
    const canvas = document.createElement("canvas");
    const w = img.naturalWidth || 384;
    const h = img.naturalHeight || 384;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return img;
    }
    ctx.drawImage(img, 0, 0, w, h);
    ctx.globalCompositeOperation = "destination-out";
    ctx.beginPath();
    TAIL_CUT_POLYGON_NORM.forEach(([nx, ny], idx) => {
      const px = nx * w;
      const py = ny * h;
      if (idx === 0) {
        ctx.moveTo(px, py);
      } else {
        ctx.lineTo(px, py);
      }
    });
    ctx.closePath();
    ctx.fill();
    ctx.globalCompositeOperation = "source-over";
    bodyNoTailCache[key] = canvas;
    return canvas;
  } catch {
    return img;
  }
}

/** Returns the loaded isolated tail PNG sprite for animated behind-body rendering. */
export function getCowCatTailSprite(): HTMLImageElement | null {
  preloadCowCatSprites();
  return isSpriteReady(tailSprite) ? tailSprite : null;
}

/**
 * Returns the loaded transparent PNG sprite (or tail-masked body canvas when the
 * animated tail layer is ready) for the given emotion.
 * When `emotion === "idle"` and `isBlinking` is true, substitutes the dedicated
 * ear-aligned `blink.png` frame (0px ear shift vs `idle.png`) for crisp blinking.
 */
export function getCowCatSprite(
  emotion: Emotion,
  isBlinking = false,
): CanvasImageSource | null {
  preloadCowCatSprites();

  const targetKey: PetSpriteKey =
    emotion === "idle" && isBlinking ? "blink" : emotion;
  const useLayeredTail = isSpriteReady(tailSprite);

  const primary = spriteCache[targetKey];
  if (isSpriteReady(primary)) {
    return useLayeredTail ? getOrBuildBodyWithoutTail(targetKey, primary) : primary;
  }

  const fallback = spriteCache.idle;
  if (isSpriteReady(fallback)) {
    return useLayeredTail ? getOrBuildBodyWithoutTail("idle", fallback) : fallback;
  }

  return null;
}
