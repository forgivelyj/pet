#!/usr/bin/env python3
"""Deterministic offline sprite normalizer for AI Desktop Pet (Paper-doll Rig).

Usage examples:
  # Trim transparent margins and export an isolated accessory layer (max side 224px WebP):
  python3 pc-client/scripts/normalize_sprite.py raw_hat.png pc-client/src/assets/pet/hat_custom.webp --mode accessory

  # Normalize a full-canvas base pose sprite onto a 288x288 bottom-aligned canvas:
  python3 pc-client/scripts/normalize_sprite.py raw_pose.png pc-client/src/assets/pet/new_pose.webp --mode base
"""

from __future__ import annotations

import argparse
from pathlib import Path
from PIL import Image


def remove_solid_white_bg(img: Image.Image, threshold: int = 246) -> Image.Image:
    """Flood-free edge-safe removal for near-white opaque backgrounds when alpha is missing."""
    rgba = img.convert("RGBA")
    w, h = rgba.size
    px = rgba.load()
    # Only strip white background if all 4 corners are opaque near-white
    corners = [px[0, 0], px[w - 1, 0], px[0, h - 1], px[w - 1, h - 1]]
    if not all(c[3] > 240 and c[0] >= threshold and c[1] >= threshold and c[2] >= threshold for c in corners):
        return rgba

    visited = bytearray(w * h)
    stack = [(0, 0), (w - 1, 0), (0, h - 1), (w - 1, h - 1)]
    while stack:
        x, y = stack.pop()
        idx = y * w + x
        if visited[idx]:
            continue
        r, g, b, a = px[x, y]
        if a > 0 and r >= threshold and g >= threshold and b >= threshold:
            visited[idx] = 1
            px[x, y] = (r, g, b, 0)
            if x > 0:
                stack.append((x - 1, y))
            if x + 1 < w:
                stack.append((x + 1, y))
            if y > 0:
                stack.append((x, y - 1))
            if y + 1 < h:
                stack.append((x, y + 1))
    return rgba


def normalize_accessory(img: Image.Image, max_side: int = 224, pad: int = 2) -> Image.Image:
    rgba = remove_solid_white_bg(img)
    bbox = rgba.getbbox()
    if bbox:
        rgba = rgba.crop(bbox)
    w, h = rgba.size
    limit = max_side - pad * 2
    scale = min(1.0, limit / max(w, h))
    nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
    if (nw, nh) != (w, h):
        rgba = rgba.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (nw + pad * 2, nh + pad * 2), (0, 0, 0, 0))
    canvas.paste(rgba, (pad, pad), rgba)
    return canvas


def normalize_base_pose(img: Image.Image, canvas_size: int = 288, bottom_baseline: int = 278) -> Image.Image:
    rgba = remove_solid_white_bg(img)
    bbox = rgba.getbbox()
    if not bbox:
        return rgba.resize((canvas_size, canvas_size), Image.Resampling.LANCZOS)
    cropped = rgba.crop(bbox)
    w, h = cropped.size
    max_h = bottom_baseline - 12
    max_w = canvas_size - 24
    scale = min(max_w / w, max_h / h)
    nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
    resized = cropped.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (canvas_size, canvas_size), (0, 0, 0, 0))
    ox = (canvas_size - nw) // 2
    oy = bottom_baseline - nh
    canvas.paste(resized, (ox, oy), resized)
    return canvas


def main() -> None:
    parser = argparse.ArgumentParser(description="Normalize pet base or accessory sprites into RGBA WebP.")
    parser.add_argument("input", type=Path, help="Source PNG/WebP file path")
    parser.add_argument("output", type=Path, help="Output .webp file path")
    parser.add_argument("--mode", choices=["accessory", "base"], default="accessory")
    parser.add_argument("--max-side", type=int, default=224)
    parser.add_argument("--quality", type=int, default=90)
    args = parser.parse_args()

    with Image.open(args.input) as src:
        out = (
            normalize_accessory(src, max_side=args.max_side)
            if args.mode == "accessory"
            else normalize_base_pose(src)
        )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    out.save(args.output, format="WEBP", quality=args.quality, method=6)
    print(f"Saved {args.output} ({out.width}x{out.height} RGBA WebP, {args.output.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
