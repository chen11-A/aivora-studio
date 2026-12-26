import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  parsePreservedOriginalAudioSnapshot,
  resolveEffectiveSpeechTake,
  resolvePreviewVisualTake,
  resolveSelectedSpeechTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import type { AspectRatio, ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import type { SeamRepairPlacement } from "../../shared/types/seam-continuation";
import { resolveEffectiveColorGrade } from "../../shared/types/v24-cinematics";
import { detectRasterImageMime } from "../providers/model-registry";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { BASE_FFMPEG, renderShotSegment } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { pruneDirectoryCache } from "./media-probe-cache";
import { resolveConfinedMediaPath } from "./media-protocol";
import { probeFileDurationSec, targetDimensions } from "./motion-filters";
import { buildPreservedNativeAudioFromTake, checkPreservedSeamDuration } from "./preserve-original-audio";
import { renderShotSeamPreview } from "./seam-preview";
import { renderSeamEpisodeComparison } from "./seam-episode-comparison";

function makeSliceShot(
  baseShot: Shot,
  opts: {
    takeStartSec: number;
    takeEndSec: number;
    freezeTailSec?: number;
  },
): Shot {
  const span = Math.max(0.5, Number((opts.takeEndSec - opts.takeStartSec).toFixed(2)));
  return {
    ...baseShot,
    durationSec: span,
    trimInSec: Number(Math.max(0, opts.takeStartSec).toFixed(2)),
    trimOutSec: Number((Math.max(0, opts.takeStartSec) + span).toFixed(2)),
    playbackRate: 1,
    freezeTailSec: opts.freezeTailSec ?? 0,
    preservedNativeAudio: null,
    nativeAudioEnabled: false,
    actionSfxCues: [],
    dialogue: "",
    subtitle: "",
    dialogueCues: [],
    speechOffsetSec: 0,
    speechTrimEndSec: null,
  };
}

/**
 * Extracts a short cropped video segment ending strictly at the previous shot's adopted `trimOutSec`
 * (never leaking discarded video past trim-out), without audio for Flow Extend or reference_video.
 */
export async function extractAdoptedTailClipSegment(input: {
  videoAbsPath: string;
  projectDir: string;
  aspectRatio: AspectRatio;
  trimInSec?: number | null;
  trimOutSec?: number | null;
  maxClipSec?: number;
}): Promise<{ mediaPath: string; mediaSha256: string; durationSec: number; startSec: number; endSec: number }> {
  if (!existsSync(input.videoAbsPath)) {
    throw new Error("上一镜的视频文件不存在，无法裁剪采用尾段。");
  }
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) {
    throw new Error(ff.message || "未检测到 FFmpeg，无法裁剪视频尾段。");
  }
  const probedDur = await probeFileDurationSec(input.videoAbsPath, "video");
  const sourceDur = probedDur && Number.isFinite(probedDur) && probedDur > 0 ? probedDur : 4;
  const trimIn = Math.max(0, Number(input.trimInSec ?? 0));
  const rawOut = Number(input.trimOutSec ?? 0);
  const safeEnd = Math.min(sourceDur, rawOut > trimIn + 0.2 ? rawOut : sourceDur);
  const maxClip = Math.max(0.5, Math.min(2.8, input.maxClipSec ?? 2.0));
  const clipLen = Number(Math.max(0.4, Math.min(maxClip, Math.max(0.4, safeEnd - trimIn))).toFixed(3));
  const clipStart = Number(Math.max(trimIn, safeEnd - clipLen).toFixed(3));

  const [w, h] = targetDimensions(input.aspectRatio);
  const vf = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1,fps=30`;
  const tmpMp4 = path.join(tmpdir(), `aivora-tailclip-${randomUUID()}.mp4`);

  try {
    // Place -ss after -i for frame-accurate clipping inside [trimIn, safeEnd) even on sparse keyframes
    await runMediaBinary(
      ff.ffmpegPath,
      [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-i",
        input.videoAbsPath,
        "-ss",
        String(clipStart),
        "-t",
        String(clipLen),
        "-vf",
        vf,
        "-map",
        "0:v:0",
        "-an",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        tmpMp4,
      ],
      { timeoutMs: 45_000 },
    );
    if (!existsSync(tmpMp4)) {
      throw new Error("未能生成上一镜采用尾段裁剪视频。");
    }
    const sha = sha256FileSyncChunked(tmpMp4);
    const assetsDir = path.join(input.projectDir, "assets");
    mkdirSync(assetsDir, { recursive: true });
    const fileName = `tailclip_${sha.slice(0, 16)}.mp4`;
    const targetAbs = path.join(assetsDir, fileName);
    if (!existsSync(targetAbs)) copyFileSync(tmpMp4, targetAbs);
    const actualDur = (await probeFileDurationSec(targetAbs, "video")) ?? clipLen;
    return {
      mediaPath: `assets/${fileName}`,
      mediaSha256: sha,
      durationSec: Number(actualDur.toFixed(2)),
      startSec: clipStart,
      endSec: safeEnd,
    };
  } finally {
    try {
      if (existsSync(tmpMp4)) rmSync(tmpMp4, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

/**
 * Extracts the exact opening frame of a video file at its adopted `trimInSec`,
 * normalized to canonical aspect-preserving dimensions in `assets/head_<sha16>.png`.
 */
export async function extractAdoptedHeadFrame(input: {
  videoAbsPath: string;
  projectDir: string;
  aspectRatio: AspectRatio;
  trimInSec?: number | null;
}): Promise<{ mediaPath: string; mediaSha256: string }> {
  if (!existsSync(input.videoAbsPath)) {
    throw new Error("下一镜视频文件不存在，无法抽取入点帧。");
  }
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) {
    throw new Error(ff.message || "未检测到 FFmpeg，无法抽取入点帧。");
  }
  const [w, h] = targetDimensions(input.aspectRatio);
  const vf = `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},setsar=1`;
  const seekSec = Math.max(0, Number(input.trimInSec ?? 0));
  const tmpPng = path.join(tmpdir(), `aivora-head-${randomUUID()}.png`);

  try {
    await runMediaBinary(
      ff.ffmpegPath,
      [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-i",
        input.videoAbsPath,
        ...(seekSec > 0.01 ? ["-ss", String(seekSec)] : []),
        "-vf",
        vf,
        "-frames:v",
        "1",
        tmpPng,
      ],
      { timeoutMs: 30_000 },
    );
    if (!existsSync(tmpPng)) {
      throw new Error("未能从视频入点位置解码有效画面。");
    }
    const bytes = readFileSync(tmpPng);
    if (!detectRasterImageMime(bytes)) {
      throw new Error("抽取的入点帧不是有效的 PNG 图像。");
    }
    const sha = createHash("sha256").update(bytes).digest("hex");
    const assetsDir = path.join(input.projectDir, "assets");
    mkdirSync(assetsDir, { recursive: true });
    const fileName = `head_${sha.slice(0, 16)}.png`;
    const targetAbs = path.join(assetsDir, fileName);
    if (!existsSync(targetAbs)) copyFileSync(tmpPng, targetAbs);
    return { mediaPath: `assets/${fileName}`, mediaSha256: sha };
  } finally {
    try {
      if (existsSync(tmpPng)) rmSync(tmpPng, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

/**
 * Renders bidirectional A/B seam preview MP4s under `exports/.seam-previews/` (allowed by `aivora-media://`)
 * comparing the current active seam against the candidate replacement or inserted bridge clip.
 */
