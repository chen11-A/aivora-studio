import { probeMedia } from "./export-segment";
import { resolveStreamDurationSec } from "./stream-duration";
import type { ExportEpisodeResult } from "../../shared/ipc-contract";
import type { ExportQcIssue, ExportQcReport } from "../../shared/types/media-export";
import { addFrameJumpCandidates } from "./frame-jump-scan";

export type MergedFrameJumpCheckResult = {
  status: "checked" | "issues" | "unchecked";
  issues: ExportQcIssue[];
  summary: string;
};

/**
 * Technical QC gate for multi-episode delivery:
 * Any error, black frame, failed/skipped scan, or incomplete frame-jump scan ("未检查")
 * MUST NOT count as verified passing.
 */
export function isPassingTechQcReport(qcReport: ExportEpisodeResult["qcReport"]): boolean {
  if (!qcReport || qcReport.status === "failed" || qcReport.status === "skipped") return false;
  return !qcReport.issues.some(
    (issue) =>
      issue.severity === "error" ||
      issue.type === "black" ||
      issue.type === "frame_scan_incomplete",
  );
}

/**
 * Runs v3.2 chunked overlapping frame-jump scanning (`addFrameJumpCandidates`) on a merged
 * multi-episode compilation MP4. If the scan fails or yields incomplete output, marks the check
 * explicitly as `"unchecked"` ("未检查") rather than passing.
 */
export async function scanMultiEpisodeMergedFrameJumps(input: {
  ffmpegPath: string;
  mediaPath: string;
  durationSec: number;
  windows: Array<{
    shotId: string;
    shotIndex: number;
    shotTitle: string;
    startSec: number;
    endSec: number;
  }>;
  signal?: AbortSignal;
}): Promise<MergedFrameJumpCheckResult> {
  const baseReport: ExportQcReport = {
    status: "passed",
    ok: true,
    durationSec: Number(Math.max(0, input.durationSec).toFixed(2)),
    integratedLufs: null,
    truePeakDbtp: null,
    issues: [],
    summary: "合片帧跳扫描",
  };
  const checked = await addFrameJumpCandidates({
    report: baseReport,
    ffmpegPath: input.ffmpegPath,
    mediaPath: input.mediaPath,
    durationSec: input.durationSec,
    windows: input.windows,
    signal: input.signal,
  });
  const incomplete = checked.issues.some((issue) => issue.type === "frame_scan_incomplete");
  if (incomplete) {
    return {
      status: "unchecked",
      issues: checked.issues,
      summary: "合片帧间变化扫描失败，已标记为「未检查」（不视为通过）。",
    };
  }
  if (checked.issues.length > 0) {
    return {
      status: "issues",
      issues: checked.issues,
      summary: `合片帧间变化扫描检出 ${checked.issues.length} 处跳变待复核。`,
    };
  }
  return {
    status: "checked",
    issues: [],
    summary: "合片分段重叠帧差扫描完成，未见高变化跳变（关键动作仍需人工复核）。",
  };
}

export async function verifyMergedTracks(ffprobe: string, file: string, expected: number) {
  const { streams = [] } = await probeMedia(file, ffprobe);
  const video = resolveStreamDurationSec(streams.find(s => s.codec_type === "video"));
  const audio = resolveStreamDurationSec(streams.find(s => s.codec_type === "audio"));
  if (!video || !audio || Math.abs(video - audio) > 0.08 || Math.abs(video - expected) > 0.08) {
    throw new Error("合片音画轨缺失或时长不符，已保留分集文件，请核对接缝后续跑。");
  }
}
