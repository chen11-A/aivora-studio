import { writeFile } from "node:fs/promises";

// Tiny fixed, application-authored bitmap labels, not subtitles or generated artwork.
// Avoid a font installation dependency and never put user dialogue into a filter string.
const glyphs: Record<string, string[]> = {
  A: ["01110","10001","10001","11111","10001","10001","10001"],
  C: ["01111","10000","10000","10000","10000","10000","01111"],
  D: ["11110","10001","10001","10001","10001","10001","11110"],
  E: ["11111","10000","10000","11110","10000","10000","11111"],
  F: ["11111","10000","10000","11110","10000","10000","10000"],
  H: ["10001","10001","10001","11111","10001","10001","10001"],
  I: ["11111","00100","00100","00100","00100","00100","11111"],
  L: ["10000","10000","10000","10000","10000","10000","11111"],
  M: ["10001","11011","10101","10101","10001","10001","10001"],
  N: ["10001","11001","10101","10011","10001","10001","10001"],
  O: ["01110","10001","10001","10001","10001","10001","01110"],
  P: ["11110","10001","10001","11110","10000","10000","10000"],
  R: ["11110","10001","10001","11110","10100","10010","10001"],
  S: ["01111","10000","10000","01110","00001","00001","11110"],
  T: ["11111","00100","00100","00100","00100","00100","00100"],
  V: ["10001","10001","10001","10001","10001","01010","00100"],
  "0": ["01110","10001","10011","10101","11001","10001","01110"],
  "1": ["00100","01100","00100","00100","00100","00100","01110"],
  "2": ["01110","10001","00001","00010","00100","01000","11111"],
  "3": ["11110","00001","00001","01110","00001","00001","11110"],
  "4": ["00010","00110","01010","10010","11111","00010","00010"],
  "5": ["11111","10000","10000","11110","00001","00001","11110"],
  "6": ["01110","10000","10000","11110","10001","10001","01110"],
  "7": ["11111","00001","00010","00100","01000","01000","01000"],
  "8": ["01110","10001","10001","01110","10001","10001","01110"],
  "9": ["01110","10001","10001","01111","00001","00001","01110"],
};

/** PPM is an internal file only, never a new untrusted import format. */
export async function writeCard(
  path: string, width: number, height: number, shotNumber: number, reference: boolean, temporaryVoice = false,
): Promise<number> {
  const labels = [reference ? "ANIMATIC REFERENCE" : "ANIMATIC PLACEHOLDER",
    `SHOT ${shotNumber} ${temporaryVoice?"TEMP VOICE":"NO VOICE"}`];
  const charCount = Math.max(...labels.map((line) => line.length));
  const scale = Math.max(1, Math.min(Math.floor((width - 8) / (charCount * 6)), Math.floor(height / 52)));
  const bandHeight = 20 * scale + 4;
  const h = reference ? bandHeight : height;
  const pixels = Buffer.alloc(width * h * 3);
  const banner = reference ? [22, 61, 80] : [104, 60, 20];
  const bg = [45, 49, 56];
  function pixel(x: number, y: number, rgb: number[]) {
    if (x < 0 || x >= width || y < 0 || y >= h) return;
    const off = (y * width + x) * 3;
    pixels[off] = rgb[0]!;
    pixels[off + 1] = rgb[1]!;
    pixels[off + 2] = rgb[2]!;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < width; x++) pixel(x, y, y < bandHeight ? banner : bg);
  for (const [row, label] of labels.entries()) {
    for (const [i, char] of [...label].entries()) {
      const glyph = glyphs[char];
      if (!glyph) continue;
      for (const [gy, line] of glyph.entries()) for (const [gx, bit] of [...line].entries()) {
        if (bit !== "1") continue;
        for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
          pixel(4 + (6 * i + gx) * scale + dx, 2 + (10 * row + gy) * scale + dy, [248, 248, 248]);
        }
      }
    }
  }
  await writeFile(path, Buffer.concat([Buffer.from(`P6\n${width} ${h}\n255\n`), pixels]), { flag: "wx" });
  return bandHeight;
}
