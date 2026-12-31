import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkAbort, fingerprint, publishNew, runMedia } from "./process";
import type { MediaTools } from "./types";

export interface TitleCardInput {
  readonly title: string;
  readonly subtitle?: string;
  readonly style?: "lower-third" | "center-title";
  readonly width?: number;
  readonly height?: number;
  readonly accentHex?: string;
  readonly fontPath?: string;
}

export interface RenderedTitleCard {
  readonly path: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
}

function defaultFontPath(): string | undefined {
  const candidates = [
    process.env.AIVORA_V4_SUBTITLE_FONT,
    resolve("resources/fonts/NotoSansCJK-Regular.ttc"),
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  ].filter((p): p is string => Boolean(p));
  return candidates.find((p) => existsSync(p));
}

function escapeFfFilterPath(value: string): string {
  return value.replaceAll("\\", "/").replaceAll(":", "\\:").replaceAll("'", "\\'");
}

/**
 * Generates a deterministic transparent RGBA PNG title card or lower-third character nameplate
 * ready to import and bind onto the V2 `OverlayDocument` track (R3 F09).
 */
export async function renderTitleCardPng(
  input: TitleCardInput,
  outputPath: string,
  tools: MediaTools,
  signal?: AbortSignal,
): Promise<RenderedTitleCard> {
  checkAbort(signal);
  const title = input.title.trim();
  if (!title) throw new Error("片头或角色名条主标题不能为空。");
  const width = input.width ?? 880;
  const height = input.height ?? 200;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 64 || height < 48 || width > 3840 || height > 2160) {
    throw new Error("名条画布尺寸超出有效范围。");
  }
  const accent = /^#[0-9a-fA-F]{6}$/.test(input.accentHex ?? "") ? input.accentHex!.slice(1) : "d97706";
  const font = input.fontPath ?? defaultFontPath();
  const isCenter = input.style === "center-title";

  const tempDir = await mkdtemp(join(tmpdir(), "aivora-titlecard-"));
  try {
    const titleFile = join(tempDir, "title.txt");
    await writeFile(titleFile, title, "utf8");
    const subText = input.subtitle?.trim();
    const subFile = subText ? join(tempDir, "sub.txt") : undefined;
    if (subFile && subText) await writeFile(subFile, subText, "utf8");

    const fontClause = font ? `:fontfile='${escapeFfFilterPath(font)}'` : "";
    const filters: string[] = [
      // Dark translucent slate backing + crisp left accent bar (no purple glow!)
      isCenter
        ? `drawbox=x=24:y=20:w=${width - 48}:h=${height - 40}:color=0x14171f@0.86:t=fill`
        : `drawbox=x=16:y=24:w=${width - 32}:h=${height - 48}:color=0x14171f@0.88:t=fill`,
      isCenter
        ? `drawbox=x=${Math.floor(width / 2 - 48)}:y=${height - 36}:w=96:h=4:color=0x${accent}@0.95:t=fill`
        : `drawbox=x=16:y=24:w=6:h=${height - 48}:color=0x${accent}@0.98:t=fill`,
    ];

    // If FFmpeg build supports drawtext, render crisp typography; double-check fallback gracefully if drawtext is absent.
    const titleSize = isCenter ? Math.round(height * 0.26) : Math.round(height * 0.25);
    const titleX = isCenter ? "(w-text_w)/2" : "44";
    const titleY = subFile ? (isCenter ? "h*0.28" : "h*0.26") : "(h-text_h)/2";
    filters.push(
      `drawtext=textfile='${escapeFfFilterPath(titleFile)}'${fontClause}:fontcolor=0xf5f5f4:fontsize=${titleSize}:x=${titleX}:y=${titleY}`,
    );
    if (subFile) {
      const subSize = Math.max(14, Math.round(titleSize * 0.58));
      const subX = isCenter ? "(w-text_w)/2" : "44";
      const subY = isCenter ? "h*0.60" : "h*0.60";
      filters.push(
        `drawtext=textfile='${escapeFfFilterPath(subFile)}'${fontClause}:fontcolor=0xa8a29e:fontsize=${subSize}:x=${subX}:y=${subY}`,
      );
    }

    await publishNew(outputPath, ".png", signal, async (tempOut) => {
      await runMedia(tools.ffmpegPath, [
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        `color=c=black@0.0:s=${width}x${height}:r=1,format=rgba`,
        "-vf",
        filters.join(","),
        "-frames:v",
        "1",
        "-f",
        "image2",
        tempOut,
      ], signal);
    });

    const fp = await fingerprint(outputPath, signal);
    return { path: outputPath, sha256: fp.sha256, byteLength: fp.byteLength, width, height };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
