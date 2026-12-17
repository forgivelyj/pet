/**
 * Illustrated Aristocratic Semi-Painterly Cow-Cat (奶牛猫) 2D Layered Sprite Registry
 *
 * Supports 3 100% natively-drawn cohesive visual suites (zero face-mask seams):
 * - `classic`: Pure warm amber-gold eyes across all 9 expressions, walk rig, perch,
 *   deep sleep, 3 context-aware drag poses, and 2 screen/window edge-peek poses.
 * - `nova_gentleman`: Natively-worn sleeveless emerald damask waistcoat + crimson top hat +
 *   gold monocle with emerald-green + gold-rim jewel eyes across expressions, walking,
 *   perching, dragging, and edge peeking.
 * - `nova_lady`: Natively-worn emerald rose-pearl feather hat + pearl-draped Victorian lace
 *   capelet + cream lace-pearl wrist cuffs + swinging lace-gold eight-pointed star tail ring
 *   with emerald-green + gold-rim jewel eyes across expressions, walking, perching,
 *   dragging, and edge peeking.
 *
 * Also retains standalone 2D accessory layers for free custom mix-and-match in Settings.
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
import tailLadyUrl from "../assets/pet/tail_lady.png";
import walk0Url from "../assets/pet/walk_0.png";
import walk1Url from "../assets/pet/walk_1.png";
import walk2Url from "../assets/pet/walk_2.png";
import walk3Url from "../assets/pet/walk_3.png";
import walkBodyUrl from "../assets/pet/walk_body.png";
import walkTailUrl from "../assets/pet/walk_tail.png";
import perchUrl from "../assets/pet/perch.png";
import sleepCurlUrl from "../assets/pet/sleep_curl.png";
import sleepLoafUrl from "../assets/pet/sleep_loaf.png";
import dragScruffUrl from "../assets/pet/drag_scruff.png";
import dragFlailUrl from "../assets/pet/drag_flail.png";
import dragPoutUrl from "../assets/pet/drag_pout.png";
import peekNormalUrl from "../assets/pet/peek_normal.png";
import peekTimidUrl from "../assets/pet/peek_timid.png";

// Natively-drawn NOVA Gentleman (sleeveless waistcoat) expressions & pose suite
import gentIdleUrl from "../assets/pet/outfit_gentleman_idle.png";
import gentBlinkUrl from "../assets/pet/outfit_gentleman_blink.png";
import gentHappyUrl from "../assets/pet/outfit_gentleman_happy.png";
import gentDizzyUrl from "../assets/pet/outfit_gentleman_dizzy.png";
import gentSleepyUrl from "../assets/pet/outfit_gentleman_sleepy.png";
import gentShyUrl from "../assets/pet/outfit_gentleman_shy.png";
import gentSurprisedUrl from "../assets/pet/outfit_gentleman_surprised.png";
import gentWalkUrl from "../assets/pet/outfit_gentleman_walk.png";
import gentPerchUrl from "../assets/pet/outfit_gentleman_perch.png";
import gentDragScruffUrl from "../assets/pet/outfit_gentleman_drag_scruff.png";
import gentDragPoutUrl from "../assets/pet/outfit_gentleman_drag_pout.png";
import gentDragFlailUrl from "../assets/pet/outfit_gentleman_drag_flail.png";
import gentPeekNormalUrl from "../assets/pet/outfit_gentleman_peek_normal.png";
import gentPeekTimidUrl from "../assets/pet/outfit_gentleman_peek_timid.png";

// Natively-drawn NOVA Lady v7 expressions & pose suite
import ladyIdleUrl from "../assets/pet/outfit_lady_idle.png";
import ladyBlinkUrl from "../assets/pet/outfit_lady_blink.png";
import ladyHappyUrl from "../assets/pet/outfit_lady_happy.png";
import ladyDizzyUrl from "../assets/pet/outfit_lady_dizzy.png";
import ladySleepyUrl from "../assets/pet/outfit_lady_sleepy.png";
import ladyShyUrl from "../assets/pet/outfit_lady_shy.png";
import ladySurprisedUrl from "../assets/pet/outfit_lady_surprised.png";
import ladyWalkUrl from "../assets/pet/outfit_lady_walk.png";
import ladyPerchUrl from "../assets/pet/outfit_lady_perch.png";
import ladyDragScruffUrl from "../assets/pet/outfit_lady_drag_scruff.png";
import ladyDragPoutUrl from "../assets/pet/outfit_lady_drag_pout.png";
import ladyDragFlailUrl from "../assets/pet/outfit_lady_drag_flail.png";
import ladyPeekNormalUrl from "../assets/pet/outfit_lady_peek_normal.png";
import ladyPeekTimidUrl from "../assets/pet/outfit_lady_peek_timid.png";

// Standalone 2D accessory layers (used for custom mix-and-match in Settings)
import hatGentlemanRedUrl from "../assets/pet/hat_gentleman_red.png";
import hatLadyRoseUrl from "../assets/pet/hat_lady_rose.png";
import eyeMonocleUrl from "../assets/pet/eye_monocle.png";
import neckGentlemanCoatUrl from "../assets/pet/neck_gentleman_coat.png";
import neckLadyCapeletUrl from "../assets/pet/neck_lady_capelet.png";
import tailLadyStarLaceUrl from "../assets/pet/tail_lady_star_lace.png";
import pawsLadyCuffsUrl from "../assets/pet/paws_lady_cuffs.png";

export type PetSpriteKey = Emotion | "blink";
export type DeepSleepPose = "curl" | "loaf";
export type DragPose = "scruff" | "flail" | "pout";
export type PeekPose = "normal" | "timid";
export type NativeOutfitId = "classic" | "nova_gentleman" | "nova_lady";
export type CostumeLayerKey =
  | "hat_gentleman_red"
  | "hat_lady_rose"
  | "eye_monocle"
  | "neck_gentleman_coat"
  | "neck_lady_capelet"
  | "tail_lady_star_lace"
  | "paws_lady_cuffs";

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
export const COW_CAT_TAIL_LADY_URL: string = tailLadyUrl;
export const COW_CAT_WALK_BODY_URL: string = walkBodyUrl;
export const COW_CAT_WALK_TAIL_URL: string = walkTailUrl;

/** Dedicated Phase 4 window-perching / lounging pose sprite (paws over ledge). */
export const COW_CAT_PERCH_URL: string = perchUrl;

