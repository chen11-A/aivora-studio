import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { resolveActiveVisualTake } from "../../shared/media-selection";
import { resolveEffectiveSpeechTake } from "../../shared/speech-selection";

const US_PER_SEC = 1_000_000;

/**
 * Exports a Jianying Pro (剪映专业版) multi-track draft bundle (`draft_content.json` +
 * `draft_meta_info.json`) so editors can open the episode directly inside Jianying for final polish.
 */
export function exportJianyingDraftBundle(params: {
  workspace: ProjectWorkspace;
  episodeId: string;
  outputDir: string;
}): { ok: boolean; draftDir: string; draftContentPath: string; trackCount: number; message: string } {
  const { workspace, episodeId, outputDir } = params;
  const ep = workspace.episodes.find((e) => e.id === episodeId);
  if (!ep) throw new Error("分集不存在");

  const width = workspace.project.aspectRatio === "9:16" ? 1080 : 1920;
  const height = workspace.project.aspectRatio === "9:16" ? 1920 : 1080;
  const orderedShots = workspace.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);

  mkdirSync(outputDir, { recursive: true });
  const videos: Array<Record<string, unknown>> = [];
  const audios: Array<Record<string, unknown>> = [];
  const texts: Array<Record<string, unknown>> = [];
  const videoSegments: Array<Record<string, unknown>> = [];
  const audioSegments: Array<Record<string, unknown>> = [];
  const textSegments: Array<Record<string, unknown>> = [];

  let cursorUs = 0;
  for (const shot of orderedShots) {
    const durSec = Math.max(0.5, shot.durationSec);
    const durUs = Math.round(durSec * US_PER_SEC);
    const visualTake = resolveActiveVisualTake(shot, workspace.takes);
    const matId = `vid_${randomUUID().slice(0, 12)}`;
    const mediaAbs = visualTake ? path.resolve(workspace.dirPath, visualTake.mediaPath) : "";
    videos.push({
      id: matId,
      type: visualTake?.kind === "video" ? "video" : "photo",
      path: mediaAbs,
      duration: durUs,
      width,
      height,
      material_name: shot.title,
    });
    videoSegments.push({
      id: `seg_v_${randomUUID().slice(0, 10)}`,
      material_id: matId,
      source_timerange: { start: Math.round(shot.trimInSec * US_PER_SEC), duration: durUs },
      target_timerange: { start: cursorUs, duration: durUs },
      volume: visualTake?.kind === "video" && shot.nativeAudioEnabled ? 1.0 : 0.0,
    });

    const speechTake = resolveEffectiveSpeechTake(shot, workspace.takes, workspace.assets).take;
    if (speechTake) {
      const aMatId = `aud_${randomUUID().slice(0, 12)}`;
      const aDurUs = Math.round((speechTake.durationSec ?? durSec) * US_PER_SEC);
      audios.push({
        id: aMatId,
        type: "extract_music",
        path: path.resolve(workspace.dirPath, speechTake.mediaPath),
        duration: aDurUs,
        name: `${shot.speaker || "配音"} - ${shot.title}`,
      });
      audioSegments.push({
        id: `seg_a_${randomUUID().slice(0, 10)}`,
        material_id: aMatId,
        source_timerange: { start: 0, duration: Math.min(aDurUs, durUs) },
        target_timerange: { start: cursorUs + Math.round((shot.speechOffsetSec ?? 0) * US_PER_SEC), duration: Math.min(aDurUs, durUs) },
        volume: 1.0,
      });
    }

    const subText = (shot.subtitle || shot.dialogue || "").trim();
    if (subText) {
      const tMatId = `txt_${randomUUID().slice(0, 12)}`;
      texts.push({
        id: tMatId,
        type: "subtitle",
        content: JSON.stringify({ text: subText, styles: [{ size: 7, fill: { content: { solid: { color: [1, 1, 1] } } } }] }),
      });
      textSegments.push({
        id: `seg_t_${randomUUID().slice(0, 10)}`,
        material_id: tMatId,
        target_timerange: { start: cursorUs, duration: durUs },
      });
    }

    cursorUs += durUs;
  }

  const tracks: Array<Record<string, unknown>> = [
    { id: "trk_video", type: "video", segments: videoSegments },
  ];
  if (audioSegments.length > 0) tracks.push({ id: "trk_audio", type: "audio", segments: audioSegments });
  if (textSegments.length > 0) tracks.push({ id: "trk_text", type: "text", segments: textSegments });

  const nowUs = Date.now() * 1000;
  const draftContent = {
    id: `aivora_${ep.id}`,
    name: `${workspace.project.name} - ${ep.title}`,
    duration: cursorUs,
    fps: 30,
    canvas_config: { width, height, ratio: workspace.project.aspectRatio },
    materials: { videos, audios, texts },
    tracks,
    create_time: nowUs,
    update_time: nowUs,
  };
  const draftMeta = {
    draft_id: `aivora_${ep.id}`,
    draft_name: `${workspace.project.name} - ${ep.title}`,
    draft_fold_path: outputDir,
    tm_duration: cursorUs,
    tm_draft_create: nowUs,
    tm_draft_modified: nowUs,
  };

  const draftContentPath = path.join(outputDir, "draft_content.json");
  writeFileSync(draftContentPath, JSON.stringify(draftContent, null, 2), "utf8");
  writeFileSync(path.join(outputDir, "draft_meta_info.json"), JSON.stringify(draftMeta, null, 2), "utf8");

  return {
    ok: true,
    draftDir: outputDir,
    draftContentPath,
    trackCount: tracks.length,
    message: `已导出剪映专业版分层草稿（${tracks.length} 轨，${orderedShots.length} 镜）`,
  };
}
