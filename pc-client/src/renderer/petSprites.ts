/**
 * Illustrated Aristocratic Semi-Painterly Cow-Cat (奶牛猫) 2D Layered Sprite Registry
 *
 * Memory-optimized architecture:
 * - All sprites are 288x288 high-quality WebP (sharp at up to 150% HiDPI on 192x176 canvas,
 *   ~85% smaller on disk and ~43% smaller decoded RGBA per sprite).
 * - True on-demand lazy loading: only the active outfit's idle/blink/tail are preloaded on
 *   startup; all other emotions, walk, drag, peek, deep-sleep, and custom accessory layers
 *   load lazily on first use.
 * - Automatic outfit eviction: switching between `classic`, `nova_gentleman`, and `nova_lady`
 *   releases inactive HTMLImageElements and zero-sizes inactive offscreen canvases so WebView2
 *   immediately reclaims GPU/RAM texture memory.
 */

import type { Emotion } from "../types/protocol";

import idleUrl from "../assets/pet/idle.webp";
import blinkUrl from "../assets/pet/blink.webp";
import happyUrl from "../assets/pet/happy.webp";
import listeningUrl from "../assets/pet/listening.webp";
import thinkingUrl from "../assets/pet/thinking.webp";
import sleepyUrl from "../assets/pet/sleepy.webp";
import dizzyUrl from "../assets/pet/dizzy.webp";
import surprisedUrl from "../assets/pet/surprised.webp";
import shyUrl from "../assets/pet/shy.webp";
import tailUrl from "../assets/pet/tail.webp";
import tailLadyUrl from "../assets/pet/tail_lady.webp";
import walk0Url from "../assets/pet/walk_0.webp";
import walk1Url from "../assets/pet/walk_1.webp";
import walk2Url from "../assets/pet/walk_2.webp";
import walk3Url from "../assets/pet/walk_3.webp";
import walkBodyUrl from "../assets/pet/walk_body.webp";
import walkTailUrl from "../assets/pet/walk_tail.webp";
import perchUrl from "../assets/pet/perch.webp";
import sleepCurlUrl from "../assets/pet/sleep_curl.webp";
import sleepLoafUrl from "../assets/pet/sleep_loaf.webp";
import dragScruffUrl from "../assets/pet/drag_scruff.webp";
import dragFlailUrl from "../assets/pet/drag_flail.webp";
import dragPoutUrl from "../assets/pet/drag_pout.webp";
import peekNormalUrl from "../assets/pet/peek_normal.webp";
import peekTimidUrl from "../assets/pet/peek_timid.webp";

// Natively-drawn NOVA Gentleman (sleeveless waistcoat) expressions & pose suite
import gentIdleUrl from "../assets/pet/outfit_gentleman_idle.webp";
import gentBlinkUrl from "../assets/pet/outfit_gentleman_blink.webp";
import gentHappyUrl from "../assets/pet/outfit_gentleman_happy.webp";
import gentDizzyUrl from "../assets/pet/outfit_gentleman_dizzy.webp";
import gentSleepyUrl from "../assets/pet/outfit_gentleman_sleepy.webp";
import gentShyUrl from "../assets/pet/outfit_gentleman_shy.webp";
import gentSurprisedUrl from "../assets/pet/outfit_gentleman_surprised.webp";
import gentWalkUrl from "../assets/pet/outfit_gentleman_walk.webp";
import gentPerchUrl from "../assets/pet/outfit_gentleman_perch.webp";
import gentDragScruffUrl from "../assets/pet/outfit_gentleman_drag_scruff.webp";
import gentDragPoutUrl from "../assets/pet/outfit_gentleman_drag_pout.webp";
import gentDragFlailUrl from "../assets/pet/outfit_gentleman_drag_flail.webp";
import gentPeekNormalUrl from "../assets/pet/outfit_gentleman_peek_normal.webp";
import gentPeekTimidUrl from "../assets/pet/outfit_gentleman_peek_timid.webp";

