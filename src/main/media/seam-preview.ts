import { measureJoin } from "./hybrid-join";
import { joinClock, type JoinProbe } from "../../shared/hybrid-join";
import { resolveConfinedMediaPath } from "./media-protocol";
import { mergedOutputSha256 } from "./multi-episode-queue";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { adoptedPair } from "../../shared/seam-evidence";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  resolveEffectiveSpeechTake,
  resolvePreviewVisualTake,
  resolveShotTrimWindow,
  slicePreservedNativeAudioForWindow,
} from "../../shared/media-selection";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { resolveEffectiveColorGrade } from "../../shared/types/v24-cinematics";
import { applyAudioSeamStaggering, probeShotAudioHandles } from "./audio-seam";
import { mixEpisodeBgmAndSeamSfx } from "./bgm-sfx-composer";
import {
  BASE_FFMPEG,
  renderShotSegment,
  resolveSpeechPreservingDurationSec,
} from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { pruneDirectoryCache } from "./media-probe-cache";
import { buildEpisodeSeamTransitions, hasEpisodeAudioSeamOverrides, realignTimelineAfterTransitions } from "./seam-plan";
import { composeSegmentsWithTransitions } from "./transition-composer";

const SEAM_PREVIEW_MAX_FILES = 36;
const SEAM_PREVIEW_MAX_BYTES = 256 * 1024 * 1024; // 256 MiB

