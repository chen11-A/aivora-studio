import { episodeSubtitleCutDigest } from "../../shared/episode-subtitle-track";
import type { ProjectStore } from "../storage/project-store";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { probeFfmpegStatus } from "./ffmpeg-locator";
import { parseSrtCues, prepareEpisodeSrtTrack, type PreparedEpisodeSrtTrack } from "./srt-parser";

export type EpisodeSrtImportResult =
  | { ok: false; message: string }
  | ({ ok: true; timelineSource: "finalized" } & PreparedEpisodeSrtTrack);

/**
 * Imports an episode SRT against the EXACT finalized timeline used by formal MP4 export and the
 * Finishing Pack (`buildFinalizedEpisodeTimelinePlan`): real speech-extended shot durations,
 * playback rate, freeze tails and dissolve overlaps. Import and export therefore share one
 * episode duration, so cues past the nominal video length (but inside speech-extended shots) are
 * neither clipped nor dropped.
 *
 * Shared verbatim by the `EPISODE_IMPORT_SRT_SUBTITLES` IPC handler and regression tests.
 */
export async function importEpisodeSrtText(input: {
  projects: ProjectStore;
  projectId: string;
  episodeId: string;
  rawText: string;
  ffprobePath?: string;
}): Promise<EpisodeSrtImportResult> {
  const parsedCues = parseSrtCues(input.rawText);
  if (parsedCues.length === 0) {
    return { ok: false, message: "未能从 SRT 文件解析出有效字幕时间段" };
  }
  const ws = input.projects.openProject(input.projectId);
  if (!ws.episodes.some((e) => e.id === input.episodeId)) {
    return { ok: false, message: "找不到指定分集" };
  }
  let ffprobePath = input.ffprobePath ?? "";
  if (!ffprobePath) {
    const ff = await probeFfmpegStatus();
    ffprobePath = ff.available && ff.ffprobePath ? ff.ffprobePath : "";
  }
  if (!ffprobePath) {
    // Without ffprobe we cannot measure speech takes, so any duration we computed could differ
    // from the exported film. Refuse instead of silently clipping against a nominal timeline.
    return { ok: false, message: "未检测到 FFprobe，无法按成片最终时间轴导入 SRT" };
  }

  const plan = await buildFinalizedEpisodeTimelinePlan({
    workspace: ws,
    projectDir: ws.dirPath,
    episodeId: input.episodeId,
    ffprobePath,
  });
  const epShots = plan.shots.map((p) => p.shot);
  const prepared = prepareEpisodeSrtTrack({
    epShots,
    srtCues: parsedCues,
    shotWindows: plan.shots.map((p) => ({
      shotId: p.shot.id,
      speaker: p.shot.speaker || "",
      startSec: p.recordStartSec,
      endSec: p.recordEndSec,
    })),
  });
  if (prepared.cues.length === 0) {
    return { ok: false, message: prepared.message };
  }

  const cutDigest = episodeSubtitleCutDigest(ws, input.episodeId);
  if (cutDigest !== episodeSubtitleCutDigest(input.projects.openProject(input.projectId), input.episodeId)) {
    return { ok: false, message: "导入期间剪辑已改变，请重新导入整集 SRT。" };
  }
  const now = new Date().toISOString();
  input.projects.withProjectDb(input.projectId, (db) => {
    db.transaction(() => {
      db.run(
        `UPDATE episodes SET subtitle_cues_json = ?, subtitle_cut_digest = ?, updated_at = ? WHERE id = ?`,
        JSON.stringify(prepared.cues),
        cutDigest,
        now,
        input.episodeId,
      );
      for (const shotId of prepared.coveredShotIds) {
        db.run(
          `UPDATE shots SET subtitle_alignment_status = 'aligned', updated_at = ? WHERE id = ?`,
          now,
          shotId,
        );
      }
    });
  });
  return { ok: true, timelineSource: "finalized", ...prepared };
}