/** Two Stage-2 deep sleep lying poses (curled ball & flat belly loaf). */
export const COW_CAT_DEEP_SLEEP_URLS: Record<DeepSleepPose, string> = {
  curl: sleepCurlUrl,
  loaf: sleepLoafUrl,
};

/** Context-aware lifted/dragged poses (scruff-lift, flailing claws, tsundere pout). */
export const COW_CAT_DRAG_URLS: Record<DragPose, string> = {
  scruff: dragScruffUrl,
  flail: dragFlailUrl,
  pout: dragPoutUrl,
};

/** Dual-expression screen/window edge peeking poses (normal curious & timid cautious). */
export const COW_CAT_PEEK_URLS: Record<PeekPose, string> = {
  normal: peekNormalUrl,
  timid: peekTimidUrl,
};

/** Natively-drawn full expression & pose suites for NOVA Gentleman & NOVA Lady outfits. */
export const NATIVE_OUTFIT_URLS: Record<
  Exclude<NativeOutfitId, "classic">,
  {
    expressions: Partial<Record<PetSpriteKey, string>> & { idle: string };
    walkBody: string;
    perch: string;
    drag: Record<DragPose, string>;
    peek: Record<PeekPose, string>;
  }
> = {
  nova_gentleman: {
    expressions: {
      idle: gentIdleUrl,
      blink: gentBlinkUrl,
      happy: gentHappyUrl,
      listening: gentIdleUrl,
      thinking: gentIdleUrl,
      sleepy: gentSleepyUrl,
      dizzy: gentDizzyUrl,
      surprised: gentSurprisedUrl,
      shy: gentShyUrl,
    },
    walkBody: gentWalkUrl,
    perch: gentPerchUrl,
    drag: {
      scruff: gentDragScruffUrl,
      pout: gentDragPoutUrl,
      flail: gentDragFlailUrl,
    },
    peek: {
      normal: gentPeekNormalUrl,
      timid: gentPeekTimidUrl,
    },
  },
  nova_lady: {
    expressions: {
      idle: ladyIdleUrl,
      blink: ladyBlinkUrl,
      happy: ladyHappyUrl,
      listening: ladyIdleUrl,
      thinking: ladyIdleUrl,
      sleepy: ladySleepyUrl,
      dizzy: ladyDizzyUrl,
      surprised: ladySurprisedUrl,
      shy: ladyShyUrl,
    },
    walkBody: ladyWalkUrl,
    perch: ladyPerchUrl,
    drag: {
      scruff: ladyDragScruffUrl,
      pout: ladyDragPoutUrl,
      flail: ladyDragFlailUrl,
    },
    peek: {
      normal: ladyPeekNormalUrl,
      timid: ladyPeekTimidUrl,
    },
  },
};

