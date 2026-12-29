import { randomUUID } from "node:crypto";
import { resolveBundledFontInfo } from "./font-locator";

function escapeDrawtextPath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replaceAll(":", "\\:").replaceAll("'", "\\'");
}

/**
 * Optional AIGC export labels. These fields do not certify compliance.
 * 1. Visible subtle corner badge (`AI生成`) burned via bundled SIL OFL CJK font.
 * 2. MP4 container metadata (`AIGC`, `comment`, `description`).
 */
export function buildAigcWatermarkDrawtextFilter(label = "AI生成"): string {
  const font = resolveBundledFontInfo();
  const fontArg = font.fontFilePath ? `fontfile='${escapeDrawtextPath(font.fontFilePath)}':` : "";
  const safeText = label.replace(/[':]/g, "");
  return `drawtext=${fontArg}text='${safeText}':x=w-tw-20:y=18:fontsize=20:fontcolor=white@0.78:box=1:boxcolor=black@0.42:boxborderw=6`;
}

type AigcMetadataOptions = {
  author?: string;
  modelSummary?: string;
  produceId?: string;
};

export function buildGb45438AigcMetadataJson(options?: AigcMetadataOptions): string {
  return JSON.stringify({
    Label: "1",
    ContentProducer: options?.author?.trim() || "AIVORA Studio",
    ProduceID: options?.produceId?.trim() || `aivora-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    ReservedCode1: options?.modelSummary?.trim() || "AIVORA v3 Pipeline",
    // Local export has no publishing platform or distribution record.
    ContentPropagator: "",
    PropagateID: "",
    ReservedCode2: "",
  });
}

export function buildAigcMetadataFfmpegArgs(options?: AigcMetadataOptions): string[] {
  const payload = JSON.stringify({
    aigc: true,
    producer: "AIVORA Studio",
    author: options?.author ?? "",
    models: options?.modelSummary ?? "",
    labeledAt: new Date().toISOString(),
  });
  return [
    "-metadata",
    `AIGC=${buildGb45438AigcMetadataJson(options)}`,
    "-metadata",
    `comment=AIGC-Generated ${payload}`,
    "-metadata",
    "description=Content generated/assisted by AI (AIVORA Studio)",
  ];
}
