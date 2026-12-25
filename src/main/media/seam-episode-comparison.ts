import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { isEpisodeSubtitleTrackStale } from "../../shared/episode-subtitle-track";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { probeFileDurationSec } from "./motion-filters";

/** Both local preview pictures share exactly the original episode's rendered mix. */
export async function renderSeamEpisodeComparison(input: { workspace: ProjectWorkspace; candidateWorkspace: ProjectWorkspace; projectDir: string; episodeId: string }) {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) return { ok: false, message: ff.message };
  const dir = path.join(input.projectDir, "exports", ".seam-previews");
  mkdirSync(dir, { recursive: true });
  const id = randomUUID(), a = path.join(dir, `episode_a_${id}.mp4`), bRaw = path.join(dir, `episode_b_raw_${id}.mp4`), b = path.join(dir, `episode_b_${id}.mp4`);
  let succeeded = false;
  try {
    const episode = input.candidateWorkspace.episodes.find((item) => item.id === input.episodeId);
    const originalEpisode = input.workspace.episodes.find((item) => item.id === input.episodeId);
    const candidateSubtitleTrackPaused = isEpisodeSubtitleTrackStale(input.candidateWorkspace, episode) || isEpisodeSubtitleTrackStale(input.workspace, originalEpisode);
    const original = await exportEpisodeToMp4({ workspace: input.workspace, projectDir: input.projectDir, episodeId: input.episodeId, outputPath: a, exportMode: "preview", runQc: false, suppressPreviewSubtitles: candidateSubtitleTrackPaused });
    if (!original.ok) return { ok: false, message: `原版整场预览失败：${original.message}` };
    const candidate = await exportEpisodeToMp4({ workspace: input.candidateWorkspace, projectDir: input.projectDir, episodeId: input.episodeId, outputPath: bRaw, exportMode: "preview", runQc: false, suppressPreviewSubtitles: candidateSubtitleTrackPaused });
    if (!candidate.ok) return { ok: false, message: `候选整场预览失败：${candidate.message}` };
    const durA = await probeFileDurationSec(a, "video"), durB = await probeFileDurationSec(bRaw, "video");
    if (durA === null || durB === null || Math.abs(durA - durB) > 1 / 30 + 0.005) return { ok: false, message: "候选改变了整场时长，无法按同一时间码锁定对比；请先核对剪点。" };
    await runMediaBinary(ff.ffmpegPath, ["-hide_banner", "-nostdin", "-y", "-i", bRaw, "-i", a, "-map", "0:v:0", "-map", "1:a:0", "-c", "copy", b]);
    succeeded = true;
    return { ok: true, scope: "episode" as const, originalMediaPath: `exports/.seam-previews/${path.basename(a)}`, candidateMediaPath: `exports/.seam-previews/${path.basename(b)}`, originalDurationSec: durA, candidateDurationSec: durB, candidateSubtitleTrackPaused, message: "本地整场对比已渲染；两侧锁定原版整场混音，候选未采用。" };
  } catch (error) { return { ok: false, message: error instanceof Error ? error.message : "整场对比渲染失败" }; }
  finally { rmSync(bRaw, { force: true }); if (!succeeded) { rmSync(a, { force: true }); rmSync(b, { force: true }); } }
}