/** Standalone transparent PNG accessory layers for custom mix-and-match in Settings. */
export const COSTUME_LAYER_URLS: Record<CostumeLayerKey, string> = {
  hat_gentleman_red: hatGentlemanRedUrl,
  hat_lady_rose: hatLadyRoseUrl,
  eye_monocle: eyeMonocleUrl,
  neck_gentleman_coat: neckGentlemanCoatUrl,
  neck_lady_capelet: neckLadyCapeletUrl,
  tail_lady_star_lace: tailLadyStarLaceUrl,
  paws_lady_cuffs: pawsLadyCuffsUrl,
};

/** 4-frame side-view walking cycle sprites (fallback / legacy reference). */
export const COW_CAT_WALK_URLS: readonly string[] = [
  walk0Url,
  walk1Url,
  walk2Url,
  walk3Url,
];

/** Normalized pivot point of the front-view tail root inside the 384x384 sprite canvas. */
export const TAIL_PIVOT_NORM = {
  x: 266 / 384,
  y: 326 / 384,
} as const;

/** Normalized pivot point of the side-view walking tail root inside the 384x384 canvas. */
export const WALK_TAIL_PIVOT_NORM = {
  x: 96 / 384,
  y: 232 / 384,
} as const;

/** Normalized polygon masking out the static tail from the 384x384 sitting sprites. */
export const TAIL_CUT_POLYGON_NORM: ReadonlyArray<readonly [number, number]> = [
  [276 / 384, 196 / 384],
  [368 / 384, 196 / 384],
  [368 / 384, 368 / 384],
  [258 / 384, 354 / 384],
  [266 / 384, 336 / 384],
  [272 / 384, 320 / 384],
  [275 / 384, 306 / 384],
  [278 / 384, 294 / 384],
];

const spriteCache: Partial<Record<PetSpriteKey, HTMLImageElement>> = {};
const bodyNoTailCache: Record<string, HTMLCanvasElement> = {};
const deepSleepCache: Partial<Record<DeepSleepPose, HTMLImageElement>> = {};
const dragPoseCache: Partial<Record<DragPose, HTMLImageElement>> = {};
const peekPoseCache: Partial<Record<PeekPose, HTMLImageElement>> = {};
const costumeLayerCache: Partial<Record<CostumeLayerKey, HTMLImageElement>> = {};
const nativeOutfitCache: Partial<
  Record<
    Exclude<NativeOutfitId, "classic">,
    {
      expressions: Partial<Record<PetSpriteKey, HTMLImageElement>>;
      walkBody: HTMLImageElement;
      perch: HTMLImageElement;
      drag: Record<DragPose, HTMLImageElement>;
      peek: Record<PeekPose, HTMLImageElement>;
    }
  >
> = {};
const walkFrameCache: HTMLImageElement[] = [];
let tailSprite: HTMLImageElement | null = null;
let tailLadySprite: HTMLImageElement | null = null;
let walkBodySprite: HTMLImageElement | null = null;
let walkTailSprite: HTMLImageElement | null = null;
let perchSprite: HTMLImageElement | null = null;
let preloaded = false;

function loadImg(src: string): HTMLImageElement {
  const img = new Image();
  img.decoding = "async";
  img.src = src;
  return img;
}

