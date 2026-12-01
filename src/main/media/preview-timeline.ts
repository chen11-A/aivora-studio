import { isVideoMediaPath } from "../../shared/media-selection";
import type { EpisodePreviewTimeline, PreviewTimelineResult } from "../../shared/preview-timeline";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { buildFinalizedEpisodeTimelinePlan, type FinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { probeFfmpegStatus } from "./ffmpeg-locator";
import { resolveConfinedMediaPath } from "./media-protocol";
import { probeLastIncludedVideoTimeSec } from "./video-selection-frame";

export function serializePreviewTimeline(workspace: ProjectWorkspace, plan: FinalizedEpisodeTimelinePlan): EpisodePreviewTimeline {
  return {
    projectId: workspace.project.id, episodeId: plan.episodeId,
    snapshotKey: previewTimelineSnapshotKey(workspace, plan.episodeId),
    totalDurationSec: plan.totalDurationSec,
    windows: plan.shots.map((p, index) => ({
      shotId: p.shot.id, index, startSec: p.recordStartSec, endSec: p.recordEndSec,
      durationSec: p.renderDurationSec, trimInSec: p.win.trimInSec, trimOutSec: p.win.trimOutSec,
      playbackRate: p.win.playbackRate, activePlaybackSec: p.win.activePlaybackSec, lastIncludedVideoTimeSec: null,
      freezeTailSec: Math.max(p.win.freezeTailSec, p.renderDurationSec - p.win.activePlaybackSec),
      visualTakeId: p.previewTake?.id ?? null, speechTakeId: p.speechTake?.id ?? null,
      speechOffsetSec: p.shot.speechOffsetSec ?? 0, spokenDurationSec: p.spokenDurationSec,
      outgoingTransition: p.outgoingTransition,
    })),
    cues: plan.cues.map((c) => ({ startSec: c.start, endSec: c.end, text: c.text })),
  };
}

/** The IPC handler and regression tests use this exact read-only production path. */
export async function getEpisodePreviewTimeline(input: {
  workspace: ProjectWorkspace; episodeId: string; ffprobePath?: string;
}): Promise<PreviewTimelineResult> {
  if (!input.workspace.episodes.some((e) => e.id === input.episodeId)) return { ok: false, message: "找不到指定分集" };
  const ffprobePath = input.ffprobePath ?? (await probeFfmpegStatus()).ffprobePath;
  if (!ffprobePath) return { ok: false, message: "未检测到 FFprobe，无法读取成片最终预览时间轴" };
  const plan = await buildFinalizedEpisodeTimelinePlan({
    workspace: input.workspace, projectDir: input.workspace.dirPath, episodeId: input.episodeId, ffprobePath,
  });
  const timeline = serializePreviewTimeline(input.workspace, plan);
  for (const [index, shot] of plan.shots.entries()) {
    if (!isVideoMediaPath(shot.previewTake?.mediaPath)) continue;
    const filePath = resolveConfinedMediaPath(input.workspace.dirPath, shot.previewTake!.mediaPath);
    if (!filePath) throw new Error("预览素材路径不可用");
    timeline.windows[index]!.lastIncludedVideoTimeSec = await probeLastIncludedVideoTimeSec({
      filePath, ffprobePath, trimInSec: shot.win.trimInSec, trimOutSec: shot.win.trimOutSec,
    });
  }
  return { ok: true, timeline };
}
