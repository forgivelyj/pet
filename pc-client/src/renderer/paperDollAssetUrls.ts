import hatGentlemanRedUrl from "../assets/pet/hat_gentleman_red.webp";
import hatLadyRoseUrl from "../assets/pet/hat_lady_rose.webp";
import eyeMonocleUrl from "../assets/pet/eye_monocle.webp";
import neckGentlemanCoatUrl from "../assets/pet/neck_gentleman_coat.webp";
import neckLadyCapeletUrl from "../assets/pet/neck_lady_capelet.webp";
import pawsLadyCuffsUrl from "../assets/pet/paws_lady_cuffs.webp";
import tailLadyStarLaceUrl from "../assets/pet/tail_lady_star_lace.webp";
import tailLadyUrl from "../assets/pet/tail_lady.webp";
import type { AccessoryAssetId } from "./paperDollRig";

export const COW_CAT_TAIL_LADY_URL: string | null = tailLadyUrl;

export const PAPER_DOLL_ASSET_URLS: Record<AccessoryAssetId, string> = {
  hat_gentleman_red: hatGentlemanRedUrl,
  hat_lady_rose: hatLadyRoseUrl,
  eye_monocle: eyeMonocleUrl,
  neck_gentleman_coat: neckGentlemanCoatUrl,
  neck_lady_capelet: neckLadyCapeletUrl,
  paws_lady_cuffs: pawsLadyCuffsUrl,
  tail_lady_star_lace: tailLadyStarLaceUrl,
};
