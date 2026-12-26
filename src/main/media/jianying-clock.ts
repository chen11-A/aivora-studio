import { createHash } from "node:crypto";
import { isEpisodeSubtitleTrackStale } from "../../shared/episode-subtitle-track";
import type { EpisodeSubtitleCue, ProjectWorkspace } from "../../shared/types/domain";
import type { ProjectStore } from "../storage/project-store";
import { probeFfmpegStatus } from "./ffmpeg-locator";
import { buildFinalizedEpisodeTimelinePlan, type FinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { buildSubtitleTranslationSnapshot } from "./subtitle-translation-input";
import { resolveConfinedMediaPath } from "./media-protocol";
import { sha256FileSyncChunked } from "../storage/cas-file";

function sourceRevision(ws: ProjectWorkspace, episodeId: string) {
  const shots = ws.shots.filter(s => s.episodeId === episodeId);
  const ids = new Set(shots.flatMap(s => [s.selectedImageTakeId, s.selectedVideoTakeId, s.selectedSpeechTakeId]));
  const paths = new Set(ws.takes.filter(t => ids.has(t.id)).map(t => t.mediaPath));
  for (const shot of shots) if (shot.preservedNativeAudio) paths.add(shot.preservedNativeAudio.mediaPath);
  const hashes = Array.from(paths, rel => {
    const file = resolveConfinedMediaPath(ws.dirPath, rel);
    if (!file) throw new Error("精剪源文件路径不可用，请重新绑定。");
    return [rel, sha256FileSyncChunked(file)];
  });
  return createHash("sha256").update(JSON.stringify([ws, hashes])).digest("hex");
}

/** Never keep a DB connection open across an asynchronous FFprobe call. */
export async function prepareJianyingClock(projects: ProjectStore, input: { projectId: string; episodeId: string }) {
  const { projectId, episodeId } = input;
  const workspace = projects.openProject(projectId);
  const ep = workspace.episodes.find(e => e.id === episodeId);
  if (!ep || isEpisodeSubtitleTrackStale(workspace, ep))
    throw new Error("分集不存在或整集字幕已过期，请先核对时间轴。");
  const source = sourceRevision(workspace, episodeId);
  const { ffprobePath } = await probeFfmpegStatus();
  if (!ffprobePath) throw new Error("缺少 FFprobe，无法核对成片时码。");
  const plan = await buildFinalizedEpisodeTimelinePlan({ workspace, episodeId, projectDir: workspace.dirPath, ffprobePath });
  const current = projects.openProject(projectId);
  if (sourceRevision(current, episodeId) !== source)
    throw new Error("精剪时间轴或源文件已变化，请重新核对。");
  return { workspace: current, plan, source };
}

export type JianyingClock = Awaited<ReturnType<typeof prepareJianyingClock>>;

/** Preserve authored subtitle IDs or use the same occurrence IDs as translation. */
export function exchangeCues(workspace: ProjectWorkspace, plan: FinalizedEpisodeTimelinePlan): EpisodeSubtitleCue[] {
  const originals = workspace.episodes.find(e => e.id === plan.episodeId)?.subtitleCues ?? [];
  const used = new Set<string>();
  const { lines } = buildSubtitleTranslationSnapshot(workspace, plan.episodeId, plan, "");
  return lines.flatMap(line => {
    if (line.startSec === null || line.endSec === null) return [];
    const original = originals.find(c => !used.has(c.id) && c.text.trim() === line.text &&
      Math.abs(c.startSec - line.startSec!) < 0.001 && Math.abs(Math.min(plan.totalDurationSec, c.endSec) - line.endSec!) < 0.001);
    if (original) used.add(original.id);
    return [{ id: original?.id ?? line.cueId, startSec: line.startSec, endSec: line.endSec, text: line.text, speaker: line.speaker }];
  });
}