// Natively-drawn NOVA Lady v7 expressions & pose suite
import ladyIdleUrl from "../assets/pet/outfit_lady_idle.webp";
import ladyBlinkUrl from "../assets/pet/outfit_lady_blink.webp";
import ladyHappyUrl from "../assets/pet/outfit_lady_happy.webp";
import ladyDizzyUrl from "../assets/pet/outfit_lady_dizzy.webp";
import ladySleepyUrl from "../assets/pet/outfit_lady_sleepy.webp";
import ladyShyUrl from "../assets/pet/outfit_lady_shy.webp";
import ladySurprisedUrl from "../assets/pet/outfit_lady_surprised.webp";
import ladyWalkUrl from "../assets/pet/outfit_lady_walk.webp";
import ladyPerchUrl from "../assets/pet/outfit_lady_perch.webp";
import ladyDragScruffUrl from "../assets/pet/outfit_lady_drag_scruff.webp";
import ladyDragPoutUrl from "../assets/pet/outfit_lady_drag_pout.webp";
import ladyDragFlailUrl from "../assets/pet/outfit_lady_drag_flail.webp";
import ladyPeekNormalUrl from "../assets/pet/outfit_lady_peek_normal.webp";
import ladyPeekTimidUrl from "../assets/pet/outfit_lady_peek_timid.webp";

// Standalone 2D accessory layers (used for custom mix-and-match in Settings)
import hatGentlemanRedUrl from "../assets/pet/hat_gentleman_red.webp";
import hatLadyRoseUrl from "../assets/pet/hat_lady_rose.webp";
import eyeMonocleUrl from "../assets/pet/eye_monocle.webp";
import neckGentlemanCoatUrl from "../assets/pet/neck_gentleman_coat.webp";
import neckLadyCapeletUrl from "../assets/pet/neck_lady_capelet.webp";
import tailLadyStarLaceUrl from "../assets/pet/tail_lady_star_lace.webp";
import pawsLadyCuffsUrl from "../assets/pet/paws_lady_cuffs.webp";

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

/** Dedicated window/taskbar-perching lounging pose sprite (paws over ledge). */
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

/** Standalone transparent WebP accessory layers for custom mix-and-match in Settings. */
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

/** Normalized pivot point of the front-view tail root inside the square sprite canvas. */
export const TAIL_PIVOT_NORM = {
  x: 266 / 384,
  y: 326 / 384,
} as const;

/** Normalized pivot point of the side-view walking tail root inside the square canvas. */
export const WALK_TAIL_PIVOT_NORM = {
  x: 96 / 384,
  y: 232 / 384,
} as const;

/** Normalized polygon masking out the static tail from sitting sprites. */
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

type CacheBucket = NativeOutfitId | "shared";

interface CachedImageEntry {
  img: HTMLImageElement;
  bucket: CacheBucket;
}

const imageCache = new Map<string, CachedImageEntry>();
const bodyNoTailCache = new Map<string, HTMLCanvasElement>();
let lastActiveOutfit: NativeOutfitId = "classic";

function releaseImage(img: HTMLImageElement): void {
  try {
    img.src = "";
  } catch {
    // Ignore read-only environments (e.g. SSR/jsdom)
  }
}

function ensureLazyImg(
  url: string,
  bucket: CacheBucket = "shared",
): HTMLImageElement | null {
  if (typeof Image === "undefined") {
    return null;
  }
  const existing = imageCache.get(url);
  if (existing) {
    return existing.img;
  }
  const img = new Image();
  img.decoding = "async";
  img.src = url;
  imageCache.set(url, { img, bucket });
  return img;
}

function isSpriteReady(
  img: HTMLImageElement | undefined | null,
): img is HTMLImageElement {
  return Boolean(img && img.complete && img.naturalWidth > 0);
}

/**
 * Releases decoded HTMLImageElements and offscreen tail-masked canvases from
 * previously worn outfits so WebView2/Skia reclaims GPU & RAM texture memory.
 */
