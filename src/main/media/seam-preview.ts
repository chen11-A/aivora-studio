import { measureJoin } from "./hybrid-join";
import { joinClock, type JoinClock, type JoinProbe } from "../../shared/hybrid-join";
import { resolveConfinedMediaPath } from "./media-protocol";
import { mergedOutputSha256 } from "./multi-episode-queue";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { adoptedPair } from "../../shared/seam-evidence";
import { createHash, randomUUID } from "node:crypto";
import { constants, copyFileSync, mkdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProjectWorkspace, Take } from "../../shared/types/domain";
import { isVideoMediaPath } from "../../shared/media-selection";
import { hasDynamicPostMotion } from "../../shared/motion-review";
import { readShotMotionReviewFromProjectDir } from "../storage/motion-review-store";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { resolveEffectiveAudioDurationSec, resolveEffectiveVideoDurationSec } from "./stream-duration";
import { applyAudioSeamStaggering, probeShotAudioHandles } from "./audio-seam";
import { mixEpisodeBgmAndSeamSfx } from "./bgm-sfx-composer";
import { AUDIO_ENC, BASE_FFMPEG, VIDEO_ENC, probeMedia, renderShotSegment } from "./export-segment";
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

// An existing path alone does not prove that the file is the preview we rendered.
// A new process regenerates the clip before offering review evidence.
type PreviewReceipt = { mediaPath: string; sha256: string; clock: JoinClock };
const receipts = new Map<string, PreviewReceipt>();

type Source = Pick<Take, "mediaPath" | "mediaSha256">;

async function inspectSources(projectDir: string, sources: Array<Source | null | undefined>) {
  const hashes = new Map<string, string>();
  let verified = true;
  for (const source of sources) {
    if (!source) continue;
    if (!hashes.has(source.mediaPath)) {
      const file = resolveConfinedMediaPath(projectDir, source.mediaPath);
      hashes.set(source.mediaPath, file ? await mergedOutputSha256(file).catch(() => "") : "");
    }
    const actual = hashes.get(source.mediaPath);
    if (!actual || actual !== source.mediaSha256?.toLowerCase()) verified = false;
  }
  // When ordinary playback is still possible, don't reuse a segment cached under the old hash.
  // Only change the transient render inputs. The stored source remains the authority for review.
  function forPlayback<T extends Source>(source: T): T {
    const hash = hashes.get(source.mediaPath);
    return hash && hash !== source.mediaSha256 ? { ...source, mediaSha256: hash } : source;
  }
  return { verified, forPlayback };
}

