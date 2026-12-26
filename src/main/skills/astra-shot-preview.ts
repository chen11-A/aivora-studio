import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { resolveEffectiveSpeechTake, resolvePreviewVisualTake } from "../../shared/media-selection";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { resolveEffectiveColorGrade } from "../../shared/types/v24-cinematics";
import { renderShotSegment } from "../media/export-segment";
import { probeFfmpegStatus } from "../media/ffmpeg-locator";
import { renderShotSeamPreview } from "../media/seam-preview";

export async function renderIsolatedShotPreview(params: {
  workspace: ProjectWorkspace;
  isolatedDir: string;
  isolatedRel: string;
  episodeId: string;
  shotId: string;
  preferSeam: boolean;
}): Promise<{ mediaPath: string }> {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
    throw new Error(ff.message || "未检测到 FFmpeg，无法生成本地预览。");
  }
  const epShots = params.workspace.shots
    .filter((item) => item.episodeId === params.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const idx = epShots.findIndex((item) => item.id === params.shotId);
  if (idx < 0) throw new Error("试排镜头不存在。");
  const shot = epShots[idx]!;
  const take = resolvePreviewVisualTake(shot, params.workspace.takes);
  if (!take) {
    throw new Error("当前镜头尚未有可用画面版本，无法渲染本地 FFmpeg 预览。");
  }

  const nextShot = idx < epShots.length - 1 ? epShots[idx + 1]! : null;
  const nextTake = nextShot ? resolvePreviewVisualTake(nextShot, params.workspace.takes) : null;
  if (params.preferSeam && nextShot && nextTake) {
    const seam = await renderShotSeamPreview({
      workspace: params.workspace,
      projectDir: params.isolatedDir,
      episodeId: params.episodeId,
      shotId: shot.id,
    });
    if (seam.ok && seam.mediaPath) {
      return { mediaPath: `${params.isolatedRel}/${seam.mediaPath}` };
    }
  }

  const speechTake = resolveEffectiveSpeechTake(
    shot,
    params.workspace.takes,
    params.workspace.assets,
  ).take;
  const epColorGrade =
    params.workspace.episodes.find((e) => e.id === params.episodeId)?.colorGradePreset ?? "none";
  const colorGradePreset = resolveEffectiveColorGrade(epColorGrade, shot.colorGradePreset);
  const outDir = path.join(params.isolatedDir, "preview_out");
  mkdirSync(outDir, { recursive: true });
  const segName = await renderShotSegment({
    dir: outDir,
    index: 0,
    shot,
    take,
    speechTake,
    projectDir: params.isolatedDir,
    aspectRatio: params.workspace.project.aspectRatio,
    ffmpegPath: ff.ffmpegPath,
    ffprobePath: ff.ffprobePath,
    colorGradePreset,
  });
  const segAbs = path.isAbsolute(segName) ? segName : path.join(outDir, segName);
  if (!existsSync(segAbs)) {
    throw new Error("本地 FFmpeg 未输出预览文件。");
  }
  const relInsideIsolated = path.relative(params.isolatedDir, segAbs).replaceAll("\\", "/");
  return { mediaPath: `${params.isolatedRel}/${relInsideIsolated}` };
}