export function evictInactiveOutfits(activeOutfit: NativeOutfitId): void {
  if (activeOutfit === lastActiveOutfit) {
    return;
  }
  lastActiveOutfit = activeOutfit;

  for (const [url, entry] of imageCache.entries()) {
    if (entry.bucket !== "shared" && entry.bucket !== activeOutfit) {
      releaseImage(entry.img);
      imageCache.delete(url);
    }
  }

  for (const [key, canvas] of bodyNoTailCache.entries()) {
    if (!key.startsWith(`${activeOutfit}:`)) {
      canvas.width = 0;
      canvas.height = 0;
      bodyNoTailCache.delete(key);
    }
  }
}

/**
 * Lightweight startup preloader: only fetches the active outfit's idle, blink,
 * and tail sprites (3 tiny WebP files) instead of eagerly decoding all 60 sprites.
 */
export function preloadCowCatSprites(
  activeOutfit: NativeOutfitId = "classic",
): void {
  if (typeof Image === "undefined") {
    return;
  }
  evictInactiveOutfits(activeOutfit);

  if (activeOutfit === "classic") {
    ensureLazyImg(COW_CAT_SPRITE_URLS.idle, "classic");
    ensureLazyImg(COW_CAT_SPRITE_URLS.blink, "classic");
    ensureLazyImg(COW_CAT_TAIL_URL, "shared");
  } else {
    const spec = NATIVE_OUTFIT_URLS[activeOutfit];
    ensureLazyImg(spec.expressions.idle, activeOutfit);
    if (spec.expressions.blink) {
      ensureLazyImg(spec.expressions.blink, activeOutfit);
    }
    ensureLazyImg(
      activeOutfit === "nova_lady" ? COW_CAT_TAIL_LADY_URL : COW_CAT_TAIL_URL,
      activeOutfit === "nova_lady" ? "nova_lady" : "shared",
    );
  }
}

/** Returns the loaded articulated side-view walk rig layers (outfit-aware, lazy). */
export function getCowCatWalkRigSprites(
  outfit: NativeOutfitId = "classic",
): {
  body: HTMLImageElement;
  tail: HTMLImageElement;
} | null {
  evictInactiveOutfits(outfit);
  const bodyUrl =
    outfit === "classic"
      ? COW_CAT_WALK_BODY_URL
      : NATIVE_OUTFIT_URLS[outfit].walkBody;
  const bodyImg = ensureLazyImg(bodyUrl, outfit);
  const tailImg = ensureLazyImg(COW_CAT_WALK_TAIL_URL, "shared");
  if (isSpriteReady(bodyImg) && isSpriteReady(tailImg)) {
    return { body: bodyImg, tail: tailImg };
  }
  return null;
}

/** Returns the loaded window/taskbar-perching lounging sprite (outfit-aware, lazy). */
export function getCowCatPerchSprite(
  outfit: NativeOutfitId = "classic",
): HTMLImageElement | null {
  evictInactiveOutfits(outfit);
  const url =
    outfit === "classic" ? COW_CAT_PERCH_URL : NATIVE_OUTFIT_URLS[outfit].perch;
  const img = ensureLazyImg(url, outfit);
  return isSpriteReady(img) ? img : null;
}

/** Returns the loaded Stage-2 deep sleep lying sprite (`sleep_curl` or `sleep_loaf`, lazy). */
export function getCowCatDeepSleepSprite(
  pose: DeepSleepPose,
): HTMLImageElement | null {
  const img = ensureLazyImg(COW_CAT_DEEP_SLEEP_URLS[pose], "shared");
  return isSpriteReady(img) ? img : null;
}

/** Returns the loaded context-aware drag pose sprite (`scruff`, `flail`, or `pout`, lazy). */
export function getCowCatDragSprite(
  pose: DragPose,
  outfit: NativeOutfitId = "classic",
): HTMLImageElement | null {
  evictInactiveOutfits(outfit);
  const url =
    outfit === "classic"
      ? COW_CAT_DRAG_URLS[pose]
      : NATIVE_OUTFIT_URLS[outfit].drag[pose];
  const img = ensureLazyImg(url, outfit);
  return isSpriteReady(img) ? img : null;
}

