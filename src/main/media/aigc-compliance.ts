import { randomUUID } from "node:crypto";
import { resolveBundledFontInfo } from "./font-locator";

function escapeDrawtextPath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replaceAll(":", "\\:").replaceAll("'", "\\'");
}

/**
 * 2026 / GB 45438-2025 AIGC compliance dual-labeling helper:
 * 1. Visible subtle corner badge (`AI生成`) burned via bundled SIL OFL CJK font.
 * 2. Implicit MP4 container metadata (`AIGC` JSON per GB 45438-2025 + `comment` + `description`).
 */
export function buildAigcWatermarkDrawtextFilter(label = "AI生成"): string {
  const font = resolveBundledFontInfo();
  const fontArg = font.fontFilePath ? `fontfile='${escapeDrawtextPath(font.fontFilePath)}':` : "";
  const safeText = label.replace(/[':]/g, "");
  return `drawtext=${fontArg}text='${safeText}':x=w-tw-20:y=18:fontsize=20:fontcolor=white@0.78:box=1:boxcolor=black@0.42:boxborderw=6`;
}

export function buildGb45438AigcMetadataJson(options?: {
  author?: string;
  modelSummary?: string;
  produceId?: string;
}): string {
  const produceId = options?.produceId || `aivora-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  return JSON.stringify({
    Label: "1",
    ContentProducer: options?.author?.trim() || "AIVORA Studio",
    ProduceID: produceId,
    ReservedCode1: options?.modelSummary?.trim() || "AIVORA v3 Pipeline",
    ContentPropagator: "AIVORA Studio",
    PropagateID: produceId,
    ReservedCode2: "",
  });
}

export function buildAigcMetadataFfmpegArgs(options?: {
  author?: string;
  modelSummary?: string;
  produceId?: string;
}): string[] {
  const aigcJson = buildGb45438AigcMetadataJson(options);
  const payload = JSON.stringify({
    aigc: true,
    producer: "AIVORA Studio",
    author: options?.author ?? "",
    models: options?.modelSummary ?? "",
    labeledAt: new Date().toISOString(),
  });
  return [
    "-metadata",
    `AIGC=${aigcJson}`,
    "-metadata",
    `comment=AIGC-Generated ${payload}`,
    "-metadata",
    "description=Content generated/assisted by AI (AIVORA Studio)",
  ];
}
