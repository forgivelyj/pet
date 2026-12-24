/**
 * Paper-doll Rig (底图 + 锚点挂件叠加) Accessory Registry & Bone-Socket Renderer
 *
 * Replaces O(N_poses * M_outfits) full-body outfit redraws with a single canonical
 * cow-cat base sprite set plus compact transparent accessory layers anchored to
 * anatomical sockets (`head`, `neck`, `paws`, `tail`) across every pose.
 */

import {
  normalizeCostumeSettings,
  type PetCostumeSettings,
} from "../ws/localBrain";

import hatGentlemanRedUrl from "../assets/pet/hat_gentleman_red.webp";
import hatLadyRoseUrl from "../assets/pet/hat_lady_rose.webp";
import eyeMonocleUrl from "../assets/pet/eye_monocle.webp";
import neckGentlemanCoatUrl from "../assets/pet/neck_gentleman_coat.webp";
import neckLadyCapeletUrl from "../assets/pet/neck_lady_capelet.webp";
import pawsLadyCuffsUrl from "../assets/pet/paws_lady_cuffs.webp";
import tailLadyStarLaceUrl from "../assets/pet/tail_lady_star_lace.webp";

export type PaperDollPoseMode =
  | "sitting"
  | "crouch"
  | "perch"
  | "walking"
  | "drag_pout"
  | "drag_scruff"
  | "drag_flail"
  | "edge_peek"
  | "vertical_peek"
  | "deep_sleep";

export type PaperDollSocket = "head" | "neck" | "paws" | "tail";

export type AccessoryAssetId =
  | "hat_gentleman_red"
  | "hat_lady_rose"
  | "eye_monocle"
  | "neck_gentleman_coat"
  | "neck_lady_capelet"
  | "paws_lady_cuffs"
  | "tail_lady_star_lace";

export interface PaperDollAnchor {
  /** Normalized horizontal center in [0, 1] relative to the 288x288 base sprite square. */
  cx: number;
  /** Normalized vertical center in [0, 1] relative to the 288x288 base sprite square. */
  cy: number;
  /** Normalized rendered width relative to `spriteSize` (height preserves natural aspect ratio). */
  w: number;
  /** Clockwise rotation angle in degrees in local sprite space. */
  angleDeg: number;
  /** Anatomical bone socket driving dynamic follow motion (head tilt, breathing, paw tuck, tail wag). */
  socket: PaperDollSocket;
}

export interface PoseAnchorTable {
  hatGentleman?: PaperDollAnchor;
  hatLady?: PaperDollAnchor;
  eyeMonocle?: PaperDollAnchor;
  neckGentleman?: PaperDollAnchor;
  neckLady?: PaperDollAnchor;
  pawLeft?: PaperDollAnchor;
  pawRight?: PaperDollAnchor;
  tailRing?: PaperDollAnchor;
}

export const PAPER_DOLL_ASSET_URLS: Record<AccessoryAssetId, string> = {
  hat_gentleman_red: hatGentlemanRedUrl,
  hat_lady_rose: hatLadyRoseUrl,
  eye_monocle: eyeMonocleUrl,
  neck_gentleman_coat: neckGentlemanCoatUrl,
  neck_lady_capelet: neckLadyCapeletUrl,
  paws_lady_cuffs: pawsLadyCuffsUrl,
  tail_lady_star_lace: tailLadyStarLaceUrl,
};

/**
 * Pixel-calibrated normalized anchor coordinates across all active poses.
 */
export const PAPER_DOLL_POSE_ANCHORS: Record<
  Exclude<PaperDollPoseMode, "deep_sleep">,
  PoseAnchorTable
