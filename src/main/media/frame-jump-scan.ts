import type { ExportQcIssue, ExportQcReport } from "../../shared/types/media-export";
import { runMediaBinary } from "./ffmpeg-locator";

/** Local luminance-change candidates, never a determination of visual quality or continuity. */
export async function scanFrameJumps(input: {
  ffmpegPath: string;
  mediaPath: string;
  startSec: number;
  endSec: number;
  declaredCutsSec: number[];
  cutToleranceSec: number;
  signal?: AbortSignal;
}): Promise<Array<{ timeSec: number; meanDifference: number }>> {
  const duration = input.endSec - input.startSec;
  if (!Number.isFinite(duration) || duration <= 0 || duration > 60) {
    throw new Error("每次只能检查 0–60 秒的明确范围。");
  }
  const { stdout } = await runMediaBinary(
    input.ffmpegPath,
    [
      "-hide_banner",
      "-v",
      "error",
      "-ss",
      String(input.startSec),
      "-t",
      String(duration),
      "-i",
      input.mediaPath,
      "-an",
      "-vf",
      "scale=180:320,format=gray,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-",
      "-f",
      "null",
      "-",
    ],
    { signal: input.signal },
  );
  const matches = [
    ...stdout.matchAll(
      /frame:\s*\d+\s+pts:\s*-?\d+\s+pts_time:([\d.+-]+)\s+lavfi\.signalstats\.YAVG=([\d.]+)/g,
    ),
  ];
  if (!matches.length) {
    throw new Error("未获得可用帧差，不能判定已检查。");
  }
  return matches.flatMap((match) => {
    const timeSec = input.startSec + Number(match[1]);
    const meanDifference = Number(match[2]);
    if (!Number.isFinite(timeSec) || !Number.isFinite(meanDifference) || meanDifference < 30) {
      return [];
    }
    if (
      input.declaredCutsSec.some(
        (cut) => Math.abs(cut - timeSec) <= input.cutToleranceSec + 0.0001,
      )
    ) {
      return [];
    }
    return [{ timeSec, meanDifference }];
  });
}

export async function addFrameJumpCandidates(input: {
  report: ExportQcReport;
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
}): Promise<ExportQcReport> {
  const issues: ExportQcIssue[] = [];
  try {
    const jumps: Array<{ timeSec: number; meanDifference: number }> = [];
    // One-second overlap preserves frame comparisons at chunk boundaries.
    for (let start = 0; start < input.durationSec; start += 59) {
      const end = Math.min(input.durationSec, start + 60);
      const batch = await scanFrameJumps({
        ffmpegPath: input.ffmpegPath,
        mediaPath: input.mediaPath,
        startSec: start,
        endSec: end,
        declaredCutsSec: input.windows.slice(1).map((window) => window.startSec),
        cutToleranceSec: 0.05,
        signal: input.signal,
      });
      for (const jump of batch) {
        if (!jumps.some((prior) => Math.abs(prior.timeSec - jump.timeSec) < 0.02)) {
          jumps.push(jump);
        }
      }
      if (end >= input.durationSec) break;
    }
    for (const jump of jumps) {
      const shot = input.windows.find(
        (window) => jump.timeSec >= window.startSec && jump.timeSec < window.endSec,
      );
      issues.push({
        id: `frame-jump-${jump.timeSec.toFixed(3)}`,
        severity: "warn",
        type: "frame_jump",
        timeSec: jump.timeSec,
        endSec: jump.timeSec,
        timeLabel: `第 ${jump.timeSec.toFixed(3)} 秒`,
        shotId: shot?.shotId ?? null,
        shotIndex: shot?.shotIndex ?? null,
        shotTitle: shot?.shotTitle ?? null,
        message: `画面帧间亮度变化较大（${jump.meanDifference.toFixed(1)}），请检查是否为有意动作或合成跳变。`,
        suggestion: "在成片原速或逐帧复核该位置；正常动作和有意闪光可能触发此提示。",
      });
    }
  } catch (error) {
    if (input.signal?.aborted) throw error;
    issues.push({
      id: "frame-scan-incomplete",
      severity: "warn",
      type: "frame_scan_incomplete",
      timeSec: 0,
      endSec: input.durationSec,
      timeLabel: "整片",
      shotId: null,
      shotIndex: null,
      shotTitle: null,
      message: "帧间变化筛查未完成，不能视为画面连续性已检查。",
      suggestion: "分段检查成片并人工复核关键动作。",
    });
  }
  if (!issues.length) {
    return {
      ...input.report,
      summary: `${input.report.summary}；帧差筛查未见高变化，关键动作仍需人工复核`,
    };
  }
  return {
    ...input.report,
    ok: false,
    status: input.report.status === "passed" ? "issues" : input.report.status,
    issues: [...input.report.issues, ...issues],
    summary: `${input.report.summary}；帧差筛查有 ${issues.length} 项待核或未检查`,
  };
}
