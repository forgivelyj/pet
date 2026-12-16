/**
 * Illustrated Chibi Kawaii Cow-Cat (奶牛猫) transparent PNG sprite registry.
 *
 * All 8 emotions + dedicated pixel-aligned `blink` frame share identical
 * union-cropped transparent RGBA framing (384x384) so switching expressions
 * or blinking never shifts the ears or body silhouette.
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

export type PetSpriteKey = Emotion | "blink";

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

const spriteCache: Partial<Record<PetSpriteKey, HTMLImageElement>> = {};
let preloaded = false;

/** Preload all cow-cat PNG sprites in browser/WebView environments. */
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
}

function isSpriteReady(img: HTMLImageElement | undefined): img is HTMLImageElement {
  return Boolean(img && img.complete && img.naturalWidth > 0);
}

/**
 * Returns the loaded transparent PNG sprite for the given emotion.
 * When `emotion === "idle"` and `isBlinking` is true, substitutes the dedicated
 * ear-aligned `blink.png` frame (0px ear shift vs `idle.png`) for crisp blinking.
 */
export function getCowCatSprite(
  emotion: Emotion,
  isBlinking = false,
): HTMLImageElement | null {
  preloadCowCatSprites();

  const targetKey: PetSpriteKey =
    emotion === "idle" && isBlinking ? "blink" : emotion;

  const primary = spriteCache[targetKey];
  if (isSpriteReady(primary)) {
    return primary;
  }

  const fallback = spriteCache.idle;
  if (isSpriteReady(fallback)) {
    return fallback;
  }

  return null;
}