export type ShotSeamPreviewResult = {
  ok: boolean;
  mediaPath?: string;
  reviewDigest?: string;
  probe?: JoinProbe;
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
  measure?: boolean;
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

  const epColorGrade =
    params.workspace.episodes.find((e) => e.id === params.episodeId)?.colorGradePreset ?? "none";
  const gradeA = resolveEffectiveColorGrade(epColorGrade, shotA.colorGradePreset);
  const gradeB = resolveEffectiveColorGrade(epColorGrade, shotB.colorGradePreset);

  const speechA = resolveEffectiveSpeechTake(shotA, params.workspace.takes, params.workspace.assets).take;
  const speechB = resolveEffectiveSpeechTake(shotB, params.workspace.takes, params.workspace.assets).take;

  const winA = resolveShotTrimWindow(shotA);
  const winB = resolveShotTrimWindow(shotB);
  const baseSpeechOffsetA = Math.max(0, shotA.speechOffsetSec ?? 0);
  const timingA = await resolveSpeechPreservingDurationSec({
    nominalDurationSec: winA.effectiveDurationSec,
    speechTake: speechA,
    speechOffsetSec: baseSpeechOffsetA,
    speechTrimEndSec: shotA.speechTrimEndSec ?? null,
    dialogueText: shotA.dialogue,
    projectDir: params.projectDir,
    ffprobePath,
  });
  const totalDurA = timingA.renderDurationSec;
  const durA = Number(Math.min(SEAM_HALF_WINDOW_SEC, totalDurA).toFixed(2));
  const durB = Number(Math.min(SEAM_HALF_WINDOW_SEC, winB.effectiveDurationSec).toFixed(2));

  // Align Shot A's standalone speech slice to the EXACT tail timeline window [totalDurA - durA .. totalDurA]
  const tailStartTimelineA = Number(Math.max(0, totalDurA - durA).toFixed(3));
  const tailActiveSecA = Math.max(0, winA.activePlaybackSec - Math.min(tailStartTimelineA, winA.activePlaybackSec));
  const tailFreezeSecA = Number(Math.max(0, durA - tailActiveSecA).toFixed(2));
  const tailSourceDeltaA = Math.max(0.04, Number((tailActiveSecA * winA.playbackRate).toFixed(2)));
  const sliceATrimIn = Number(Math.max(winA.trimInSec, winA.trimOutSec - tailSourceDeltaA).toFixed(2));
  const sliceASpeechOffset = Number((baseSpeechOffsetA + tailStartTimelineA).toFixed(3));
  const sliceASpeechEnd =
    shotA.speechTrimEndSec !== null && shotA.speechTrimEndSec !== undefined
      ? Number(Math.min(shotA.speechTrimEndSec, sliceASpeechOffset + durA).toFixed(3))
      : Number((sliceASpeechOffset + durA).toFixed(3));

  const preservedA =
    shotA.nativeAudioEnabled === false && shotA.preservedNativeAudio
      ? slicePreservedNativeAudioForWindow(shotA.preservedNativeAudio, tailStartTimelineA, durA)
      : null;
  const sliceA: Shot = {
    ...shotA,
    durationSec: Number((winA.trimOutSec - sliceATrimIn).toFixed(2)),
    trimInSec: sliceATrimIn,
    trimOutSec: winA.trimOutSec,
    freezeTailSec: tailFreezeSecA,
    speechOffsetSec: sliceASpeechOffset,
    speechTrimEndSec: sliceASpeechEnd,
    preservedNativeAudio: preservedA,
    actionSfxCues: shotA.actionSfxCues?.flatMap(c => {
      const offsetSec = Number((c.offsetSec - tailStartTimelineA).toFixed(3));
      return offsetSec >= 0 && offsetSec < durA ? [{...c, offsetSec}] : [];
    }),
  };

  // Align Shot B's standalone speech slice to the EXACT head timeline window [0 .. durB]
  const headActiveSecB = Math.min(durB, winB.activePlaybackSec);
  const headFreezeSecB = Number(Math.max(0, durB - headActiveSecB).toFixed(2));
  const headSourceDeltaB = Math.max(0.04, Number((headActiveSecB * winB.playbackRate).toFixed(2)));
  const sliceBTrimOut = Number(Math.min(winB.trimOutSec, winB.trimInSec + headSourceDeltaB).toFixed(2));
  const baseSpeechOffsetB = Math.max(0, shotB.speechOffsetSec ?? 0);
  const sliceBSpeechEnd =
    shotB.speechTrimEndSec !== null && shotB.speechTrimEndSec !== undefined
      ? Number(Math.min(shotB.speechTrimEndSec, baseSpeechOffsetB + durB).toFixed(3))
      : Number((baseSpeechOffsetB + durB).toFixed(3));
  const preservedB =
    shotB.nativeAudioEnabled === false && shotB.preservedNativeAudio
      ? slicePreservedNativeAudioForWindow(shotB.preservedNativeAudio, 0, durB)
      : null;

  const sliceB: Shot = {
    ...shotB,
    durationSec: Number((sliceBTrimOut - winB.trimInSec).toFixed(2)),
    trimInSec: winB.trimInSec,
    trimOutSec: sliceBTrimOut,
    freezeTailSec: headFreezeSecB,
    speechOffsetSec: baseSpeechOffsetB,
    speechTrimEndSec: sliceBSpeechEnd,
    preservedNativeAudio: preservedB,
    actionSfxCues: shotB.actionSfxCues?.filter(c => c.offsetSec >= 0 && c.offsetSec < durB),
  };

  const reviewDigest = adoptedPair(params.workspace, shotA, shotB)?.digest;
  const checkSources = async () => {
    const seen = new Map<string, string>();
    for (const source of [takeA, takeB, speechA, speechB, preservedA, preservedB]) {
      if (!source) continue;
      const file = resolveConfinedMediaPath(params.projectDir, source.mediaPath);
      if (!file || !source.mediaSha256) return false;
      if (!seen.has(file)) seen.set(file, await mergedOutputSha256(file));
      if (source.mediaSha256.toLowerCase() !== seen.get(file)) return false;
    }
    return true;
  };
  const invalid = {ok: false, message: "素材或声音缺少可核实的摘要，或内容已变。请重新核对选版。"};
  if (params.measure && !await checkSources()) return invalid;
  const cacheKey = createHash("sha256")
    .update(
      JSON.stringify({
        v: 7,
        measuring: params.measure === true,
        snapshot: computeEpisodeExportSnapshotDigest(params.workspace, params.episodeId),
        cues: [sliceA.actionSfxCues, sliceB.actionSfxCues],
        reviewDigest,
        aspectRatio: params.workspace.project.aspectRatio,
        a: {
          id: shotA.id,
          take: takeA.mediaSha256 ?? takeA.id,
          speech: speechA?.mediaSha256 ?? speechA?.id ?? null,
          nativeAudio: shotA.nativeAudioEnabled ?? true,
          preservedAudio: preservedA,
          speechIn: sliceA.speechOffsetSec,
          speechOut: sliceA.speechTrimEndSec,
          in: sliceA.trimInSec,
          out: sliceA.trimOutSec,
          rate: winA.playbackRate,
          freeze: sliceA.freezeTailSec,
          fx: shotA.impactFx ?? "none",
          cadence: shotA.frameCadence ?? "native",
          grade: gradeA,
          reframe: shotA.reframe ?? null,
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
          nativeAudio: shotB.nativeAudioEnabled ?? true,
          preservedAudio: preservedB,
          speechIn: sliceB.speechOffsetSec,
          speechOut: sliceB.speechTrimEndSec,
          in: sliceB.trimInSec,
          out: sliceB.trimOutSec,
          rate: winB.playbackRate,
          freeze: sliceB.freezeTailSec,
          fx: shotB.impactFx ?? "none",
          cadence: shotB.frameCadence ?? "native",
          grade: gradeB,
          reframe: shotB.reframe ?? null,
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
  const clock = (reduction?: number) => joinClock(durA, durB, shotA.seamTransitionType ?? "cut",
    shotA.seamTransitionSec ?? .4, reduction);
  const estDur = clock().durationSec;
  if (!params.measure && existsSync(absOut)) {
    return {
      ok: true,
      mediaPath: relPath,
      reviewDigest,
      durationSec: estDur,
      message: `已加载缓存的真实接缝试片（${estDur.toFixed(1)}s）`,
    };
  }

  const scratchDir = await mkdtemp(path.join(tmpdir(), "aivora-seam-preview-"));
  try {
    const items = [
      { shot: sliceA, take: takeA, speechTake: speechA, grade: gradeA, dur: durA },
      { shot: sliceB, take: takeB, speechTake: speechB, grade: gradeB, dur: durB },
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
        overrideDurationSec: it.dur,
        colorGradePreset: it.grade,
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

    if ((sliceA.seamSfxType ?? "none") !== "none" || sliceA.actionSfxCues?.length || sliceB.actionSfxCues?.length) {
      finalFile = await mixEpisodeBgmAndSeamSfx({
        scratchDir,
        preMasterFile: finalFile,
        // A two-shot excerpt does not start at episode time zero. Never
        // replay the opening bars of the episode under a later cut.
        workspace: { ...params.workspace, project: { ...params.workspace.project, bgmAssetId: null },
          episodes: params.workspace.episodes.map(ep => ({ ...ep, bgmCues: [], ambiencePreset: "none" as const })) },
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

    const probe = params.measure ? await measureJoin(ffmpegPath, path.join(scratchDir, finalFile),
      clock(composed.totalReductionSec), sliceA, sliceB, params.workspace.project.aspectRatio === "9:16") : undefined;
    if (params.measure && !await checkSources()) return invalid;
    copyFileSync(path.join(scratchDir, finalFile), absOut);
    pruneDirectoryCache(previewDir, {
      maxFiles: SEAM_PREVIEW_MAX_FILES,
      maxBytes: SEAM_PREVIEW_MAX_BYTES,
      protectPaths: new Set([absOut]),
    });
    return {
      ok: true,
      mediaPath: relPath,
      reviewDigest,
      durationSec: totalDur, probe,
      message: `已渲染真实接缝试片（${totalDur.toFixed(1)}s，字幕和完整混音请另查整场导出）`,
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