> = {
  sitting: {
    hatGentleman: { cx: 0.482, cy: 0.145, w: 0.295, angleDeg: -5, socket: "head" },
    hatLady: { cx: 0.498, cy: 0.148, w: 0.335, angleDeg: -4, socket: "head" },
    eyeMonocle: { cx: 0.612, cy: 0.398, w: 0.195, angleDeg: 0, socket: "head" },
    neckGentleman: { cx: 0.48, cy: 0.652, w: 0.43, angleDeg: 0, socket: "neck" },
    neckLady: { cx: 0.48, cy: 0.646, w: 0.478, angleDeg: 0, socket: "neck" },
    pawLeft: { cx: 0.408, cy: 0.858, w: 0.132, angleDeg: -3, socket: "paws" },
    pawRight: { cx: 0.556, cy: 0.858, w: 0.132, angleDeg: 3, socket: "paws" },
  },
  crouch: {
    hatGentleman: { cx: 0.488, cy: 0.218, w: 0.295, angleDeg: -4, socket: "head" },
    hatLady: { cx: 0.504, cy: 0.22, w: 0.335, angleDeg: -3, socket: "head" },
    eyeMonocle: { cx: 0.615, cy: 0.466, w: 0.192, angleDeg: 0, socket: "head" },
    neckGentleman: { cx: 0.485, cy: 0.722, w: 0.43, angleDeg: 0, socket: "neck" },
    neckLady: { cx: 0.485, cy: 0.715, w: 0.478, angleDeg: 0, socket: "neck" },
  },
  perch: {
    hatGentleman: { cx: 0.335, cy: 0.206, w: 0.285, angleDeg: -6, socket: "head" },
    hatLady: { cx: 0.352, cy: 0.208, w: 0.322, angleDeg: -5, socket: "head" },
    eyeMonocle: { cx: 0.448, cy: 0.44, w: 0.18, angleDeg: 0, socket: "head" },
    neckGentleman: { cx: 0.336, cy: 0.66, w: 0.395, angleDeg: -2, socket: "neck" },
    neckLady: { cx: 0.336, cy: 0.654, w: 0.44, angleDeg: -2, socket: "neck" },
    pawLeft: { cx: 0.224, cy: 0.808, w: 0.122, angleDeg: -8, socket: "paws" },
    pawRight: { cx: 0.422, cy: 0.824, w: 0.125, angleDeg: 6, socket: "paws" },
    tailRing: { cx: 0.896, cy: 0.784, w: 0.088, angleDeg: 18, socket: "tail" },
  },
  walking: {
    hatGentleman: { cx: 0.59, cy: 0.156, w: 0.285, angleDeg: 6, socket: "head" },
    hatLady: { cx: 0.605, cy: 0.158, w: 0.32, angleDeg: 7, socket: "head" },
    eyeMonocle: { cx: 0.572, cy: 0.434, w: 0.192, angleDeg: 0, socket: "head" },
    neckGentleman: { cx: 0.536, cy: 0.625, w: 0.415, angleDeg: 12, socket: "neck" },
    neckLady: { cx: 0.534, cy: 0.62, w: 0.455, angleDeg: 12, socket: "neck" },
  },
  drag_pout: {
    hatGentleman: { cx: 0.482, cy: 0.128, w: 0.285, angleDeg: -4, socket: "head" },
    hatLady: { cx: 0.498, cy: 0.132, w: 0.322, angleDeg: -3, socket: "head" },
    eyeMonocle: { cx: 0.596, cy: 0.338, w: 0.182, angleDeg: 0, socket: "head" },
    neckGentleman: { cx: 0.478, cy: 0.536, w: 0.395, angleDeg: 0, socket: "neck" },
    neckLady: { cx: 0.478, cy: 0.532, w: 0.435, angleDeg: 0, socket: "neck" },
  },
  drag_scruff: {
    hatGentleman: { cx: 0.468, cy: 0.132, w: 0.275, angleDeg: -8, socket: "head" },
    hatLady: { cx: 0.484, cy: 0.135, w: 0.312, angleDeg: -7, socket: "head" },
    eyeMonocle: { cx: 0.576, cy: 0.348, w: 0.176, angleDeg: -3, socket: "head" },
    neckGentleman: { cx: 0.466, cy: 0.54, w: 0.388, angleDeg: -3, socket: "neck" },
    neckLady: { cx: 0.466, cy: 0.535, w: 0.428, angleDeg: -3, socket: "neck" },
  },
  drag_flail: {
    hatGentleman: { cx: 0.48, cy: 0.126, w: 0.285, angleDeg: -5, socket: "head" },
    hatLady: { cx: 0.496, cy: 0.13, w: 0.322, angleDeg: -4, socket: "head" },
    eyeMonocle: { cx: 0.596, cy: 0.336, w: 0.182, angleDeg: 0, socket: "head" },
    neckGentleman: { cx: 0.478, cy: 0.532, w: 0.398, angleDeg: 0, socket: "neck" },
    neckLady: { cx: 0.478, cy: 0.528, w: 0.438, angleDeg: 0, socket: "neck" },
  },
  edge_peek: {
    hatGentleman: { cx: 0.68, cy: 0.186, w: 0.285, angleDeg: -21, socket: "head" },
    hatLady: { cx: 0.696, cy: 0.188, w: 0.32, angleDeg: -19, socket: "head" },
    eyeMonocle: { cx: 0.88, cy: 0.386, w: 0.175, angleDeg: -12, socket: "head" },
    neckGentleman: { cx: 0.832, cy: 0.628, w: 0.335, angleDeg: -18, socket: "neck" },
    neckLady: { cx: 0.832, cy: 0.622, w: 0.37, angleDeg: -18, socket: "neck" },
  },
  vertical_peek: {
    hatGentleman: { cx: 0.502, cy: 0.605, w: 0.28, angleDeg: 175, socket: "head" },
    hatLady: { cx: 0.488, cy: 0.602, w: 0.315, angleDeg: 176, socket: "head" },
    eyeMonocle: { cx: 0.388, cy: 0.352, w: 0.182, angleDeg: 180, socket: "head" },
  },
};