/** Preload all cow-cat PNG sprites across Classic, NOVA Gentleman, and NOVA Lady suites. */
export function preloadCowCatSprites(): void {
  if (preloaded || typeof Image === "undefined") {
    return;
  }
  preloaded = true;

  (Object.keys(COW_CAT_SPRITE_URLS) as PetSpriteKey[]).forEach((key) => {
    spriteCache[key] = loadImg(COW_CAT_SPRITE_URLS[key]);
  });

  tailSprite = loadImg(COW_CAT_TAIL_URL);
  tailLadySprite = loadImg(COW_CAT_TAIL_LADY_URL);
  walkBodySprite = loadImg(COW_CAT_WALK_BODY_URL);
  walkTailSprite = loadImg(COW_CAT_WALK_TAIL_URL);
  perchSprite = loadImg(COW_CAT_PERCH_URL);

  (Object.keys(COW_CAT_DEEP_SLEEP_URLS) as DeepSleepPose[]).forEach((pose) => {
    deepSleepCache[pose] = loadImg(COW_CAT_DEEP_SLEEP_URLS[pose]);
  });

  (Object.keys(COW_CAT_DRAG_URLS) as DragPose[]).forEach((pose) => {
    dragPoseCache[pose] = loadImg(COW_CAT_DRAG_URLS[pose]);
  });

  (Object.keys(COW_CAT_PEEK_URLS) as PeekPose[]).forEach((pose) => {
    peekPoseCache[pose] = loadImg(COW_CAT_PEEK_URLS[pose]);
  });

  (Object.keys(NATIVE_OUTFIT_URLS) as Array<Exclude<NativeOutfitId, "classic">>).forEach(
    (id) => {
      const spec = NATIVE_OUTFIT_URLS[id];
      const exprMap: Partial<Record<PetSpriteKey, HTMLImageElement>> = {};
      (Object.keys(spec.expressions) as PetSpriteKey[]).forEach((k) => {
        const url = spec.expressions[k];
        if (url) {
          exprMap[k] = loadImg(url);
        }
      });
      nativeOutfitCache[id] = {
        expressions: exprMap,
        walkBody: loadImg(spec.walkBody),
        perch: loadImg(spec.perch),
        drag: {
          scruff: loadImg(spec.drag.scruff),
          pout: loadImg(spec.drag.pout),
          flail: loadImg(spec.drag.flail),
        },
        peek: {
          normal: loadImg(spec.peek.normal),
          timid: loadImg(spec.peek.timid),
        },
      };
    },
  );

  (Object.keys(COSTUME_LAYER_URLS) as CostumeLayerKey[]).forEach((key) => {
    costumeLayerCache[key] = loadImg(COSTUME_LAYER_URLS[key]);
  });

  COW_CAT_WALK_URLS.forEach((url, idx) => {
    walkFrameCache[idx] = loadImg(url);
  });
}

function isSpriteReady(img: HTMLImageElement | undefined | null): img is HTMLImageElement {
  return Boolean(img && img.complete && img.naturalWidth > 0);
}

/** Returns the loaded articulated side-view walk rig layers (outfit-aware). */
export function getCowCatWalkRigSprites(
  outfit: NativeOutfitId = "classic",
): {
  body: HTMLImageElement;
  tail: HTMLImageElement;
} | null {
  preloadCowCatSprites();
  const bodyImg =
    outfit === "classic"
      ? walkBodySprite
      : nativeOutfitCache[outfit]?.walkBody ?? walkBodySprite;
  if (isSpriteReady(bodyImg) && isSpriteReady(walkTailSprite)) {
    return { body: bodyImg, tail: walkTailSprite };
  }
  return null;
}

/** Returns the loaded window-perching lounging sprite (outfit-aware). */
export function getCowCatPerchSprite(
  outfit: NativeOutfitId = "classic",
): HTMLImageElement | null {
  preloadCowCatSprites();
  const img =
    outfit === "classic"
      ? perchSprite
      : nativeOutfitCache[outfit]?.perch ?? perchSprite;
  return isSpriteReady(img) ? img : null;
}

/** Returns the loaded Stage-2 deep sleep lying sprite (`sleep_curl.png` or `sleep_loaf.png`). */
export function getCowCatDeepSleepSprite(
  pose: DeepSleepPose,
): HTMLImageElement | null {
  preloadCowCatSprites();
  const img = deepSleepCache[pose];
  return isSpriteReady(img) ? img : null;
}