async function matchesWindow(file: string, ffprobePath: string, expected: number) {
  const info = await probeMedia(file, ffprobePath).catch(() => null);
  if (!info?.streams?.some(s => s.codec_type === "video") || !info.streams.some(s => s.codec_type === "audio")) return false;
  return [resolveEffectiveVideoDurationSec(info), resolveEffectiveAudioDurationSec(info)]
    .every(duration => duration !== null && Math.abs(duration - expected) <= .08);
}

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
  // Keep the original motion, cadence, freeze, speech extension and audio offsets.
  // The composer supplies the actual overlap after probing the rendered segments.
  const plan = await buildFinalizedEpisodeTimelinePlan({
    workspace: { ...params.workspace, shots: [shotA, shotB] },
    projectDir: params.projectDir, episodeId: params.episodeId, ffprobePath, seamTransitions: {},
  });
  const a = plan.shots[0]!, b = plan.shots[1]!;
  const takeA = a.previewTake, takeB = b.previewTake;
  if (!takeA || !takeB) {
    return { ok: false, message: "接缝两侧镜头均需已有画面版本，才能渲染真实接缝试片。" };
  }
  const durA = a.renderDurationSec, durB = b.renderDurationSec;
  const windowA = Math.min(SEAM_HALF_WINDOW_SEC, durA);
  const windowB = Math.min(SEAM_HALF_WINDOW_SEC, durB);
  const sources = [takeA, takeB, a.speechTake, b.speechTake,
    shotA.nativeAudioEnabled === false ? shotA.preservedNativeAudio : null,
    shotB.nativeAudioEnabled === false ? shotB.preservedNativeAudio : null];
  const inspected = await inspectSources(params.projectDir, sources);
  const invalid = { ok: false, message: "素材或声音缺少可核实的摘要，或内容已变。请重新核对选版。" };
  if (params.measure && !inspected.verified) return invalid;
  const digest = adoptedPair(params.workspace, shotA, shotB)?.digest;
  const motionReviews = () => [shotA, shotB].map(shot => hasDynamicPostMotion(shot)
    ? readShotMotionReviewFromProjectDir(params.projectDir, shot.id) : null);
  const motion = JSON.stringify(motionReviews());
  const cacheKey = createHash("sha256").update(JSON.stringify({
    v: 8, projectDir: params.projectDir, aspectRatio: params.workspace.project.aspectRatio,
    snapshot: computeEpisodeExportSnapshotDigest(params.workspace, params.episodeId),
    shots: plan.shots, digest, motion,
  })).digest("hex");

  const previewDir = path.join(params.projectDir, ".cache", "seam-previews");
  mkdirSync(previewDir, { recursive: true });
  const seamTransitions = buildEpisodeSeamTransitions([shotA, shotB]);

  async function finish(receipt: PreviewReceipt, cached: boolean, segmentsOk: boolean): Promise<ShotSeamPreviewResult> {
    const { mediaPath, sha256, clock } = receipt;
    const file = resolveConfinedMediaPath(params.projectDir, mediaPath);
    if (!file) return { ok: false, message: "试片文件已失效，请重新预览。" };
    const timingOk = segmentsOk && await matchesWindow(file, ffprobePath, clock.durationSec);
    const probe = params.measure && timingOk ? await measureJoin(ffmpegPath, file, clock,
      shotA, shotB, params.workspace.project.aspectRatio === "9:16") : undefined;
    const verified = inspected.verified && (await inspectSources(params.projectDir, sources)).verified;
    if (params.measure && !verified) return invalid;
    if (motion !== JSON.stringify(motionReviews()) || await mergedOutputSha256(file).catch(() => "") !== sha256) {
      return { ok: false, message: "试片或运动授权已变化，请重新预览。" };
    }
    const reviewable = verified && timingOk && (!params.measure || !!probe);
    if (!cached && verified && timingOk) {
      if (receipts.size >= SEAM_PREVIEW_MAX_FILES) receipts.delete(receipts.keys().next().value!);
      receipts.set(cacheKey, receipt);
    }
    return {
      ok: true, mediaPath, probe, reviewDigest: reviewable ? digest : undefined, durationSec: clock.durationSec,
      message: !verified ? "普通预览。素材或声音摘要未核实，不能确认通过。"
        : !reviewable ? "普通预览。接缝时长或取样未核实，不能确认通过。"
        : `已${cached ? "加载" : "渲染"}接缝试片（${clock.durationSec.toFixed(1)}s，字幕和完整混音请另查整场导出）`,
    };
  }

  const cached = inspected.verified && receipts.get(cacheKey);
  if (cached) {
    const file = resolveConfinedMediaPath(params.projectDir, cached.mediaPath);
    if (file && await mergedOutputSha256(file).catch(() => "") === cached.sha256) return finish(cached, true, true);
    receipts.delete(cacheKey);
  }

  const scratchDir = await mkdtemp(path.join(tmpdir(), "aivora-seam-preview-"));
  try {
    const items = plan.shots.map(({ shot, previewTake, speechTake, effectiveColorGrade, renderDurationSec }) => ({
      shot: shot.preservedNativeAudio && shot.nativeAudioEnabled === false
        ? { ...shot, preservedNativeAudio: inspected.forPlayback(shot.preservedNativeAudio) } : shot,
      // Keep the original motion authorization check on the adopted source.
      take: hasDynamicPostMotion(shot) && isVideoMediaPath(previewTake!.mediaPath)
        ? previewTake! : inspected.forPlayback(previewTake!),
      speechTake: speechTake ? inspected.forPlayback(speechTake) : null,
      grade: effectiveColorGrade, dur: renderDurationSec,
    }));
    const segmentFiles: string[] = [];
    const segmentCacheKeys: string[] = [];
    const segmentDurations = [durA, durB];
    let segmentsOk = true;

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
      // Cropping a long pair to the requested length can conceal a shifted cut.
      if (!await matchesWindow(path.join(scratchDir, seg), ffprobePath, it.dur)) segmentsOk = false;
      segmentFiles.push(seg);
      segmentCacheKeys.push(segKey);
    }

    const shotWindows = plan.shotWindows.map(w => ({ ...w, shotIndex: idx + w.shotIndex }));
    const composed = await composeSegmentsWithTransitions({
      scratchDir,
      segmentFiles,
      segmentCacheKeys,
      segmentDurations,
      seamTransitions,
      cacheDir: path.join(params.projectDir, ".cache", "transitions"),
    });
    let totalDur = plan.rawTotalDurationSec;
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
    if (hasEpisodeAudioSeamOverrides([shotA, shotB])) {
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
        jcutOffsetsSec: [shotA.audioJcutSec ?? 0, 0],
        seamTypes: [shotA.seamTransitionType ?? "cut", "cut"],
        sourceAudioHandles: handles,
        totalDurationSec: totalDur,
        ffmpegPath,
        run: (bin, args, opts) => runMediaBinary(bin, args, opts),
      });
    }

    if ((shotA.seamSfxType ?? "none") !== "none" || shotA.actionSfxCues?.length || shotB.actionSfxCues?.length) {
      finalFile = await mixEpisodeBgmAndSeamSfx({
        scratchDir,
        preMasterFile: finalFile,
        // A two-shot excerpt does not start at episode time zero. Never
        // replay the opening bars of the episode under a later cut.
        workspace: { ...params.workspace, project: { ...params.workspace.project, bgmAssetId: null },
          episodes: params.workspace.episodes.map(ep => ({ ...ep, bgmCues: [], ambiencePreset: "none" as const })) },
        projectDir: params.projectDir,
        episodeId: params.episodeId,
        epShots: [shotA, shotB],
        shotWindows,
        dialogueIntervals: [],
        totalDurationSec: totalDur,
        ffmpegPath,
        ffprobePath,
        run: (bin, args, opts) => runMediaBinary(bin, args, opts),
      });
    }

    // Crop both tracks only after the full pair, J/L handles and action cues have been mixed.
    // A tail consisting entirely of freeze frames must never become a new 0.5s source clip.
    const clock = joinClock(windowA, windowB, shotA.seamTransitionType ?? "cut",
      shotA.seamTransitionSec ?? .4, composed.totalReductionSec);
    if (durA > windowA || durB > windowB) {
      await runMediaBinary(ffmpegPath, [
        ...BASE_FFMPEG, "-i", finalFile, "-ss", (durA - windowA).toFixed(3), "-t", clock.durationSec.toFixed(3),
        "-map", "0:v:0", "-map", "0:a:0", ...VIDEO_ENC, ...AUDIO_ENC, "window.mp4",
      ], { cwd: scratchDir });
      finalFile = "window.mp4";
    }
    const rendered = path.join(scratchDir, finalFile);
    const sha256 = await mergedOutputSha256(rendered);
    const mediaPath = `.cache/seam-previews/seam_${randomUUID()}.mp4`;
    const absOut = path.join(params.projectDir, mediaPath);
    copyFileSync(rendered, absOut, constants.COPYFILE_EXCL);
    pruneDirectoryCache(previewDir, {
      maxFiles: SEAM_PREVIEW_MAX_FILES,
      maxBytes: SEAM_PREVIEW_MAX_BYTES,
      protectPaths: new Set([absOut]),
    });
    return await finish({ mediaPath, sha256, clock }, false, segmentsOk);
  } catch (err) {
    return {
      ok: false,
      message: `接缝试片渲染失败：${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
