import { resolveBundledFontInfo } from "./font-locator";

function escapeDrawtextPath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replaceAll(":", "\\:").replaceAll("'", "\\'");
}

/**
 * 2026 AIGC compliance dual-labeling helper:
 * 1. Visible subtle corner badge (`AI生成`) burned via bundled SIL OFL CJK font.
 * 2. Implicit MP4 container metadata (`comment`, `encoder`, `aigc_generated`).
 */
export function buildAigcWatermarkDrawtextFilter(label = "AI生成"): string {
  const font = resolveBundledFontInfo();
  const fontArg = font.fontFilePath ? `fontfile='${escapeDrawtextPath(font.fontFilePath)}':` : "";
  const safeText = label.replace(/[':]/g, "");
  return `drawtext=${fontArg}text='${safeText}':x=w-tw-20:y=18:fontsize=20:fontcolor=white@0.78:box=1:boxcolor=black@0.42:boxborderw=6`;
}

export function buildAigcMetadataFfmpegArgs(options?: {
  author?: string;
  modelSummary?: string;
}): string[] {
  const payload = JSON.stringify({
    aigc: true,
    producer: "AIVORA Studio",
    author: options?.author ?? "",
    models: options?.modelSummary ?? "",
    labeledAt: new Date().toISOString(),
  });
  return [
    "-metadata",
    `comment=AIGC-Generated ${payload}`,
    "-metadata",
    "description=Content generated/assisted by AI (AIVORA Studio)",
  ];
}