/** Returns the loaded context-aware drag pose sprite (`scruff`, `flail`, or `pout`, outfit-aware). */
export function getCowCatDragSprite(
  pose: DragPose,
  outfit: NativeOutfitId = "classic",
): HTMLImageElement | null {
  preloadCowCatSprites();
  const img =
    outfit === "classic"
      ? dragPoseCache[pose]
      : nativeOutfitCache[outfit]?.drag[pose] ?? dragPoseCache[pose];
  return isSpriteReady(img) ? img : null;
}

/** Returns the loaded screen/window edge peeking pose sprite (`normal` or `timid`, outfit-aware). */
export function getCowCatPeekSprite(
  pose: PeekPose,
  outfit: NativeOutfitId = "classic",
): HTMLImageElement | null {
  preloadCowCatSprites();
  const img =
    outfit === "classic"
      ? peekPoseCache[pose]
      : nativeOutfitCache[outfit]?.peek[pose] ?? peekPoseCache[pose];
  return isSpriteReady(img) ? img : null;
}

/** Returns a loaded standalone 2D costume accessory PNG layer (for custom mix-and-match). */
export function getCostumeLayerSprite(
  key: CostumeLayerKey,
): HTMLImageElement | null {
  preloadCowCatSprites();
  const img = costumeLayerCache[key];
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

function buildMaskedBodyCanvas(
  cacheKey: string,
  baseImg: HTMLImageElement,
): HTMLCanvasElement | HTMLImageElement {
  const cached = bodyNoTailCache[cacheKey];
  if (cached) {
    return cached;
  }
  if (typeof document === "undefined") {
    return baseImg;
  }
  try {
    const canvas = document.createElement("canvas");
    const w = baseImg.naturalWidth || 384;
    const h = baseImg.naturalHeight || 384;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return baseImg;
    }
    ctx.drawImage(baseImg, 0, 0, w, h);
    ctx.globalCompositeOperation = "destination-out";
    ctx.beginPath();
    TAIL_CUT_POLYGON_NORM.forEach(([nx, ny], idx) => {
      if (idx === 0) {
        ctx.moveTo(nx * w, ny * h);
      } else {
        ctx.lineTo(nx * w, ny * h);
      }
    });
    ctx.closePath();
    ctx.fill();
    ctx.globalCompositeOperation = "source-over";
    bodyNoTailCache[cacheKey] = canvas;
    return canvas;
  } catch {
    return baseImg;
  }
}

/** Returns the loaded independent animated tail sprite (natively adorned for NOVA Lady). */
export function getCowCatTailSprite(
  outfit: NativeOutfitId = "classic",
): HTMLImageElement | null {
  preloadCowCatSprites();
  if (outfit === "nova_lady" && isSpriteReady(tailLadySprite)) {
    return tailLadySprite;
  }
  return isSpriteReady(tailSprite) ? tailSprite : null;
}

/**
 * Returns the loaded tail-masked sitting sprite for the requested emotion, blink state,
 * and active outfit (`classic`, `nova_gentleman`, or `nova_lady`).
 */
export function getCowCatSprite(
  emotion: Emotion,
  isBlinking = false,
  outfit: NativeOutfitId = "classic",
): CanvasImageSource | null {
  preloadCowCatSprites();
  const key: PetSpriteKey = isBlinking && emotion === "idle" ? "blink" : emotion;

  if (outfit !== "classic") {
    const exprs = nativeOutfitCache[outfit]?.expressions;
    const nativeExpr = exprs?.[key] ?? exprs?.idle;
    if (isSpriteReady(nativeExpr)) {
      return buildMaskedBodyCanvas(`${outfit}:${key}`, nativeExpr);
    }
  }

  const candidate = spriteCache[key];
  if (isSpriteReady(candidate)) {
    return buildMaskedBodyCanvas(`classic:${key}`, candidate);
  }
  const fallback = spriteCache.idle;
  return isSpriteReady(fallback)
    ? buildMaskedBodyCanvas("classic:idle", fallback)
    : null;
}