export interface PaperDollResolveContext {
  /** True when rendering `dnd_study.webp` (cat already wears round reading glasses & open book). */
  isStudying?: boolean;
  /** True when rendering `drink_rest.webp` / `drink_lap.webp` (goblet stands in front of collar/paws). */
  isDrinking?: boolean;
  /** True when front paws are tucked (`paws_tuck` / `perch_paws_tuck`). */
  isPawTucked?: boolean;
}

export interface ResolvedAccessoryPlacement {
  assetId: AccessoryAssetId;
  url: string;
  anchor: PaperDollAnchor;
}

/**
 * Resolves the back-to-front ordered list of accessory overlays for a given costume & pose.
 * Pure & deterministic for unit testing in Node without a browser DOM.
 */
export function resolvePaperDollPlacements(
  rawCostume: PetCostumeSettings | undefined,
  poseMode: PaperDollPoseMode,
  context?: PaperDollResolveContext,
): ResolvedAccessoryPlacement[] {
  if (!rawCostume || poseMode === "deep_sleep") {
    return [];
  }
  const costume = normalizeCostumeSettings(rawCostume);
  const hasAny =
    costume.hat !== "none" ||
    costume.eyewear !== "none" ||
    costume.neckwear !== "none" ||
    costume.pawwear !== "none" ||
    costume.tailwear !== "none";
  if (!hasAny) {
    return [];
  }

  const table = PAPER_DOLL_POSE_ANCHORS[poseMode];
  const placements: ResolvedAccessoryPlacement[] = [];
  const push = (assetId: AccessoryAssetId, anchor: PaperDollAnchor | undefined) => {
    if (!anchor) {
      return;
    }
    placements.push({
      assetId,
      url: PAPER_DOLL_ASSET_URLS[assetId],
      anchor,
    });
  };

  // 1. Front paw cuffs (suppressed during book study or goblet drinking)
  if (
    costume.pawwear === "lady_cuffs" &&
    !context?.isStudying &&
    !context?.isDrinking &&
    table.pawLeft &&
    table.pawRight
  ) {
    const tuckLift = context?.isPawTucked ? -0.024 : 0;
    push("paws_lady_cuffs", {
      ...table.pawLeft,
      cy: table.pawLeft.cy + tuckLift,
    });
    push("paws_lady_cuffs", {
      ...table.pawRight,
      cy: table.pawRight.cy + tuckLift,
    });
  }

  // 2. Tail star-lace anklet for poses with baked tail (sitting uses animated `tail_lady.webp`)
  if (costume.tailwear === "lady_star_lace" && table.tailRing) {
    push("tail_lady_star_lace", table.tailRing);
  }

  // 3. Collar waistcoat / shoulder capelet (suppressed only when holding filigree goblet in front of chest)
  if (!context?.isDrinking) {
    if (costume.neckwear === "gentleman_coat") {
      push("neck_gentleman_coat", table.neckGentleman);
    } else if (costume.neckwear === "lady_capelet") {
      push("neck_lady_capelet", table.neckLady);
    }
  }

  // 4. Vintage gold monocle (suppressed when wearing dual reading glasses in Focus Study mode)
  if (costume.eyewear === "monocle" && !context?.isStudying) {
    push("eye_monocle", table.eyeMonocle);
  }

  // 5. Headwear (top hat / rose feather fascinator)
  if (costume.hat === "gentleman_red") {
    push("hat_gentleman_red", table.hatGentleman);
  } else if (costume.hat === "lady_rose") {
    push("hat_lady_rose", table.hatLady);
  }

  return placements;
}

const accessoryImageCache = new Map<AccessoryAssetId, HTMLImageElement>();

