import type { AccessoryAssetId } from "./paperDollRig";

/**
 * Lightweight zero-asset stub used when `VITE_ENABLE_OUTFITS !== "true"`,
 * keeping unreleased accessory textures out of the pure cow-cat release bundle
 * while retaining the full Paper-doll Rig engine & anchor logic.
 */
export const COW_CAT_TAIL_LADY_URL: string | null = null;

export const PAPER_DOLL_ASSET_URLS: Record<AccessoryAssetId, string> = {
  hat_gentleman_red: "",
  hat_lady_rose: "",
  eye_monocle: "",
  neck_gentleman_coat: "",
  neck_lady_capelet: "",
  paws_lady_cuffs: "",
  tail_lady_star_lace: "",
};
