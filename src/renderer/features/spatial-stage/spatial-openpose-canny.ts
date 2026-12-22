/**
 * Lightweight client-side Sobel edge-pass generator (Canny-style silhouette lineart)
 * plus Tier 1 Multi-Angle Turnaround Billboard 8-sector azimuth quantizer with hysteresis.
 */

export function quantizeTurnaroundSectorWithHysteresis(
  azimuthRad: number,
  sectorCount: 4 | 8,
  prevSector: number,
  hysteresisRad = (3 * Math.PI) / 180,
): number {
  const step = (Math.PI * 2) / sectorCount;
  let norm = azimuthRad % (Math.PI * 2);
  if (norm < 0) norm += Math.PI * 2;

  const rawSector = Math.round(norm / step) % sectorCount;
  if (rawSector === prevSector) return prevSector;

  const prevCenter = prevSector * step;
  let diff = Math.abs(norm - prevCenter);
  if (diff > Math.PI) diff = Math.PI * 2 - diff;
  return diff <= step * 0.5 + hysteresisRad ? prevSector : rawSector;
}

/**
 * Applies a fast grayscale 3×3 Sobel operator on a canvas's ImageData for exporting
 * clean white-on-black structural edge-control frames (`Canny` pass for ComfyUI ControlNet).
 */
export function renderSobelEdgeCanvasInPlace(canvas: HTMLCanvasElement, threshold = 42): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const src = ctx.getImageData(0, 0, w, h);
  const dst = ctx.createImageData(w, h);
  const s = src.data;
  const d = dst.data;

  const lumaAt = (x: number, y: number): number => {
    const i = (y * w + x) * 4;
    return 0.299 * s[i]! + 0.587 * s[i + 1]! + 0.114 * s[i + 2]!;
  };

  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const tl = lumaAt(x - 1, y - 1);
      const tc = lumaAt(x, y - 1);
      const tr = lumaAt(x + 1, y - 1);
      const ml = lumaAt(x - 1, y);
      const mr = lumaAt(x + 1, y);
      const bl = lumaAt(x - 1, y + 1);
      const bc = lumaAt(x, y + 1);
      const br = lumaAt(x + 1, y + 1);

      const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      const mag = Math.hypot(gx, gy);
      const v = mag >= threshold ? Math.min(255, Math.round(mag)) : 0;
      const o = (y * w + x) * 4;
      d[o] = v;
      d[o + 1] = v;
      d[o + 2] = v;
      d[o + 3] = 255;
    }
  }
  ctx.putImageData(dst, 0, 0);
}
