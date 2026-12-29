import { z } from "zod";

export const GlassSignSchema = z.object({
  tone: z.enum(["frost", "charcoal"]),
  strength: z.number().int().min(20).max(75),
  originalMark: z.literal(true),
  shotRevision: z.string().min(1),
}).strict();
export type GlassSign = z.infer<typeof GlassSignSchema>;

// Adjust only the Y plane inside the projected and occlusion-clipped glyphs.
// Fade the effect towards black and specular white. Preserve chroma and the order
// of brightness values for a fixed coverage, including the underlying reflection.
export function printGlassLuma(y: Uint8Array, coverage: Uint8Array, glass: GlassSign, fullRange: boolean) {
  if (y.length !== coverage.length) throw Error("玻璃店标与画面尺寸不符。");
  const low = fullRange ? 0 : 16;
  const high = fullRange ? 255 : 235;
  const direction = glass.tone === "frost" ? 1 : -1;
  let changed = 0;
  for (let i = 0; i < y.length; i++) {
    const mask = coverage[i]!;
    if (!mask) continue;
    const source = y[i]!;
    const span = Math.min(source - low, high - source);
    if (span <= 0) continue;
    const difference = Math.round(span * mask * glass.strength / 25500);
    if (!difference) continue;
    y[i] = source + direction * difference;
    changed++;
  }
  return changed;
}