/** Returns the loaded screen/window edge peeking pose sprite (`normal` or `timid`, lazy). */
export function getCowCatPeekSprite(
  pose: PeekPose,
  outfit: NativeOutfitId = "classic",
): HTMLImageElement | null {
  evictInactiveOutfits(outfit);
  const url =
    outfit === "classic"
      ? COW_CAT_PEEK_URLS[pose]
      : NATIVE_OUTFIT_URLS[outfit].peek[pose];
  const img = ensureLazyImg(url, outfit);
  return isSpriteReady(img) ? img : null;
}

/** Returns a loaded standalone 2D costume accessory layer (for custom mix-and-match, lazy). */
export function getCostumeLayerSprite(
  key: CostumeLayerKey,
): HTMLImageElement | null {
  const img = ensureLazyImg(COSTUME_LAYER_URLS[key], "shared");
  return isSpriteReady(img) ? img : null;
}

/** Returns the loaded side-view walking sprite for the given cycle index (0..3, lazy fallback). */
export function getCowCatWalkSprite(frameIndex: number): HTMLImageElement | null {
  const count = COW_CAT_WALK_URLS.length;
  if (count === 0) {
    return null;
  }
  const idx = ((Math.floor(frameIndex) % count) + count) % count;
  const url = COW_CAT_WALK_URLS[idx];
  if (!url) {
    return null;
  }
  const img = ensureLazyImg(url, "classic");
  return isSpriteReady(img) ? img : null;
}

function buildMaskedBodyCanvas(
  cacheKey: string,
  baseImg: HTMLImageElement,
): HTMLCanvasElement | HTMLImageElement {
  const cached = bodyNoTailCache.get(cacheKey);
  if (cached) {
    return cached;
  }
  if (typeof document === "undefined") {
    return baseImg;
  }
  try {
    const canvas = document.createElement("canvas");
    const w = baseImg.naturalWidth || 288;
    const h = baseImg.naturalHeight || 288;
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
    bodyNoTailCache.set(cacheKey, canvas);
    return canvas;
  } catch {
    return baseImg;
  }
}

/** Returns the loaded independent animated tail sprite (natively adorned for NOVA Lady, lazy). */
export function getCowCatTailSprite(
  outfit: NativeOutfitId = "classic",
): HTMLImageElement | null {
  evictInactiveOutfits(outfit);
  if (outfit === "nova_lady") {
    const ladyTail = ensureLazyImg(COW_CAT_TAIL_LADY_URL, "nova_lady");
    if (isSpriteReady(ladyTail)) {
      return ladyTail;
    }
  }
  const baseTail = ensureLazyImg(COW_CAT_TAIL_URL, "shared");
  return isSpriteReady(baseTail) ? baseTail : null;
}

/**
 * Returns the loaded tail-masked sitting sprite for the requested emotion, blink state,
 * and active outfit (`classic`, `nova_gentleman`, or `nova_lady`), loading lazily on demand.
 */
export function getCowCatSprite(
  emotion: Emotion,
  isBlinking = false,
  outfit: NativeOutfitId = "classic",
): CanvasImageSource | null {
  evictInactiveOutfits(outfit);
  const key: PetSpriteKey = isBlinking && emotion === "idle" ? "blink" : emotion;

  if (outfit !== "classic") {
    const spec = NATIVE_OUTFIT_URLS[outfit];
    const targetUrl = spec.expressions[key] ?? spec.expressions.idle;
    const nativeExpr = ensureLazyImg(targetUrl, outfit);
    if (isSpriteReady(nativeExpr)) {
      return buildMaskedBodyCanvas(`${outfit}:${key}`, nativeExpr);
    }
    const nativeIdle = ensureLazyImg(spec.expressions.idle, outfit);
    if (isSpriteReady(nativeIdle)) {
      return buildMaskedBodyCanvas(`${outfit}:idle`, nativeIdle);
    }
    return null;
  }

  const candidate = ensureLazyImg(COW_CAT_SPRITE_URLS[key], "classic");
  if (isSpriteReady(candidate)) {
    return buildMaskedBodyCanvas(`classic:${key}`, candidate);
  }
  const fallback = ensureLazyImg(COW_CAT_SPRITE_URLS.idle, "classic");
  return isSpriteReady(fallback)
    ? buildMaskedBodyCanvas("classic:idle", fallback)
    : null;
}
