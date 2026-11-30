import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  resolveEffectiveSpeechTake,
  resolvePreviewVisualTake,
  resolveShotTrimWindow,
} from "../../shared/media-selection";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { applyAudioSeamStaggering, probeShotAudioHandles } from "./audio-seam";
import { mixEpisodeBgmAndSeamSfx } from "./bgm-sfx-composer";
import { BASE_FFMPEG, renderShotSegment } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { buildEpisodeSeamTransitions, hasEpisodeAudioSeamOverrides, realignTimelineAfterTransitions } from "./seam-plan";
import { composeSegmentsWithTransitions } from "./transition-composer";

export type ShotSeamPreviewResult = {
  ok: boolean;
  mediaPath?: string;
  durationSec?: number;
  message: string;
};

const SEAM_HALF_WINDOW_SEC = 2.0;

/**
 * Renders a real short FFmpeg preview MP4 (~3–4s) covering the exact adopted tail of shot `i`
 * and adopted head of shot `i+1` through the same transition, J/L-Cut audio, and seam SFX
 * pipeline used by full episode export.
 */
export async function renderShotSeamPreview(params: {
  workspace: ProjectWorkspace;
  projectDir: string;
  episodeId: string;
  shotId: string;
}): Promise<ShotSeamPreviewResult> {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
    return { ok: false, message: ff.message || "未检测到 FFmpeg，无法渲染接缝试片。" };
  }
  const { ffmpegPath, ffprobePath } = ff;

  const epShots = params.workspace.shots
    .filter((s) => s.episodeId === params.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const idx = epShots.findIndex((s) => s.id === params.shotId);
  if (idx < 0 || idx >= epShots.length - 1) {
    return { ok: false, message: "当前镜头为最后一镜或不存在，没有可预览的接缝。" };
  }

  const shotA = epShots[idx]!;
  const shotB = epShots[idx + 1]!;
  const takeA = resolvePreviewVisualTake(shotA, params.workspace.takes);
  const takeB = resolvePreviewVisualTake(shotB, params.workspace.takes);
  if (!takeA || !takeB) {
    return { ok: false, message: "接缝两侧镜头均需已有画面版本，才能渲染真实接缝试片。" };
  }

  const winA = resolveShotTrimWindow(shotA);
  const winB = resolveShotTrimWindow(shotB);
  const durA = Number(Math.min(SEAM_HALF_WINDOW_SEC, winA.effectiveDurationSec).toFixed(2));
  const durB = Number(Math.min(SEAM_HALF_WINDOW_SEC, winB.effectiveDurationSec).toFixed(2));
  const sliceA: Shot = {
    ...shotA,
    durationSec: durA,
    trimInSec: Number(Math.max(winA.trimInSec, winA.trimOutSec - durA).toFixed(2)),
    trimOutSec: winA.trimOutSec,
  };
  const sliceB: Shot = {
    ...shotB,
    durationSec: durB,
    trimInSec: winB.trimInSec,
    trimOutSec: Number(Math.min(winB.trimOutSec, winB.trimInSec + durB).toFixed(2)),
  };

  const speechA = resolveEffectiveSpeechTake(shotA, params.workspace.takes, params.workspace.assets).take;
  const speechB = resolveEffectiveSpeechTake(shotB, params.workspace.takes, params.workspace.assets).take;

  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify({
        v: 1,
        aspectRatio: params.workspace.project.aspectRatio,
        a: {
          id: shotA.id,
          take: takeA.mediaSha256 ?? takeA.id,
          speech: speechA?.mediaSha256 ?? speechA?.id ?? null,
          in: sliceA.trimInSec,
          out: sliceA.trimOutSec,
          move: shotA.cameraMove,
          seam: shotA.seamTransitionType ?? "cut",
          seamSec: shotA.seamTransitionSec ?? 0.4,
          jcut: shotA.audioJcutSec ?? 0,
          sfx: shotA.seamSfxType ?? "none",
          sfxDb: shotA.seamSfxVolumeDb ?? -10,
        },
        b: {
          id: shotB.id,
          take: takeB.mediaSha256 ?? takeB.id,
          speech: speechB?.mediaSha256 ?? speechB?.id ?? null,
          in: sliceB.trimInSec,
          out: sliceB.trimOutSec,
          move: shotB.cameraMove,
        },
      }),
    )
    .digest("hex")
    .slice(0, 16);

  const previewDir = path.join(params.projectDir, ".cache", "seam-previews");
  mkdirSync(previewDir, { recursive: true });
  const relPath = `.cache/seam-previews/seam_${cacheKey}.mp4`;
  const absOut = path.join(params.projectDir, relPath);
  const seamTransitions = buildEpisodeSeamTransitions([sliceA, sliceB]);
  const plannedReduction =
    (shotA.seamTransitionType === "dissolve" || shotA.seamTransitionType === "dip_to_black")
      ? Math.min(shotA.seamTransitionSec ?? 0.4, Math.min(durA, durB) * 0.45)
      : 0;
  const estDur = Number(Math.max(0.5, durA + durB - plannedReduction).toFixed(2));
  if (existsSync(absOut)) {
    return {
      ok: true,
      mediaPath: relPath,
      durationSec: estDur,
      message: `已加载缓存的真实接缝试片（${estDur.toFixed(1)}s）`,
    };
  }

  const scratchDir = await mkdtemp(path.join(tmpdir(), "aivora-seam-preview-"));
  try {
    const items = [
      { shot: sliceA, take: takeA, speechTake: speechA },
      { shot: sliceB, take: takeB, speechTake: speechB },
    ];
    const segmentFiles: string[] = [];
    const segmentCacheKeys: string[] = [];
    const segmentDurations = [durA, durB];

    for (let i = 0; i < items.length; i += 1) {
      const it = items[i]!;
      let segKey = `${it.shot.id}_${i}`;
      const seg = await renderShotSegment({
        dir: scratchDir,
        index: i,
        shot: it.shot,
        take: it.take,
        speechTake: it.speechTake,
        projectDir: params.projectDir,
        aspectRatio: params.workspace.project.aspectRatio,
        ffmpegPath,
        ffprobePath,
        onCacheResult: (info) => {
          segKey = info.cacheKey;
        },
      });
      segmentFiles.push(seg);
      segmentCacheKeys.push(segKey);
    }

    const shotWindows = [
      { shotId: sliceA.id, shotIndex: idx + 1, shotTitle: sliceA.title, startSec: 0, endSec: durA },
      { shotId: sliceB.id, shotIndex: idx + 2, shotTitle: sliceB.title, startSec: durA, endSec: Number((durA + durB).toFixed(2)) },
    ];
    const composed = await composeSegmentsWithTransitions({
      scratchDir,
      segmentFiles,
      segmentCacheKeys,
      segmentDurations,
      seamTransitions,
      cacheDir: path.join(params.projectDir, ".cache", "transitions"),
    });
    let totalDur = Number((durA + durB).toFixed(2));
    if (composed.totalReductionSec > 0) {
      realignTimelineAfterTransitions({
        shotWindows,
        cues: [],
        dialogueIntervals: [],
        perSeamReductionSec: composed.perSeamReductionSec,
      });
      totalDur = Math.max(0.4, Number((totalDur - composed.totalReductionSec).toFixed(2)));
    }

    const concatList =
      composed.concatFiles
        .map((file) => `file '${file.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`)
        .join("\n") + "\n";
    await writeFile(path.join(scratchDir, "concat.txt"), concatList, "utf8");
    await runMediaBinary(
      ffmpegPath,
      [...BASE_FFMPEG, "-f", "concat", "-safe", "0", "-i", "concat.txt", "-c", "copy", "stitched.mp4"],
      { cwd: scratchDir },
    );

    let finalFile = "stitched.mp4";
    if (hasEpisodeAudioSeamOverrides([sliceA, sliceB])) {
      const handles = await probeShotAudioHandles({
        items,
        projectDir: params.projectDir,
        ffprobePath,
      });
      finalFile = await applyAudioSeamStaggering({
        scratchDir,
        stitchedVideoFile: "stitched.mp4",
        segmentFiles,
        shotWindows,
        jcutOffsetsSec: [sliceA.audioJcutSec ?? 0, 0],
        seamTypes: [sliceA.seamTransitionType ?? "cut", "cut"],
        sourceAudioHandles: handles,
        totalDurationSec: totalDur,
        ffmpegPath,
        run: (bin, args, opts) => runMediaBinary(bin, args, opts),
      });
    }

    if ((sliceA.seamSfxType ?? "none") !== "none") {
      finalFile = await mixEpisodeBgmAndSeamSfx({
        scratchDir,
        preMasterFile: finalFile,
        workspace: params.workspace,
        projectDir: params.projectDir,
        episodeId: params.episodeId,
        epShots: [sliceA, sliceB],
        shotWindows,
        dialogueIntervals: [],
        totalDurationSec: totalDur,
        ffmpegPath,
        ffprobePath,
        run: (bin, args, opts) => runMediaBinary(bin, args, opts),
      });
    }

    copyFileSync(path.join(scratchDir, finalFile), absOut);
    return {
      ok: true,
      mediaPath: relPath,
      durationSec: totalDur,
      message: `已渲染真实接缝试片（${totalDur.toFixed(1)}s，与成片同管线）`,
    };
  } catch (err) {
    return {
      ok: false,
      message: `接缝试片渲染失败：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
