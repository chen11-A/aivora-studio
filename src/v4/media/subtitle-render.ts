import { copyFile, mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { exportAss, subtitleTimelineBasis, type SubtitlePlan } from "../subtitles";
import { ticksPerFrame } from "../timeline";
import type { MediaRenderPlan } from "./types";

export interface SubtitleRenderOptions {
  plan: SubtitlePlan;
  /** Explicit local licensed font file; package resources are resolved by Main. */
  fontPath: string;
  fontName: string;
}
interface PreparedSubtitle {
  filter: string;
  log(line: string): void;
  assertFont(): void;
}
function normalizedName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Never put a user-selected path or text into the FFmpeg filter grammar.
 * The working directory is private, with fixed relative names for ASS/font.
 */
export async function prepareSubtitles(
  options: SubtitleRenderOptions, plan: MediaRenderPlan, staging: string, frame?: number,
): Promise<PreparedSubtitle> {
  const subtitle = options.plan;
  if (subtitle.timelineBasis !== subtitleTimelineBasis(plan) ||
      subtitle.totalTicks !== plan.totalTicks || subtitle.width !== plan.width || subtitle.height !== plan.height ||
      ticksPerFrame(subtitle.frameRate) !== ticksPerFrame(plan.frameRate)) {
    throw new Error("字幕时间线依据已失效，请重新计算");
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/.test(options.fontName)) throw new Error("字幕字体族名称无效");
  const font = await realpath(resolve(options.fontPath));
  const extension = extname(font).toLowerCase();
  if (![".ttf", ".otf", ".ttc"].includes(extension) || !(await stat(font)).isFile()) throw new Error("字幕字体文件无效");
  const fonts = join(staging, "fonts");
  await mkdir(fonts);
  await copyFile(font, join(fonts, "subtitle-font" + extension));
  await writeFile(join(staging, "cues.ass"), exportAss(subtitle, {
    width: plan.width, height: plan.height, fontName: options.fontName,
  }), { encoding: "utf8", flag: "wx" });
  const at = frame === undefined ? undefined : frame * ticksPerFrame(plan.frameRate);
  const expected = at === undefined ? subtitle.cues.length > 0 : subtitle.cues.some((cue) => cue.startTick <= at && at < cue.endTick);
  let selected = false;
  let missingGlyph = false;
  let substitutedFont = false;
  const expectedName = normalizedName(options.fontName);
  return {
    filter: "ass=filename=cues.ass:fontsdir=fonts",
    log(line) {
      if (/Glyph 0x[0-9a-f]+ not found|failed to find any fallback|failed to load font/i.test(line)) missingGlyph = true;
      const match = /fontselect:\s*\([^)]*\)\s*->\s*(.+)/i.exec(line);
      if (match) {
        selected = true;
        if (!normalizedName(match[1]!).includes(expectedName)) substitutedFont = true;
      }
    },
    assertFont() {
      if (expected && (!selected || missingGlyph || substitutedFont)) {
        throw new Error("字幕字体未按指定字体族成功渲染或缺字，未发布输出");
      }
    },
  };
}
