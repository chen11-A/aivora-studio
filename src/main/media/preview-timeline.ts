import { existsSync } from "node:fs";
import { isVideoMediaPath, resolveEffectiveSpeechTake, resolvePreviewVisualTake } from "../../shared/media-selection";
import type { EpisodePreviewTimeline, PreviewTimelineResult } from "../../shared/preview-timeline";
import { previewTimelineSnapshotKey } from "../../shared/preview-timeline";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { buildFinalizedEpisodeTimelinePlan, type FinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { probeFfmpegStatus } from "./ffmpeg-locator";
import { resolveConfinedMediaPath } from "./media-protocol";
import { mapWithConcurrency } from "./parallel-map";
import { probeLastIncludedVideoTimeSec } from "./video-selection-frame";

const PREVIEW_PROBE_CONCURRENCY = 4;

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
    dialogueIntervals: plan.dialogueIntervals.map(({ start, end }) => ({ start, end })),
    cues: plan.cues.map((c) => ({ startSec: c.start, endSec: c.end, text: c.text })),
  };
}

/** The IPC handler and regression tests use this exact read-only production path. */
export async function getEpisodePreviewTimeline(input: {
  workspace: ProjectWorkspace; episodeId: string; ffprobePath?: string;
}): Promise<PreviewTimelineResult> {
  if (!input.workspace.episodes.some((e) => e.id === input.episodeId)) return { ok: false, message: "找不到指定分集" };
  // A static, silent board has nothing to probe. Keep exactly the same time
  // planner as the editor, even on a machine without the optional media tools.
  const ws = input.workspace;
  const requiresProbe = ws.shots.some(s => s.episodeId === input.episodeId && (
    isVideoMediaPath(resolvePreviewVisualTake(s, ws.takes)?.mediaPath) ||
    s.preservedNativeAudio || resolveEffectiveSpeechTake(s, ws.takes, ws.assets).take
  ));
  const ffprobePath = input.ffprobePath ?? (requiresProbe ? (await probeFfmpegStatus()).ffprobePath : "") ?? "";
  if (requiresProbe && !ffprobePath) return { ok: false, message: "未检测到 FFprobe，无法读取成片最终预览时间轴" };
  const plan = await buildFinalizedEpisodeTimelinePlan({
    workspace: input.workspace, projectDir: input.workspace.dirPath, episodeId: input.episodeId, ffprobePath,
  });
  const timeline = serializePreviewTimeline(input.workspace, plan);
  await mapWithConcurrency(
    plan.shots,
    PREVIEW_PROBE_CONCURRENCY,
    async (shot, index) => {
      if (!isVideoMediaPath(shot.previewTake?.mediaPath)) return;
      const filePath = resolveConfinedMediaPath(input.workspace.dirPath, shot.previewTake!.mediaPath);
      const window = timeline.windows[index]!;
      if (!filePath || !existsSync(filePath)) {
        window.visualIssue = { kind: "unavailable", message: `素材文件缺失或路径不可用（${shot.previewTake!.mediaPath}）。请恢复原文件后重试，或到分镜导入替换视频。` };
        return;
      }
      try {
        window.lastIncludedVideoTimeSec = await probeLastIncludedVideoTimeSec({
          filePath, ffprobePath, trimInSec: shot.win.trimInSec, trimOutSec: shot.win.trimOutSec,
        });
      } catch {
        window.visualIssue = { kind: "decode_failed", message: `素材无法解码或选区内没有有效画面（${shot.previewTake!.mediaPath}）。请恢复正确文件后重试，或到分镜导入替换视频。` };
      }
    },
  );
  return { ok: true, timeline };
}
