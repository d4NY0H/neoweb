/**
 * Scanline overlay geometry — pure layout math for the CRT overlay.
 *
 * The canvas is letterboxed by `object-fit: contain`, so its element box can
 * include black bars. This module reconstructs the contained picture rect and
 * the per-source-row gradient period. It imports nothing so `node --test` can
 * load it directly; the caller supplies rects, intrinsic size and DPR.
 */

export interface LayoutPoint {
  left: number;
  top: number;
}

export interface LayoutRect extends LayoutPoint {
  width: number;
  height: number;
}

export interface ScanlineLayoutInput {
  /** Stage position in viewport coordinates. */
  stage: LayoutPoint;
  /** Canvas element rect in viewport coordinates. */
  canvas: LayoutRect;
  /** Intrinsic picture width in source pixels. */
  intrinsicWidth: number;
  /** Intrinsic picture height in source rows. */
  intrinsicHeight: number;
  devicePixelRatio: number;
  enabled: boolean;
}

export interface ScanlineLayout {
  left: number;
  top: number;
  width: number;
  height: number;
  /** Gradient period: one source row in CSS pixels. */
  tile: number;
  hidden: boolean;
}

/**
 * Reconstruct the `object-fit: contain` rect: centered in the canvas box,
 * scaled by the smaller axis, with one gradient period per source row.
 * The overlay is hidden when disabled or below two device pixels per row.
 */
export function scanlineLayout(input: ScanlineLayoutInput): ScanlineLayout {
  const scale = Math.min(
    input.canvas.width / input.intrinsicWidth,
    input.canvas.height / input.intrinsicHeight,
  );
  const width = input.intrinsicWidth * scale;
  const height = input.intrinsicHeight * scale;
  const tile = height / input.intrinsicHeight;
  const tooSmall = tile * input.devicePixelRatio < 2;
  return {
    left: input.canvas.left - input.stage.left + (input.canvas.width - width) / 2,
    top: input.canvas.top - input.stage.top + (input.canvas.height - height) / 2,
    width,
    height,
    tile,
    hidden: !input.enabled || tooSmall,
  };
}
