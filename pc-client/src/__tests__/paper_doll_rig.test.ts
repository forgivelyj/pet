import { describe, expect, it } from "vitest";
import {
  PAPER_DOLL_ASSET_URLS,
  PAPER_DOLL_POSE_ANCHORS,
  resolvePaperDollPlacements,
  type PaperDollPoseMode,
} from "../renderer/paperDollRig";
import {
  COSTUME_PRESETS,
  ENABLE_WARDROBE_OUTFITS,
  resolveCostumePreset,
} from "../ws/localBrain";

describe("Paper-doll Rig (底图 + 锚点挂件叠加)", () => {
  it("keeps wardrobe hidden by default in pure base builds until VITE_ENABLE_OUTFITS=true", () => {
    expect(ENABLE_WARDROBE_OUTFITS).toBe(false);
  });

  it("resolves all built-in presets including Christmas Gala and custom mix-and-match", () => {
    expect(resolveCostumePreset(COSTUME_PRESETS.classic)).toBe("classic");
    expect(resolveCostumePreset(COSTUME_PRESETS.nova_gentleman)).toBe("nova_gentleman");
    expect(resolveCostumePreset(COSTUME_PRESETS.nova_lady)).toBe("nova_lady");
    expect(resolveCostumePreset(COSTUME_PRESETS.christmas_gala)).toBe("christmas_gala");
    expect(
      resolveCostumePreset({
        hat: "lady_rose",
        eyewear: "monocle",
        neckwear: "gentleman_coat",
      }),
    ).toBe("custom");
  });

  it("produces ordered back-to-front socket placements across active poses and clears on deep_sleep", () => {
    const sittingLady = resolvePaperDollPlacements(COSTUME_PRESETS.nova_lady, "sitting");
    // Sitting Lady has left cuff, right cuff, capelet, rose hat (sitting tail uses animated tail_lady.webp)
    expect(sittingLady.map((p) => p.assetId)).toEqual([
      "paws_lady_cuffs",
      "paws_lady_cuffs",
      "neck_lady_capelet",
      "hat_lady_rose",
    ]);

    const perchedChristmas = resolvePaperDollPlacements(
      COSTUME_PRESETS.christmas_gala,
      "perch",
    );
    // Perched Christmas Gala includes baked-tail star-lace ring, paw cuffs, emerald capelet, and red star hat
    expect(perchedChristmas.map((p) => p.assetId)).toEqual([
      "paws_lady_cuffs",
      "paws_lady_cuffs",
      "tail_lady_star_lace",
      "neck_lady_capelet",
      "hat_gentleman_red",
    ]);

    const activePoses: Exclude<PaperDollPoseMode, "deep_sleep">[] = [
      "sitting",
      "crouch",
      "perch",
      "walking",
      "drag_pout",
      "drag_scruff",
      "drag_flail",
      "edge_peek",
      "vertical_peek",
    ];
    for (const pose of activePoses) {
      expect(PAPER_DOLL_POSE_ANCHORS[pose]).toBeDefined();
      const gent = resolvePaperDollPlacements(COSTUME_PRESETS.nova_gentleman, pose);
      expect(gent.length).toBeGreaterThanOrEqual(2);
      expect(gent[gent.length - 1]?.assetId).toBe("hat_gentleman_red");
    }

    expect(
      resolvePaperDollPlacements(COSTUME_PRESETS.nova_gentleman, "deep_sleep"),
    ).toEqual([]);
    expect(resolvePaperDollPlacements(COSTUME_PRESETS.classic, "sitting")).toEqual([]);
  });

  it("suppresses clashing slots during Focus Study, goblet drinking, and paw tuck", () => {
    const fullMix = {
      hat: "gentleman_red" as const,
      eyewear: "monocle" as const,
      neckwear: "lady_capelet" as const,
      pawwear: "lady_cuffs" as const,
      tailwear: "lady_star_lace" as const,
    };

    const studying = resolvePaperDollPlacements(fullMix, "sitting", {
      isStudying: true,
    });
    expect(studying.map((p) => p.assetId)).toEqual([
      "neck_lady_capelet",
      "hat_gentleman_red",
    ]);

    const drinking = resolvePaperDollPlacements(fullMix, "sitting", {
      isDrinking: true,
    });
    expect(drinking.map((p) => p.assetId)).toEqual([
      "eye_monocle",
      "hat_gentleman_red",
    ]);

    const normalCuffs = resolvePaperDollPlacements(fullMix, "sitting");
    const tuckedCuffs = resolvePaperDollPlacements(fullMix, "sitting", {
      isPawTucked: true,
    });
    expect(tuckedCuffs[0]!.anchor.cy).toBeLessThan(normalCuffs[0]!.anchor.cy);
  });

  it("enforces AGENTS.md architecture rule: zero full-body outfit_* sprites in assets/pet", () => {
    const assetModules = import.meta.glob("../assets/pet/*.webp");
    const files = Object.keys(assetModules).map(
      (relPath) => relPath.split("/").pop() ?? "",
    );
    const forbiddenFullBodyOutfits = files.filter((f) => f.startsWith("outfit_"));
    expect(forbiddenFullBodyOutfits).toEqual([]);

    for (const key of Object.keys(PAPER_DOLL_ASSET_URLS)) {
      expect(files).toContain(`${key}.webp`);
    }
  });
});
