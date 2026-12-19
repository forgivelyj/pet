/**
 * Natively-drawn outfit sprite suites (NOVA Gentleman & NOVA Lady).
 * Excluded from the free base release bundle via Vite alias unless VITE_ENABLE_OUTFITS=true.
 */

import type { DragPose, NativeOutfitId, PeekPose, PetSpriteKey } from "./petSprites";

import tailLadyUrl from "../assets/pet/tail_lady.webp";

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

export interface NativeOutfitSuiteSpec {
  expressions: Partial<Record<PetSpriteKey, string>> & { idle: string };
  walkBody: string;
  perch: string;
  drag: Record<DragPose, string>;
  peek: Record<PeekPose, string>;
}

export const COW_CAT_TAIL_LADY_URL: string | null = tailLadyUrl;

export const NATIVE_OUTFIT_URLS: Record<
  Exclude<NativeOutfitId, "classic">,
  NativeOutfitSuiteSpec
> | null = {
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
