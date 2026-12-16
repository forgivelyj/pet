/**
 * Illustrated Chibi Kawaii Cow-Cat (奶牛猫) transparent PNG sprite registry.
 *
 * All 8 emotions share identical union-cropped transparent RGBA framing
 * (384x384) so switching expressions or blinking never shifts the character.
 */

import type { Emotion } from "../types/protocol";

import idleUrl from "../assets/pet/idle.png";
import happyUrl from "../assets/pet/happy.png";
import listeningUrl from "../assets/pet/listening.png";
import thinkingUrl from "../assets/pet/thinking.png";
import sleepyUrl from "../assets/pet/sleepy.png";
import dizzyUrl from "../assets/pet/dizzy.png";
import surprisedUrl from "../assets/pet/surprised.png";
import shyUrl from "../assets/pet/shy.png";

export const COW_CAT_SPRITE_URLS: Record<Emotion, string> = {
  idle: idleUrl,
  happy: happyUrl,
  listening: listeningUrl,
  thinking: thinkingUrl,
  sleepy: sleepyUrl,
  dizzy: dizzyUrl,
  surprised: surprisedUrl,
  shy: shyUrl,
};

const spriteCache: Partial<Record<Emotion, HTMLImageElement>> = {};
let preloaded = false;

/** Preload all 8 cow-cat PNG sprites in browser/WebView environments. */
export function preloadCowCatSprites(): void {
  if (preloaded || typeof Image === "undefined") {
    return;
  }
  preloaded = true;

  (Object.keys(COW_CAT_SPRITE_URLS) as Emotion[]).forEach((emotion) => {
    const img = new Image();
    img.decoding = "async";
    img.src = COW_CAT_SPRITE_URLS[emotion];
    spriteCache[emotion] = img;
  });
}

function isSpriteReady(img: HTMLImageElement | undefined): img is HTMLImageElement {
  return Boolean(img && img.complete && img.naturalWidth > 0);
}

/**
 * Returns the loaded transparent PNG sprite for the given emotion.
 * When `emotion === "idle"` and `isBlinking` is true, substitutes the
 * peaceful closed-eye `sleepy` sprite for natural blinking.
 */
export function getCowCatSprite(
  emotion: Emotion,
  isBlinking = false,
): HTMLImageElement | null {
  preloadCowCatSprites();

  const targetEmotion: Emotion =
    emotion === "idle" && isBlinking ? "sleepy" : emotion;

  const primary = spriteCache[targetEmotion];
  if (isSpriteReady(primary)) {
    return primary;
  }

  const fallback = spriteCache.idle;
  if (isSpriteReady(fallback)) {
    return fallback;
  }

  return null;
}
