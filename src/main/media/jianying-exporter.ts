import { exchangeCues, type JianyingClock } from "./jianying-clock";
import { episodeReviewIssue } from "../../shared/delivery-selection";
import { createHash } from "node:crypto";
import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, linkSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  resolveEffectiveEpisodeBgmCues,
  resolveTimelineBgmCueSpans,
} from "../../shared/bgm-cues";
import { resolveActiveVisualTake, resolveShotTrimWindow } from "../../shared/media-selection";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { assertMixedHandoff, jianyingAudio, preservedSegment } from "./jianying-audio";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { resolveBuiltinAudioRoot } from "./builtin-audio";
import { resolveConfinedMediaPath } from "./media-protocol";

const US_PER_SEC = 1_000_000;

function dbToLinearGain(db: number): number {
  if (!Number.isFinite(db)) return 1.0;
  return Number(Math.max(0, Math.min(2.0, 10 ** (db / 20))).toFixed(4));
}

function stagePortableMaterialFile(
  srcAbs: string,
  mediaDir: string,
  copyMedia: boolean,
): string {
  if (!copyMedia || !srcAbs || !existsSync(srcAbs)) return srcAbs;
  mkdirSync(mediaDir, { recursive: true });
  const ext = path.extname(srcAbs);
  const base = path.basename(srcAbs, ext);
  const dst = path.join(mediaDir, `${base}${ext}`);
  if (!existsSync(dst)) {
    try {
      linkSync(srcAbs, dst);
    } catch {
      copyFileSync(srcAbs, dst, constants.COPYFILE_EXCL);
    }
  } else if (sha256FileSyncChunked(srcAbs) !== sha256FileSyncChunked(dst)) {
    throw new Error("草稿素材中有同名不同内容的文件，已停止交接。请另选空目录并核对素材。");
  }
  return dst;
}