function getOrLoadAccessoryImg(assetId: AccessoryAssetId): HTMLImageElement | null {
  if (typeof Image === "undefined") {
    return null;
  }
  const cached = accessoryImageCache.get(assetId);
  if (cached) {
    return cached;
  }
  const img = new Image();
  img.decoding = "async";
  img.src = PAPER_DOLL_ASSET_URLS[assetId];
  accessoryImageCache.set(assetId, img);
  return img;
}

/**
 * Releases decoded `HTMLImageElement` references for unequipped accessories so
 * switching outfits keeps memory footprint flat.
 */
export function syncPaperDollAccessoryCache(
  rawCostume: PetCostumeSettings | undefined,
): void {
  const c = normalizeCostumeSettings(rawCostume);
  const needed = new Set<AccessoryAssetId>();
  if (c.hat === "gentleman_red") needed.add("hat_gentleman_red");
  if (c.hat === "lady_rose") needed.add("hat_lady_rose");
  if (c.eyewear === "monocle") needed.add("eye_monocle");
  if (c.neckwear === "gentleman_coat") needed.add("neck_gentleman_coat");
  if (c.neckwear === "lady_capelet") needed.add("neck_lady_capelet");
  if (c.pawwear === "lady_cuffs") needed.add("paws_lady_cuffs");
  if (c.tailwear === "lady_star_lace") needed.add("tail_lady_star_lace");

  for (const key of accessoryImageCache.keys()) {
    if (!needed.has(key)) {
      accessoryImageCache.delete(key);
    }
  }
  for (const key of needed) {
    getOrLoadAccessoryImg(key);
  }
}

export interface HeadSocketTransform {
  pivotX: number;
  pivotY: number;
  offsetY: number;
  rotateRad: number;
}

export interface PerchTailSocketTransform {
  pivotX: number;
  pivotY: number;
  rotateRad: number;
}

export interface DrawPaperDollParams {
  costume: PetCostumeSettings | undefined;
  poseMode: PaperDollPoseMode;
  drawX: number;
  drawY: number;
  spriteSize: number;
  breathWave: number;
  pawTuckEnv: number;
  headSocket?: HeadSocketTransform | null;
  perchTailSocket?: PerchTailSocketTransform | null;
  isStudying?: boolean;
  isDrinking?: boolean;
  isPawTucked?: boolean;
}

/**
 * Composites all equipped Paper-doll Rig accessory layers onto the active base sprite,
 * following anatomical bone sockets (head tilt/nod, chest breathing, paw tuck, tail wag).
 */
export function drawPaperDollCostume(
  ctx: CanvasRenderingContext2D,
  params: DrawPaperDollParams,
): void {
  const placements = resolvePaperDollPlacements(params.costume, params.poseMode, {
    isStudying: params.isStudying,
    isDrinking: params.isDrinking,
    isPawTucked: params.isPawTucked,
  });
  if (placements.length === 0) {
    return;
  }

  ctx.save();
  ctx.shadowColor = "rgba(15, 23, 42, 0.16)";
  ctx.shadowBlur = 3;
  ctx.shadowOffsetY = 1.2;

  for (const item of placements) {
    const img = getOrLoadAccessoryImg(item.assetId);
    if (!img || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      continue;
    }

    const { anchor } = item;
    const w = params.spriteSize * anchor.w;
    const h = (w * img.naturalHeight) / img.naturalWidth;
    const cx = params.drawX + params.spriteSize * anchor.cx;
    let cy = params.drawY + params.spriteSize * anchor.cy;

    if (anchor.socket === "neck") {
      cy -= params.breathWave * 0.42;
    } else if (anchor.socket === "paws") {
      cy -= params.pawTuckEnv * 2.6;
    }

    ctx.save();
    if (anchor.socket === "head" && params.headSocket) {
      ctx.translate(
        params.headSocket.pivotX,
        params.headSocket.pivotY + params.headSocket.offsetY,
      );
      ctx.rotate(params.headSocket.rotateRad);
      ctx.translate(-params.headSocket.pivotX, -params.headSocket.pivotY);
    } else if (anchor.socket === "tail" && params.perchTailSocket) {
      ctx.translate(params.perchTailSocket.pivotX, params.perchTailSocket.pivotY);
      ctx.rotate(params.perchTailSocket.rotateRad);
      ctx.translate(-params.perchTailSocket.pivotX, -params.perchTailSocket.pivotY);
    }

    ctx.translate(cx, cy);
    if (anchor.angleDeg !== 0) {
      ctx.rotate((anchor.angleDeg * Math.PI) / 180);
    }
    ctx.drawImage(img, -w * 0.5, -h * 0.5, w, h);
    ctx.restore();
  }

  ctx.restore();
}