export async function renderSeamCandidateComparisonPreview(params: {
  workspace: ProjectWorkspace;
  projectDir: string;
  episodeId: string;
  prevShotId: string;
  nextShotId: string;
  placement: SeamRepairPlacement;
  candidateMediaPath: string;
  candidateDurationSec: number | null;
  keepOriginalAudio?: boolean;
  scope?: "seam" | "episode";
}): Promise<{
  ok: boolean;
  originalMediaPath?: string;
  originalDurationSec?: number;
  candidateMediaPath?: string;
  candidateDurationSec?: number;
  scope?: "seam" | "episode";
  candidateSubtitleTrackPaused?: boolean;
  message: string;
}> {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
    return { ok: false, message: ff.message || "未检测到 FFmpeg，无法渲染接缝双边对比试片。" };
  }
  const candAbs = resolveConfinedMediaPath(params.projectDir, params.candidateMediaPath);
  if (!candAbs || !existsSync(candAbs)) {
    return { ok: false, message: `候选回片文件不存在或路径受限：${params.candidateMediaPath}` };
  }

  const prevShot = params.workspace.shots.find((s) => s.id === params.prevShotId);
  const nextShot = params.workspace.shots.find((s) => s.id === params.nextShotId);
  if (!prevShot || !nextShot) {
    return { ok: false, message: "找不到接缝对应的前/后镜头。" };
  }
  if (params.scope === "episode" && params.placement === "insert_between") return { ok: false, message: "插入过渡镜会改变整场时长，请先核对时长与字幕影响；暂不能假称同一时间码对比。" };

  const previewDir = path.join(params.projectDir, "exports", ".seam-previews");
  mkdirSync(previewDir, { recursive: true });

  // 1. Original active seam preview (mirrored under exports/.seam-previews for aivora-media:// playback)
  let originalMediaPath: string | undefined;
  let originalDurationSec: number | undefined;
  const origRes = params.scope === "episode" ? null : await renderShotSeamPreview({
    workspace: params.workspace,
    projectDir: params.projectDir,
    episodeId: params.episodeId,
    shotId: prevShot.id,
  });
  if (origRes?.ok && origRes.mediaPath) {
    const rawOrigAbs = path.join(params.projectDir, origRes.mediaPath);
    if (existsSync(rawOrigAbs)) {
      const mirrorRel = `exports/.seam-previews/${path.basename(origRes.mediaPath)}`;
      const mirrorAbs = path.join(params.projectDir, mirrorRel);
      if (!existsSync(mirrorAbs)) copyFileSync(rawOrigAbs, mirrorAbs);
      originalMediaPath = mirrorRel;
      originalDurationSec = origRes.durationSec;
    }
  }

  // Replacements use the same seam renderer and timeline window as the adopted edit.
  if (params.placement !== "insert_between") {
    const target = params.placement === "replace_prev" ? prevShot : nextShot;
    const source = resolvePreviewVisualTake(target, params.workspace.takes);
    const candidateSha = sha256FileSyncChunked(candAbs);
    const durationSec = params.candidateDurationSec ?? await probeFileDurationSec(candAbs, "video");
    const candidate: Take = {
      id: `preview_video_${candidateSha}`, shotId: target.id, kind: "video",
      versionNumber: 0, mediaPath: params.candidateMediaPath, mediaSha256: candidateSha,
      promptSnapshot: "", providerInfo: "接缝回片", isSelected: true, durationSec, createdAt: "",
    };
    const next = { ...target, selectedVideoTakeId: candidate.id };
    const takes = [...params.workspace.takes, candidate];
    try {
      if (params.keepOriginalAudio) {
        checkPreservedSeamDuration(target, durationSec);
        next.nativeAudioEnabled = false;
        if (target.nativeAudioEnabled !== false && source) {
          const speech = resolveEffectiveSpeechTake(target, takes, params.workspace.assets).take;
          next.preservedNativeAudio = await buildPreservedNativeAudioFromTake({
            projectDir: params.projectDir,
            shot: target,
            take: source,
            hasActiveSpeechTake: Boolean(speech),
          });
        } else {
          next.preservedNativeAudio = target.preservedNativeAudio ?? null;
        }
      } else {
        if (params.keepOriginalAudio === false) {
          next.nativeAudioEnabled = true;
          next.preservedNativeAudio = null;
          const curSpeech = resolveSelectedSpeechTake(target, takes);
          const parsedCur = parsePreservedOriginalAudioSnapshot(curSpeech?.promptSnapshot);
          if (parsedCur.isPreservedOriginal) {
            next.selectedSpeechTakeId =
              parsedCur.sourceSpeechTakeId && takes.some((t) => t.id === parsedCur.sourceSpeechTakeId && t.shotId === target.id && t.kind === "speech")
                ? parsedCur.sourceSpeechTakeId
                : null;
          }
        }
        if (durationSec !== null && resolveShotTrimWindow(target).trimOutSec > durationSec + 0.05) {
          next.trimOutSec = Number(Math.max(0.5, durationSec).toFixed(2));
          next.trimInSec = Number(Math.min(target.trimInSec ?? 0, Math.max(0, next.trimOutSec - 0.5)).toFixed(2));
        }
      }
      const candidateWorkspace = { ...params.workspace, takes, shots: params.workspace.shots.map((s) => s.id === next.id ? next : s) };
      if (params.scope === "episode") return renderSeamEpisodeComparison({ workspace: params.workspace, candidateWorkspace, projectDir: params.projectDir, episodeId: params.episodeId });
      const b = await renderShotSeamPreview({
        ...params, shotId: prevShot.id,
        workspace: candidateWorkspace,
      });
      if (!b.ok || !b.mediaPath) return { ok: false, message: b.message };
      const candidateMediaPath = `exports/.seam-previews/${path.basename(b.mediaPath)}`;
      copyFileSync(path.join(params.projectDir, b.mediaPath), path.join(params.projectDir, candidateMediaPath));
      return {
        ok: true, originalMediaPath, originalDurationSec, candidateMediaPath,
        candidateDurationSec: b.durationSec,
        message: "已按拟采用的剪点和声音渲染局部对比，请另查整场字幕和最终混音",
      };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : "无法生成接缝对比试片" };
    }
  }

  // Bridge comparison is separate from the replacement preview.
  const candSha = sha256FileSyncChunked(candAbs);
  const probedCandDur = params.candidateDurationSec ?? (await probeFileDurationSec(candAbs, "video")) ?? 3;
  const candDur = Number(Math.max(0.5, Math.min(4.5, probedCandDur)).toFixed(2));
  const prevTake = resolvePreviewVisualTake(prevShot, params.workspace.takes);
  const nextTake = resolvePreviewVisualTake(nextShot, params.workspace.takes);
  const prevWin = resolveShotTrimWindow(prevShot);
  const nextWin = resolveShotTrimWindow(nextShot);
  const epGrade = params.workspace.episodes.find((e) => e.id === params.episodeId)?.colorGradePreset ?? "none";

  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify({
        v: 2,
        snapshot: computeEpisodeExportSnapshotDigest(params.workspace, params.episodeId),
        epGrade,
        prevGrade: resolveEffectiveColorGrade(epGrade, prevShot.colorGradePreset),
        nextGrade: resolveEffectiveColorGrade(epGrade, nextShot.colorGradePreset),
        aspect: params.workspace.project.aspectRatio,
        placement: params.placement,
        candSha,
        candDur,
        prevTake: prevTake?.mediaSha256 ?? prevTake?.id ?? null,
        prevWin: `${prevWin.trimInSec}-${prevWin.trimOutSec}`,
        nextTake: nextTake?.mediaSha256 ?? nextTake?.id ?? null,
        nextWin: `${nextWin.trimInSec}-${nextWin.trimOutSec}`,
      }),
    )
    .digest("hex")
    .slice(0, 16);
  const candOutRel = `exports/.seam-previews/cand_${cacheKey}.mp4`;
  const candOutAbs = path.join(params.projectDir, candOutRel);
  if (existsSync(candOutAbs)) {
    const dur = (await probeFileDurationSec(candOutAbs, "video")) ?? candDur;
    return {
      ok: true,
      originalMediaPath,
      originalDurationSec,
      candidateMediaPath: candOutRel,
      candidateDurationSec: dur,
      message: "已加载插镜构图对照，仅含原速画面和调色。字幕、变速和声音请另看整场导出。",
    };
  }

  const candTake: Take = {
    id: `tk_cand_${candSha.slice(0, 8)}`,
    shotId: nextShot.id,
    kind: "video",
    versionNumber: 99,
    mediaPath: params.candidateMediaPath,
    mediaSha256: candSha,
    promptSnapshot: "",
    providerInfo: "seam_candidate",
    isSelected: false,
    durationSec: probedCandDur,
    createdAt: new Date().toISOString(),
  };

  const renderQueue: Array<{ shot: Shot; take: Take; dur: number }> = [];
  if (prevTake) {
    const tailLen = Number(Math.min(1.2, prevWin.sourceDurationSec).toFixed(2));
    const tailStart = Number(Math.max(prevWin.trimInSec, prevWin.trimOutSec - tailLen).toFixed(2));
    renderQueue.push({
      shot: makeSliceShot(prevShot, { takeStartSec: tailStart, takeEndSec: prevWin.trimOutSec }),
      take: prevTake,
      dur: tailLen,
    });
  }
  renderQueue.push({
    shot: makeSliceShot(nextShot, {
      takeStartSec: 0,
      takeEndSec: candDur,
    }),
    take: candTake,
    dur: candDur,
  });
  if (nextTake) {
    const headLen = Number(Math.min(1.2, nextWin.sourceDurationSec).toFixed(2));
    renderQueue.push({
      shot: makeSliceShot(nextShot, { takeStartSec: nextWin.trimInSec, takeEndSec: nextWin.trimInSec + headLen }),
      take: nextTake,
      dur: headLen,
    });
  }

  const scratchDir = await mkdtemp(path.join(tmpdir(), "aivora-cand-compare-"));
  try {
    const segFiles: string[] = [];
    for (let i = 0; i < renderQueue.length; i += 1) {
      const item = renderQueue[i]!;
      const segName = await renderShotSegment({
        dir: scratchDir,
        index: i,
        shot: item.shot,
        take: item.take,
        speechTake: null,
        projectDir: params.projectDir,
        aspectRatio: params.workspace.project.aspectRatio,
        ffmpegPath: ff.ffmpegPath,
        ffprobePath: ff.ffprobePath,
        overrideDurationSec: item.dur,
        colorGradePreset: resolveEffectiveColorGrade(epGrade, item.shot.colorGradePreset),
      });
      segFiles.push(segName);
    }

    if (segFiles.length === 1) {
      copyFileSync(path.join(scratchDir, segFiles[0]!), candOutAbs);
    } else {
      const concatList = segFiles.map((f) => `file '${f.replaceAll("'", "'\\''")}'`).join("\n") + "\n";
      await writeFile(path.join(scratchDir, "concat.txt"), concatList, "utf8");
      await runMediaBinary(
        ff.ffmpegPath,
        [...BASE_FFMPEG, "-f", "concat", "-safe", "0", "-i", "concat.txt", "-c", "copy", candOutAbs],
        { cwd: scratchDir },
      );
    }
    const finalDur = (await probeFileDurationSec(candOutAbs, "video")) ?? candDur;
    const protect = new Set<string>([candOutAbs]);
    if (originalMediaPath) protect.add(path.join(params.projectDir, originalMediaPath));
    pruneDirectoryCache(previewDir, {
      maxFiles: 36,
      maxBytes: 256 * 1024 * 1024,
      protectPaths: protect,
    });
    return {
      ok: true,
      originalMediaPath,
      originalDurationSec,
      candidateMediaPath: candOutRel,
      candidateDurationSec: finalDur,
      message: `已渲染插镜原速画面对照，字幕、变速和声音请另看整场导出（候选段落 ${finalDur.toFixed(1)}s）`,
    };
  } catch (err) {
    return { ok: false, message: `双边对比试片渲染失败：${err instanceof Error ? err.message : String(err)}` };
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