function resolveBuiltinSfxAbsPath(audioRoot: string | null, kind: string): string | null {
  if (!audioRoot || !kind || kind === "none") return null;
  const candidates = [
    path.join(audioRoot, "sfx", `${kind}.wav`),
    path.join(audioRoot, "sfx", `${kind}.ogg`),
    path.join(audioRoot, "sfx", `${kind}.mp3`),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

/**
 * Exports a layered Jianying Pro (剪映专业版) draft bundle
 * (`draft_content.json` + `draft_info.json` + `draft_meta_info.json` + optional portable `media/` directory):
 * 1. `trk_video` — trimmed video/still segments (`source_timerange`, `speed`, audio-mode anti-bleed volume, dissolve overlap)
 * 2. `trk_voice` — character TTS / preserved dialogue audio with `speechOffsetSec`
 * 3. `trk_bgm`   — segmented episode BGM cues with microsecond `fade_in` / `fade_out` & dB-to-linear volume
 * 4. `trk_sfx`   — seam transition SFX + per-shot timed `actionSfxCues`
 * 5. `trk_text`  — episode `subtitleCues` (or per-shot dialogue subtitles)
 * 6. `trk_preserved` — optional original environmental sound underneath the voiceover
 */
export function exportJianyingDraftBundle(params: {
  workspace: ProjectWorkspace;
  clock?: JianyingClock;
  episodeId: string;
  outputDir: string;
  copyMedia?: boolean;
  audioRoot?: string | null;
}): {
  ok: boolean;
  draftDir: string;
  draftContentPath: string;
  trackCount: number;
  durationUs: number;
  message: string;
} {
  const { workspace, episodeId, outputDir, copyMedia = true } = params;
  const ep = workspace.episodes.find((e) => e.id === episodeId);
  if (!ep) throw new Error("分集不存在");
  const reviewIssue = episodeReviewIssue(workspace, episodeId);
  if (reviewIssue) throw new Error(reviewIssue);

  const plan = params.clock?.plan;
  const subtitleCues = plan ? exchangeCues(workspace, plan) : ep.subtitleCues;
  const width = workspace.project.aspectRatio === "9:16" ? 1080 : 1920;
  const height = workspace.project.aspectRatio === "9:16" ? 1920 : 1080;
  const orderedShots = workspace.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);

  const files = ["draft_content.json", "draft_info.json", "draft_meta_info.json"];
  if (files.some(name => existsSync(path.join(outputDir, name)))) {
    throw new Error("该目录已有剪映草稿，请更换输出目录，原文件未覆盖。");
  }
  mkdirSync(outputDir, { recursive: true });
  const mediaDir = path.join(outputDir, "media");
  const audioRoot = params.audioRoot !== undefined ? params.audioRoot : resolveBuiltinAudioRoot();

  const videos: Array<Record<string, unknown>> = [];
  const audios: Array<Record<string, unknown>> = [];
  const texts: Array<Record<string, unknown>> = [];
  const speeds: Array<Record<string, unknown>> = [];

  const videoSegments: Array<Record<string, unknown>> = [];
  const voiceSegments: Array<Record<string, unknown>> = [];
  const preservedSegments: Array<Record<string, unknown>> = [];
  const bgmSegments: Array<Record<string, unknown>> = [];
  const sfxSegments: Array<Record<string, unknown>> = [];
  const textSegments: Array<Record<string, unknown>> = [];

  const shotWindows: Array<{ startSec: number; endSec: number }> = [];
  let cursorUs = 0;

  for (let idx = 0; idx < orderedShots.length; idx += 1) {
    const shot = orderedShots[idx]!;
    const win = resolveShotTrimWindow(shot);
    const record = plan?.shots[idx];
    if (plan && record?.shot.id !== shot.id) throw new Error("剪映交接镜头已变化，请重新核对。");
    const targetDurSec = record ? record.recordEndSec - record.recordStartSec : Math.max(0.5, win.effectiveDurationSec);
    const targetDurUs = Math.round(targetDurSec * US_PER_SEC);
    const srcStartUs = Math.round(win.trimInSec * US_PER_SEC);
    const srcDurUs = Math.round(win.sourceDurationSec * US_PER_SEC);

    const shotStartUs = record ? Math.round(record.recordStartSec * US_PER_SEC) : cursorUs;
    const shotEndUs = shotStartUs + targetDurUs;
    shotWindows.push({
      startSec: Number((shotStartUs / US_PER_SEC).toFixed(3)),
      endSec: Number((shotEndUs / US_PER_SEC).toFixed(3)),
    });

    const visualTake = resolveActiveVisualTake(shot, workspace.takes);
    const { speech: speechTake, preserved, contract: audioContract } = jianyingAudio(workspace, shot);
    const mixed = !!preserved && audioContract === "env_plus_tts";
    if (mixed) assertMixedHandoff(orderedShots, idx);
    const videoVolume =
      visualTake?.kind !== "video" || shot.nativeAudioEnabled === false || visualTake.hasAudio === false
        ? 0.0
        : audioContract === "native_audio"
          ? 1.0
          : audioContract === "env_plus_tts"
            ? dbToLinearGain(-10)
            : 0.0;

    if (shot.audioMode === "native_dialogue" && shot.dialogue.trim() && shot.nativeAudioEnabled !== false && !videoVolume) {
      throw new Error(`镜头「${shot.title}」的原声对白没有可用音源，请选择有声视频或切换配音。`);
    }
    const rawMediaAbs = visualTake ? path.resolve(workspace.dirPath, visualTake.mediaPath) : "";
    const stagedMediaAbs = stagePortableMaterialFile(rawMediaAbs, mediaDir, copyMedia);
    const matId = `vid_${randomUUID().slice(0, 12)}`;
    const speedId = `spd_${randomUUID().slice(0, 10)}`;
    videos.push({
      id: matId,
      type: visualTake?.kind === "video" ? "video" : "photo",
      path: stagedMediaAbs,
      duration: Math.max(srcStartUs + srcDurUs, targetDurUs),
      width,
      height,
      material_name: shot.title,
      aivora_shot_id: shot.id,
    });
    speeds.push({
      id: speedId,
      speed: win.playbackRate,
      type: "speed",
    });
    videoSegments.push({
      id: `seg_v_${randomUUID().slice(0, 10)}`,
      material_id: matId,
      extra_material_refs: [speedId],
      speed: win.playbackRate,
      source_timerange: { start: srcStartUs, duration: srcDurUs },
      target_timerange: { start: shotStartUs, duration: targetDurUs },
      volume: videoVolume,
      aivora_shot_id: shot.id,
      aivora_order_index: shot.orderIndex,
    });

    // Keep suppressed TTS out of the portable media directory as well as the audible track.
    if (shot.audioMode === "native_dialogue" && shot.nativeAudioEnabled === false &&
        shot.dialogue.trim() && !preserved?.capturedDialogue.trim())
      throw new Error(`镜头「${shot.title}」缺少匹配的保留原声，请先检查音源。`);
    if (preserved) {
      const source = resolveConfinedMediaPath(workspace.dirPath, preserved.mediaPath);
      if (!source || !existsSync(source) || sha256FileSyncChunked(source) !== preserved.mediaSha256.toLowerCase())
        throw new Error(`镜头「${shot.title}」保留原声文件缺失或内容已变化，未生成草稿。`);
      const segment = preservedSegment(preserved, mixed, shotStartUs, targetDurUs);
      const audioId = `voc_${randomUUID().slice(0, 12)}`;
      const rateId = `spd_${randomUUID().slice(0, 10)}`;
      speeds.push({ id: rateId, type: "speed", speed: segment.speed });
      const length = params.clock?.audioDurations.get(preserved.mediaPath) ?? preserved.trimOutSec;
      audios.push({
        id: audioId, type: "extract_music", path: stagePortableMaterialFile(source, mediaDir, copyMedia),
        duration: Math.round(length * US_PER_SEC), name: `${mixed ? "保留环境声" : "保留原声"} - ${shot.title}`,
      });
      (mixed ? preservedSegments : voiceSegments).push({
        id: `seg_voc_${randomUUID().slice(0, 10)}`, material_id: audioId, extra_material_refs: [rateId],
        ...segment, aivora_shot_id: shot.id,
      });
    }
    if (speechTake && audioContract !== "native_audio") {
      const aMatId = `voc_${randomUUID().slice(0, 12)}`;
      const offset = Math.max(0, shot.speechOffsetSec ?? 0);
      const offsetUs = offset > 0.005 ? Math.round(Number(offset.toFixed(3)) * US_PER_SEC) : 0;
      const measured = record?.spokenDurationSec;
      const stopUs = shot.speechTrimEndSec == null ? Infinity
        : offsetUs + Math.round(Number((shot.speechTrimEndSec - offset).toFixed(3)) * US_PER_SEC);
      const trackDuration = params.clock?.audioDurations.get(speechTake.mediaPath);
      const aDurUs = trackDuration != null ? Math.round(trackDuration * US_PER_SEC) : measured != null
        ? offsetUs + Math.round(measured * US_PER_SEC)
        : Math.round((speechTake.durationSec ?? targetDurSec + offsetUs / US_PER_SEC) * US_PER_SEC);
      const playUs = Math.min(targetDurUs, Math.min(stopUs, aDurUs) - offsetUs);
      if (playUs <= 0 || (mixed && playUs <= 20_000)) throw new Error("配音裁点超出音源或区间过短，请核对后重新导出。");
      const rawSpeechAbs = resolveConfinedMediaPath(workspace.dirPath, speechTake.mediaPath);
      if (!rawSpeechAbs || !existsSync(rawSpeechAbs)) throw new Error(`镜头「${shot.title}」配音文件缺失，请重新绑定。`);
      if (mixed && speechTake.mediaSha256 && sha256FileSyncChunked(rawSpeechAbs) !== speechTake.mediaSha256.toLowerCase())
        throw new Error(`镜头「${shot.title}」配音文件内容已变化，请重新绑定。`);
      audios.push({
        id: aMatId,
        type: "extract_music",
        path: stagePortableMaterialFile(rawSpeechAbs, mediaDir, copyMedia),
        duration: aDurUs,
        name: `${shot.speaker || "配音"} - ${shot.title}`,
      });
      voiceSegments.push({
        id: `seg_voc_${randomUUID().slice(0, 10)}`,
        material_id: aMatId,
        source_timerange: { start: offsetUs, duration: playUs },
        target_timerange: { start: shotStartUs, duration: playUs },
        volume: 1.0,
      });
    }

    // Per-shot timed action SFX cues
    for (const cue of shot.actionSfxCues ?? []) {
      const sfxAbs = resolveBuiltinSfxAbsPath(audioRoot, cue.kind);
      const sMatId = `sfx_${randomUUID().slice(0, 12)}`;
      const sDurUs = 1_200_000;
      const offsetUs = Math.min(Math.max(0, targetDurUs - 100_000), Math.round(cue.offsetSec * US_PER_SEC));
      audios.push({
        id: sMatId,
        type: "sound",
        path: sfxAbs ? stagePortableMaterialFile(sfxAbs, mediaDir, copyMedia) : `builtin://sfx/${cue.kind}.wav`,
        duration: sDurUs,
        name: `动作音效 · ${cue.kind}`,
      });
      sfxSegments.push({
        id: `seg_sfx_${randomUUID().slice(0, 10)}`,
        material_id: sMatId,
        source_timerange: { start: 0, duration: Math.min(sDurUs, targetDurUs - offsetUs) },
        target_timerange: { start: shotStartUs + offsetUs, duration: Math.min(sDurUs, targetDurUs - offsetUs) },
        volume: dbToLinearGain(cue.volumeDb),
      });
    }

    // Seam transition SFX at cut out of this shot
    if (idx < orderedShots.length - 1 && shot.seamSfxType && shot.seamSfxType !== "none") {
      const seamAbs = resolveBuiltinSfxAbsPath(audioRoot, shot.seamSfxType);
      const sMatId = `seamsfx_${randomUUID().slice(0, 10)}`;
      const sDurUs = 900_000;
      const startAtUs = Math.max(0, shotEndUs - Math.round(sDurUs / 2));
      audios.push({
        id: sMatId,
        type: "sound",
        path: seamAbs
          ? stagePortableMaterialFile(seamAbs, mediaDir, copyMedia)
          : `builtin://seam-sfx/${shot.seamSfxType}.wav`,
        duration: sDurUs,
        name: `转场音效 · ${shot.seamSfxType}`,
      });
      sfxSegments.push({
        id: `seg_seamsfx_${randomUUID().slice(0, 10)}`,
        material_id: sMatId,
        source_timerange: { start: 0, duration: sDurUs },
        target_timerange: { start: startAtUs, duration: sDurUs },
        volume: dbToLinearGain(shot.seamSfxVolumeDb ?? -10),
      });
    }

    if (!plan && !ep.subtitleCues?.length) {
      const subText = (shot.subtitle || shot.dialogue || "").trim();
      if (subText) {
        const tMatId = `txt_${randomUUID().slice(0, 12)}`;
        texts.push({
          id: tMatId,
          type: "subtitle",
          content: JSON.stringify({
            text: subText,
            styles: [{ size: 7, fill: { content: { solid: { color: [1, 1, 1] } } } }],
          }),
        });
        textSegments.push({
          id: `seg_t_${randomUUID().slice(0, 10)}`,
          material_id: tMatId,
          target_timerange: { start: shotStartUs, duration: targetDurUs },
          aivora_shot_id: shot.id,
        });
      }
    }

    if (record) {
      cursorUs = Math.round(record.recordEndSec * US_PER_SEC);
      continue;
    }
    // Legacy synchronous callers without a finalized plan.
    const isDissolveToNext = idx < orderedShots.length - 1 && shot.seamTransitionType === "dissolve";
    const overlapUs = isDissolveToNext
      ? Math.min(Math.round(targetDurUs * 0.45), Math.round(Math.max(0.3, Math.min(0.8, shot.seamTransitionSec ?? 0.5)) * US_PER_SEC))
      : 0;
    cursorUs = Math.max(shotStartUs + 100_000, shotEndUs - overlapUs);
  }

  // Episode-level SRT subtitle cues override per-shot subtitles when authored
  if (subtitleCues?.length) {
    for (const cue of subtitleCues) {
      const startUs = Math.max(0, Math.round(cue.startSec * US_PER_SEC));
      const endUs = Math.min(cursorUs, Math.round(cue.endSec * US_PER_SEC));
      if (startUs >= cursorUs || endUs <= startUs) continue;
      const tMatId = `txt_${randomUUID().slice(0, 12)}`;
      texts.push({
        id: tMatId,
        type: "subtitle",
        content: JSON.stringify({
          text: cue.text,
          styles: [{ size: 7, fill: { content: { solid: { color: [1, 1, 1] } } } }],
        }),
      });
      textSegments.push({
        id: `seg_t_${randomUUID().slice(0, 10)}`,
        material_id: tMatId,
        target_timerange: { start: startUs, duration: endUs - startUs },
        aivora_cue_id: cue.id,
      });
    }
  }

  // Segmented episode BGM track
  const bgmCues = resolveEffectiveEpisodeBgmCues(workspace, episodeId, orderedShots.length);
  const bgmSpans = resolveTimelineBgmCueSpans({
    cues: bgmCues,
    windows: shotWindows,
    assets: workspace.assets,
  });
  for (const span of bgmSpans) {
    const startUs = Math.max(0, Math.round(span.startSec * US_PER_SEC));
    const endUs = Math.min(cursorUs, Math.max(startUs + 100_000, Math.round(span.endSec * US_PER_SEC)));
    if (startUs >= cursorUs) continue;
    const durUs = endUs - startUs;
    const srcOffsetUs = Math.max(0, Math.round(span.cue.startOffsetSec * US_PER_SEC));
    const rawBgmAbs = span.asset?.mediaPath ? path.resolve(workspace.dirPath, span.asset.mediaPath) : "";
    const bMatId = `bgm_${randomUUID().slice(0, 12)}`;
    audios.push({
      id: bMatId,
      type: "music",
      path: rawBgmAbs
        ? stagePortableMaterialFile(rawBgmAbs, mediaDir, copyMedia)
        : `builtin://bgm/${span.cue.mood || "default"}.ogg`,
      duration: srcOffsetUs + durUs,
      name: span.asset?.name || `配乐 · ${span.cue.mood || "默认"}`,
    });
    bgmSegments.push({
      id: `seg_bgm_${randomUUID().slice(0, 10)}`,
      material_id: bMatId,
      source_timerange: { start: srcOffsetUs, duration: durUs },
      target_timerange: { start: startUs, duration: durUs },
      volume: dbToLinearGain(span.cue.volumeDb),
      fade_in: Math.round(span.cue.fadeInSec * US_PER_SEC),
      fade_out: Math.round(span.cue.fadeOutSec * US_PER_SEC),
    });
  }

  const tracks: Array<Record<string, unknown>> = [
    { id: "trk_video", type: "video", segments: videoSegments },
  ];
  if (voiceSegments.length > 0) tracks.push({ id: "trk_voice", type: "audio", segments: voiceSegments });
  if (preservedSegments.length > 0) tracks.push({ id: "trk_preserved", type: "audio", segments: preservedSegments });
  if (bgmSegments.length > 0) tracks.push({ id: "trk_bgm", type: "audio", segments: bgmSegments });
  if (sfxSegments.length > 0) tracks.push({ id: "trk_sfx", type: "audio", segments: sfxSegments });
  if (textSegments.length > 0) tracks.push({ id: "trk_text", type: "text", segments: textSegments });

  const nowUs = Date.now() * 1000;
  const draftContent = {
    id: `aivora_${ep.id}`,
    name: `${workspace.project.name} - ${ep.title}`,
    duration: cursorUs,
    fps: 30,
    canvas_config: { width, height, ratio: workspace.project.aspectRatio },
    materials: { videos, audios, texts, speeds },
    tracks,
    create_time: nowUs,
    update_time: nowUs,
    aivora_meta: {
      formatVersion: 1,
      projectId: workspace.project.id,
      episodeId: ep.id,
    },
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
  const serializedDraft = JSON.stringify(draftContent, null, 2);
  const exclusive = { encoding: "utf8", flag: "wx" } as const;
  writeFileSync(draftContentPath, serializedDraft, exclusive);
  writeFileSync(path.join(outputDir, "draft_info.json"), serializedDraft, exclusive);
  writeFileSync(path.join(outputDir, "draft_meta_info.json"), JSON.stringify({
    ...draftMeta, aivoraOriginalSha256: createHash("sha256").update(serializedDraft).digest("hex"),
  }, null, 2), exclusive);

  return {
    ok: true,
    draftDir: outputDir,
    draftContentPath,
    trackCount: tracks.length,
    durationUs: cursorUs,
    message: `已导出剪映专业版分层草稿包（${tracks.length} 轨，${orderedShots.length} 镜，请在客户端核对溶解、变速、定格和声音）`,
  };
}
