import { effectiveEpisodeSubtitleCues } from "../../shared/episode-subtitle-track";
import { validateEpisodeSourceCoverage } from "./source-coverage";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExportEpisodeResult, ExportMode, ExportProgressEvent } from "../../shared/ipc-contract";
import {
  isSvgPlaceholderPath,
  resolveActiveVisualTake,
  resolveEffectiveSpeechTake,
  resolvePreviewVisualTake,
} from "../../shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { ProjectStore } from "../storage/project-store";
import {
  ExclusivePublishError,
  publishFileExclusively,
  type ExclusivePublishFsOps,
} from "../storage/exclusive-file-staging";
import { measureAndRepairMasterAudio } from "./audio-contract";
import { buildAudioNormalizationFilter } from "./audio-normalize";
import { mixEpisodeBgmAndSeamSfx, resolveIntentionalSilenceIntervals } from "./bgm-sfx-composer";
import { runEpisodeContentAndSubtitleQc, type ContentQcReport } from "./content-qc";
import { beginDeliveryPublishJournal, hasEpisodeReviewSignOff, markDeliveryAborted, markDeliveryPublished, releaseActiveDeliveryJournalId, sha256FileHex } from "./delivery-journal";
import { buildFinalizedEpisodeTimelinePlan, buildShotDialogueDuckIntervals, buildShotSubtitleCues, resolveEpisodeSubtitleTrackCues, shiftIntervalsByShotReductions } from "./episode-timeline-plan";
import { buildExportTempPrefix, markExportScratchDirOwner, unregisterActiveExportScratchDir } from "./export-guard";
import { buildFailedQcReport, buildSkippedQcReport, resolveExportResultMessage, runPostExportQc, type ShotTimelineWindow } from "./export-qc";
import { AUDIO_ENC, BASE_FFMPEG, probeMedia, renderShotSegment } from "./export-segment";
import { MediaProcessAbortedError, probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { type HardwareEncoderPreference } from "../../shared/types/v24-cinematics";
import { buildAssFilterArg, resolveBundledFontInfo } from "./font-locator";
import { resolvePreferredVideoEncoder, runWithVideoEncoderFallback } from "./hw-encoder";
import { applyAudioSeamStaggering, probeShotAudioHandles } from "./audio-seam";
import { mapWithConcurrency, resolveSegmentRenderConcurrency } from "./parallel-map";
import { hasEpisodeAudioSeamOverrides, realignTimelineAfterTransitions } from "./seam-plan";
import { resolveEffectiveAudioDurationSec, resolveEffectiveVideoDurationSec } from "./stream-duration";
import { buildEpisodeOverlayAssEvents } from "./overlay-ass";
import { generateSubtitles } from "./subtitles";
import { composeSegmentsWithTransitions, type SeamTransitionSpec } from "./transition-composer";
import { applyV3ExportPostPass } from "./export-v3-post";
import { exportVisualReviewProblem } from "./export-visual-review-gate";
import { addFrameJumpCandidates } from "./frame-jump-scan";
import { validateNativeDialogueSources } from "./native-dialogue-gate";
import { assertFinalDialogueAudio } from "./final-dialogue-audio";
import { readProjectExportOptionsInDb } from "../storage/project-export-options";

export async function exportEpisodeToMp4(params: {
  workspace: ProjectWorkspace;
  projectDir: string;
  episodeId: string;
  outputPath: string;
  runQc?: boolean;
  /** Internal comparison previews only; never suppress subtitles in formal delivery. */
  suppressPreviewSubtitles?: boolean;
  exportMode?: ExportMode;
  encoderPreference?: HardwareEncoderPreference;
  aigcLabeling?: boolean; aigcLabelText?: string; autoRoomTone?: boolean;
  humanSignedOff?: boolean;
  requireHumanSignOff?: boolean;
  requireTimedVisualReview?: boolean;
  projects?: ProjectStore;
  seamTransitions?: Record<number, SeamTransitionSpec>;
  onSegmentCacheResult?: (info: { shotId: string; cacheKey: string; cached: boolean }) => void;
  fsOps?: Partial<ExclusivePublishFsOps>;
  onAfterPublishBeforeJournalCommit?: (publishedPath: string) => void;
  onProgress?: (event: ExportProgressEvent) => void;
  signal?: AbortSignal;
}): Promise<ExportEpisodeResult> {
  const signal = params.signal;
  const emit = (percent: number, stage: string, detail: string) => {
    params.onProgress?.({ percent, stage, detail });
  };
  const assertNotAborted = () => {
    if (signal?.aborted) throw new MediaProcessAbortedError();
  };
  const runStep = (bin: string, args: string[], opts?: { cwd?: string }) =>
    runMediaBinary(bin, args, { ...opts, signal });

  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
    return { ok: false, message: ff.message };
  }
  const { ffmpegPath, ffprobePath } = ff;

  const epShots = params.workspace.shots
    .filter((s) => s.episodeId === params.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  if (epShots.length === 0) {
    return { ok: false, message: "当前分集没有任何镜头，无法导出。" };
  }

  const shotSelections = epShots.map((shot) => {
    const confirmedTake = resolveActiveVisualTake(shot, params.workspace.takes);
    const previewTake = confirmedTake ?? resolvePreviewVisualTake(shot, params.workspace.takes);
    const effectiveSpeech = resolveEffectiveSpeechTake(shot, params.workspace.takes, params.workspace.assets);
    return { shot, confirmedTake, previewTake, speechTake: effectiveSpeech.take };
  });
  const missingAnyVisual = shotSelections.filter((item) => !item.previewTake);
  if (missingAnyVisual.length > 0) {
    return {
      ok: false,
      message: `镜头「${missingAnyVisual[0]!.shot.title}」缺少可用画面版本，请先回到分镜页选定或导入素材。`,
    };
  }
  const unconfirmedShots = shotSelections.filter((item) => !item.confirmedTake);
  const placeholderShots = shotSelections.filter((item) => isSvgPlaceholderPath(item.previewTake?.mediaPath));
  const effectiveMode: ExportMode =
    params.exportMode ?? (placeholderShots.length > 0 || unconfirmedShots.length > 0 ? "preview" : "formal");

  if (effectiveMode === "formal" && unconfirmedShots.length > 0) {
    return {
      ok: false,
      exportMode: "formal",
      message: `包含 ${unconfirmedShots.length} 个尚未选定正式画面的镜头（如「${unconfirmedShots[0]!.shot.title}」），正式交付不会自动替选候选素材；请回分镜页点击采用或改选「导出试片」。`,
    };
  }

  const resolvedShots = shotSelections.map((item) => ({
    shot: item.shot,
    take: effectiveMode === "formal" ? item.confirmedTake : item.previewTake,
    speechTake: item.speechTake,
  }));
  const coverageProblem = await validateEpisodeSourceCoverage({
    workspace: params.workspace,
    projectDir: params.projectDir,
    episodeId: params.episodeId,
    ffprobePath,
    takes: resolvedShots,
  });
  if (coverageProblem) return { ok: false, exportMode: effectiveMode, message: coverageProblem };

  const timedReviewProblem = params.projects
    ? params.projects.withProjectDb(params.workspace.project.id, (db) =>
        exportVisualReviewProblem(params.workspace, params.projectDir, params.episodeId, {
          db,
          requireExplicitTimedReviews: Boolean(params.requireTimedVisualReview),
        }),
      )
    : exportVisualReviewProblem(params.workspace, params.projectDir, params.episodeId, {
        requireExplicitTimedReviews: Boolean(params.requireTimedVisualReview),
      });
  if (timedReviewProblem) return { ok: false, exportMode: effectiveMode, message: timedReviewProblem };

  const snapshotDigest = computeEpisodeExportSnapshotDigest(params.workspace, params.episodeId);
  const persistedSignedOff = Boolean(
    params.projects &&
      params.projects.withProjectDb(params.workspace.project.id, (db) =>
        hasEpisodeReviewSignOff(db, params.episodeId, snapshotDigest),
      ),
  );
  const contentQc: ContentQcReport = runEpisodeContentAndSubtitleQc({
    workspace: params.workspace,
    episodeId: params.episodeId,
    humanSignedOff: params.projects ? persistedSignedOff : params.humanSignedOff,
  });

  if (effectiveMode === "formal" && placeholderShots.length > 0) {
    return {
      ok: false,
      exportMode: "formal",
      snapshotDigest,
      message: `包含 ${placeholderShots.length} 个占位画板镜头（如「${placeholderShots[0]!.shot.title}」），不可作为正式成片交付；请补齐真实画面素材或改选「导出试片」。`,
    };
  }

  if (effectiveMode === "formal" && contentQc.errorCount > 0) {
    const firstErr = contentQc.issues.find((i) => i.severity === "error");
    const errDetail = firstErr
      ? firstErr.shotIndex > 0
        ? `第 ${firstErr.shotIndex} 镜「${firstErr.shotTitle}」${firstErr.message}`
        : `${firstErr.shotTitle}：${firstErr.message}`
      : contentQc.summary;
    return {
      ok: false,
      exportMode: "formal",
      snapshotDigest,
      message: `正式交付内容质检未通过（共 ${contentQc.errorCount} 项阻塞错误，未写入最终成片）：${errDetail}`,
    };
  }

  if (effectiveMode === "formal") {
    const failure = await validateNativeDialogueSources({
      shots: resolvedShots,
      projectDir: params.projectDir,
      ffmpegPath,
      ffprobePath,
      signal,
    });
    if (failure) return { ok: false, exportMode: "formal", message: failure };
  }

  // Main-process formal delivery gate: enforce persisted same-snapshot human sign-off by default whenever projects is present.
  if (effectiveMode === "formal" && params.projects && params.requireHumanSignOff !== false && !persistedSignedOff) {
    return {
      ok: false,
      exportMode: "formal",
      snapshotDigest,
      message: "正式交付前须先完成当前版本的人工审片确认（修改剧本/剪点/台词/素材后须重新确认）；可先导出试片。",
    };
  }

  if (!params.fsOps && existsSync(path.resolve(params.outputPath))) {
    return {
      ok: false,
      targetAlreadyExists: true,
      exportMode: effectiveMode,
      message: `目标文件已存在（${path.basename(params.outputPath)}），为防覆盖已有成片已拒绝写入，请另选新文件名保存。`,
    };
  }

  const scratchDir = await mkdtemp(path.join(tmpdir(), buildExportTempPrefix()));
  markExportScratchDirOwner(scratchDir);
  let publishedPath: string | null = null;
  let publishedDurationSec = 0;
  let publishedWidth: number | undefined;
  let publishedHeight: number | undefined;
  let publishedLoudnessApplied = false;
  let publishedQcReport: ExportEpisodeResult["qcReport"] | undefined;
  let activeJournalId: string | null = null;

  try {
    assertNotAborted();
    const resolvedEnc = await resolvePreferredVideoEncoder(ffmpegPath, params.encoderPreference ?? "auto");
    let encoderUsed: string = resolvedEnc.encoderId;
    const plan = await buildFinalizedEpisodeTimelinePlan({
      workspace: params.workspace,
      projectDir: params.projectDir,
      episodeId: params.episodeId,
      ffprobePath,
      seamTransitions: params.seamTransitions,
      signal,
    });
    emit(5, "准备导出", `共 ${plan.shots.length} 个镜头，编码器：${resolvedEnc.label}…`);

    let completedSegments = 0;
    const workerConcurrency = resolvedEnc.encoderId === "libx264" ? resolveSegmentRenderConcurrency() : 2;
    const rendered = await mapWithConcurrency(
      plan.shots,
      workerConcurrency,
      async (planned, i) => {
        assertNotAborted();
        const take = effectiveMode === "formal" ? planned.confirmedTake! : planned.previewTake!;
        let segCacheKey = `${planned.shot.id}_${i}`;
        const seg = await renderShotSegment({
          dir: scratchDir, index: i, shot: planned.shot, take, speechTake: planned.speechTake,
          projectDir: params.projectDir, aspectRatio: params.workspace.project.aspectRatio,
          ffmpegPath, ffprobePath, overrideDurationSec: planned.renderDurationSec,
          colorGradePreset: planned.effectiveColorGrade, encoderId: resolvedEnc.encoderId,
          onCacheResult: (info) => {
            segCacheKey = info.cacheKey;
            params.onSegmentCacheResult?.({ shotId: planned.shot.id, ...info });
          },
          signal,
        });
        completedSegments += 1;
        const pct = 10 + Math.round((completedSegments / plan.shots.length) * 45);
        emit(pct, "合成镜头", `已完成 ${completedSegments}/${plan.shots.length} 镜：${planned.shot.title}`);
        return { planned, seg, segCacheKey };
      },
      signal,
    );

    const segmentFiles: string[] = [];
    const segmentCacheKeys: string[] = [];
    const segmentDurations: number[] = [];
    const shotWindows: ShotTimelineWindow[] = [];
    const cues: Array<{ shotId: string; start: number; end: number; speaker: string; text: string }> = [];
    const dialogueIntervals: Array<{ shotId?: string; start: number; end: number }> = [];
    const taggedFreezeIntervals: Array<{ shotId: string; start: number; end: number }> = [];

    for (const { planned, seg, segCacheKey } of rendered) {
      segmentFiles.push(seg);
      segmentCacheKeys.push(segCacheKey);
      segmentDurations.push(planned.renderDurationSec);
      shotWindows.push({
        shotId: planned.shot.id, shotIndex: planned.index, shotTitle: planned.shot.title,
        startSec: planned.rawStartSec, endSec: planned.rawEndSec,
      });
      if (planned.win.freezeTailSec > 0.05) {
        taggedFreezeIntervals.push({
          shotId: planned.shot.id,
          start: Number((planned.rawStartSec + planned.win.activePlaybackSec).toFixed(3)),
          end: Number((planned.rawStartSec + planned.win.effectiveDurationSec).toFixed(3)),
        });
      }
      cues.push(...buildShotSubtitleCues(planned.shot, planned.rawStartSec, planned.rawEndSec, planned.speechTake));
      dialogueIntervals.push(
        ...buildShotDialogueDuckIntervals(planned.shot, planned.rawStartSec, planned.rawEndSec, planned.spokenDurationSec),
      );
    }

    assertNotAborted();
    const composed = await composeSegmentsWithTransitions({
      scratchDir, segmentFiles, segmentCacheKeys, segmentDurations,
      seamTransitions: plan.seamTransitions, cacheDir: path.join(params.projectDir, ".cache", "transitions"), signal,
    });
    const exemptBlackIntervals = composed.exemptBlackIntervals;
    const exemptFreezeIntervals = shiftIntervalsByShotReductions(
      taggedFreezeIntervals,
      shotWindows,
      composed.perSeamReductionSec,
    );
    let cursorSec = plan.rawTotalDurationSec;
    if (composed.totalReductionSec > 0) {
      realignTimelineAfterTransitions({ shotWindows, cues, dialogueIntervals, perSeamReductionSec: composed.perSeamReductionSec });
      cursorSec = Math.max(0.2, Number((cursorSec - composed.totalReductionSec).toFixed(2)));
    }
    const epSubCues = resolveEpisodeSubtitleTrackCues(
      { subtitleCues: effectiveEpisodeSubtitleCues(params.workspace, params.episodeId) },
      cursorSec,
    );
    const activeExportCues = epSubCues.length > 0 ? epSubCues : cues;
    if (epSubCues.length > 0) dialogueIntervals.push(...epSubCues.map((c) => ({ start: c.start, end: c.end })));
    const concatList = composed.concatFiles.map((file) => `file '${file.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`).join("\n") + "\n";
    await writeFile(path.join(scratchDir, "concat.txt"), concatList, "utf8");
    emit(60, "拼接时间轴", "正在拼接所有镜头与音轨…");
    await runStep(ffmpegPath, [...BASE_FFMPEG, "-f", "concat", "-safe", "0", "-i", "concat.txt", "-c", "copy", "stitched.mp4"], { cwd: scratchDir });

    assertNotAborted();
    let preMasterFile = "stitched.mp4";
    if (hasEpisodeAudioSeamOverrides(epShots)) {
      emit(65, "音画错峰衔接", "正在混合 J/L-Cut 与接缝平滑音轨…");
      const sourceAudioHandles = await probeShotAudioHandles({ items: resolvedShots, projectDir: params.projectDir, ffprobePath, signal });
      preMasterFile = await applyAudioSeamStaggering({
        scratchDir, stitchedVideoFile: "stitched.mp4", segmentFiles, shotWindows,
        jcutOffsetsSec: epShots.map((s) => s.audioJcutSec ?? 0),
        seamTypes: epShots.map((s) => s.seamTransitionType ?? "cut"),
        sourceAudioHandles, totalDurationSec: cursorSec, ffmpegPath, run: runStep,
      });
    }
    preMasterFile = await mixEpisodeBgmAndSeamSfx({
      workspace: params.workspace, projectDir: params.projectDir, episodeId: params.episodeId,
      epShots, shotWindows, dialogueIntervals, scratchDir, preMasterFile, totalDurationSec: cursorSec,
      ffmpegPath, ffprobePath, run: runStep, signal, emit,
    });

    assertNotAborted();
    const fontInfo = resolveBundledFontInfo();
    const overlayEvents = buildEpisodeOverlayAssEvents({
      epShots, shotWindows, aspectRatio: params.workspace.project.aspectRatio, fontFamily: fontInfo.fontFamily,
    });
    const subs = generateSubtitles(
      effectiveMode === "preview" && params.suppressPreviewSubtitles ? [] : activeExportCues,
      {
        aspectRatio: params.workspace.project.aspectRatio,
        style: params.workspace.project.subtitleStyle,
        fontFamily: fontInfo.fontFamily,
        extraAssEvents: overlayEvents,
      },
    );
    const hasVisualAss = subs.hasAssEvents;
    if (hasVisualAss) await writeFile(path.join(scratchDir, "captions.ass"), subs.ass, "utf8");

    let audioFilter = "anull";
    let loudnessApplied = false;
    if (params.workspace.project.loudnessNormalize) {
      emit(80, "响度校准", "正在进行两遍 -16 LUFS 响度测量…");
      const norm = await buildAudioNormalizationFilter(path.join(scratchDir, preMasterFile), ffmpegPath, runStep);
      audioFilter = norm.filter;
      loudnessApplied = norm.applicable;
    }

    audioFilter += `,atrim=duration=${cursorSec},asetpts=N/SR/TB`;
    assertNotAborted();
    emit(88, "封装备片", "正在烧录字幕、2D 包装层并封装 faststart MP4…");
    if (hasVisualAss) {
      const encRes = await runWithVideoEncoderFallback({
        ffmpegPath,
        encoderId: resolvedEnc.encoderId,
        cwd: scratchDir,
        run: runStep,
        buildArgs: (vArgs) => [
          ...BASE_FFMPEG, "-i", preMasterFile, "-vf", buildAssFilterArg("captions.ass"),
          ...vArgs, "-af", audioFilter, ...AUDIO_ENC, "-t", String(cursorSec), "-movflags", "+faststart", "master.mp4",
        ],
      });
      encoderUsed = encRes.encoderUsed;
    } else {
      await runStep(ffmpegPath, [
        ...BASE_FFMPEG, "-i", preMasterFile, "-c:v", "copy", "-af", audioFilter, ...AUDIO_ENC, "-t", String(cursorSec), "-movflags", "+faststart", "master.mp4",
      ], { cwd: scratchDir });
    }

    assertNotAborted();
    const masterAbs = path.join(scratchDir, "master.mp4");
    if (loudnessApplied) {
      const repairRes = await measureAndRepairMasterAudio({ masterMp4Path: masterAbs, ffmpegPath, run: runStep, maxAttempts: 3 });
      if (repairRes.status === "failed") throw new Error(repairRes.message);
      if (repairRes.status === "not_applicable") loudnessApplied = false;
    }
    let effectiveAigcLabelText = params.aigcLabelText;
    if (params.aigcLabeling && !effectiveAigcLabelText && params.projects) {
      try {
        effectiveAigcLabelText = params.projects.withProjectDb(params.workspace.project.id, (db) =>
          readProjectExportOptionsInDb(db, params.workspace.project.id).options.aigcLabelText,
        );
      } catch {
        // Fallback to default AIGC label text if project options row is absent
      }
    }
    const v3Post = await applyV3ExportPostPass({
      scratchDir, masterFile: "master.mp4", totalDurationSec: cursorSec,
      sceneText: epShots.map((s) => s.title + s.visualPrompt).join(" "), ffmpegPath,
      encoderId: resolvedEnc.encoderId, run: runStep, burnAigcWatermark: params.aigcLabeling,
      aigcLabelText: effectiveAigcLabelText, embedAigcMetadata: params.aigcLabeling, autoRoomTone: params.autoRoomTone,
    });
    if (v3Post.encoderUsed) encoderUsed = v3Post.encoderUsed;
    if (v3Post.roomTonePreset && loudnessApplied) {
      const reRepair = await measureAndRepairMasterAudio({ masterMp4Path: masterAbs, ffmpegPath, run: runStep, maxAttempts: 2 });
      if (reRepair.status === "failed") throw new Error(reRepair.message);
    }

    assertNotAborted();
    emit(95, "成片质检", "正在用 ffprobe 校验音视频流、画幅与分轨时长…");
    const probed = await probeMedia(masterAbs, ffprobePath, signal);
    const vStream = probed.streams?.find((s) => s.codec_type === "video");
    const aStream = probed.streams?.find((s) => s.codec_type === "audio");
    if (!vStream || !aStream) {
      throw new Error("导出成片质检未通过：缺少视频轨或音频轨");
    }
    const actualDuration = Number(probed.format?.duration ?? 0);
    if (effectiveMode === "formal") await assertFinalDialogueAudio({ ffmpegPath, mediaPath: masterAbs, durationSec: actualDuration, shots: epShots, windows: shotWindows, signal });
    const videoTrackDur = resolveEffectiveVideoDurationSec(probed) ?? 0;
    const audioTrackDur = resolveEffectiveAudioDurationSec(probed) ?? 0;
    if (
      !Number.isFinite(actualDuration) ||
      Math.abs(actualDuration - cursorSec) > 0.6 ||
      Math.abs(videoTrackDur - cursorSec) > 0.6 ||
      Math.abs(audioTrackDur - cursorSec) > 0.6
    ) {
      throw new Error(
        `导出成片分轨时长质检未通过：预期 ${cursorSec.toFixed(1)}s，实际画面轨 ${videoTrackDur.toFixed(2)}s / 音轨 ${audioTrackDur.toFixed(2)}s / 容器 ${actualDuration.toFixed(2)}s，已拦截发布。`,
      );
    }

    // Main-process formal delivery gate: NEVER allow `runQc: false` to bypass technical QC in formal mode.
    const mustRunTechQc = effectiveMode === "formal" ? true : params.runQc !== false;
    let qcReport: NonNullable<ExportEpisodeResult["qcReport"]>;
    if (!mustRunTechQc) {
      qcReport = { ...buildSkippedQcReport(actualDuration), snapshotDigest };
    } else {
      assertNotAborted();
      emit(96, "发布前质检", "正在对暂存成片扫描黑屏、静帧、无声与 -16 LUFS 峰值…");
      try {
        const exemptSilenceIntervals = resolveIntentionalSilenceIntervals({
          workspace: params.workspace, episodeId: params.episodeId, epShotCount: epShots.length, shotWindows,
        });
        const scanned = await runPostExportQc({
          mp4Path: masterAbs, ffmpegPath, durationSec: actualDuration, hasAudioStream: Boolean(aStream),
          shotWindows, dialogueIntervals, exemptBlackIntervals, exemptFreezeIntervals, exemptSilenceIntervals, loudnessNormalized: loudnessApplied, signal,
        });
        const scannedWithFrameJumps = await addFrameJumpCandidates({
          report: scanned,
          ffmpegPath,
          mediaPath: masterAbs,
          durationSec: actualDuration,
          windows: shotWindows,
          signal,
        });
        qcReport = { ...scannedWithFrameJumps, snapshotDigest };
      } catch (qcErr) {
        if (qcErr instanceof MediaProcessAbortedError || signal?.aborted) throw new MediaProcessAbortedError();
        qcReport = { ...buildFailedQcReport(actualDuration, qcErr instanceof Error ? qcErr.message : String(qcErr)), snapshotDigest };
      }
      const blockingTechErr = qcReport.issues.find((i) => i.severity === "error" || i.type === "black");
      if (effectiveMode === "formal" && (qcReport.status === "failed" || blockingTechErr)) {
        return {
          ok: false, exportMode: "formal", snapshotDigest, qcReport,
          message: `正式成片发布前技术质检未通过，已拦截写入最终文件：${blockingTechErr ? blockingTechErr.message : qcReport.summary}`,
        };
      }
    }

    assertNotAborted();
    if (effectiveMode === "formal" && params.projects) {
      const current = params.projects.openProject(params.workspace.project.id);
      const latest = runEpisodeContentAndSubtitleQc({ workspace: current, episodeId: params.episodeId });
      if (latest.snapshotDigest !== snapshotDigest || !latest.ok) {
        return { ok: false, exportMode: "formal", snapshotDigest, message: "导出期间作品或审片状态已变化，未发布成片。请先确认当前版本再导出。" };
      }
    }
    emit(98, "排他发布", "质检完成，正在排他原子发布成片…");
    const masterSha256 = sha256FileHex(masterAbs);
    if (params.projects) {
      const rec = params.projects.withProjectDb(params.workspace.project.id, (db) =>
        beginDeliveryPublishJournal(db, {
          projectId: params.workspace.project.id, episodeId: params.episodeId, exportMode: effectiveMode,
          outputPath: params.outputPath, outputSha256: masterSha256, snapshotDigest, contentQc, techQc: qcReport,
        }),
      );
      activeJournalId = rec.id;
    }

    // F05: Exclusive atomic publish (fsync + hard-link + temp unlink). NEVER overwrites an existing target.
    const pub = await publishFileExclusively(masterAbs, params.outputPath, { fsOps: params.fsOps });
    const published = pub.outputPath;
    publishedPath = published;
    publishedDurationSec = actualDuration;
    publishedWidth = vStream.width;
    publishedHeight = vStream.height;
    publishedLoudnessApplied = loudnessApplied;
    publishedQcReport = qcReport;

    params.onAfterPublishBeforeJournalCommit?.(published);
    if (params.projects && activeJournalId) {
      const jId = activeJournalId;
      params.projects.withProjectDb(params.workspace.project.id, (db) => markDeliveryPublished(db, jId));
    }

    emit(99, "落盘校验", `已发布并登记${effectiveMode === "preview" ? "试片" : "成片"}记录`);
    emit(100, "导出完成", `已保存${effectiveMode === "preview" ? "试片" : "成片"}：${published}`);

    const baseMsg = resolveExportResultMessage(qcReport);
    return {
      ok: true, exportMode: effectiveMode, snapshotDigest, outputPath: published,
      durationSec: actualDuration, width: vStream.width, height: vStream.height,
      loudnessApplied, encoderUsed, qcReport,
      message: effectiveMode === "preview" ? `试片已导出（非正式交付版本）。${baseMsg}` : baseMsg,
    };
  } catch (err) {
    if (!publishedPath && params.projects && activeJournalId) {
      const jId = activeJournalId;
      params.projects.withProjectDb(params.workspace.project.id, (db) => markDeliveryAborted(db, jId));
    }
    // F05 Cancel-vs-Published boundary: once publishedPath is on disk, NEVER misreport as canceled!
    if (publishedPath) {
      const fallbackQc = publishedQcReport ?? {
        ...buildSkippedQcReport(publishedDurationSec), snapshotDigest,
        summary: "成片已安全发布保存（后置步骤中断，文件完整可播）。",
      };
      return {
        ok: true, exportMode: effectiveMode, snapshotDigest, outputPath: publishedPath,
        durationSec: publishedDurationSec, width: publishedWidth, height: publishedHeight,
        loudnessApplied: publishedLoudnessApplied, qcReport: fallbackQc,
        message: "成片已安全发布保存（后置登记中断，重开作品可自动核验恢复）。",
      };
    }
    if (err instanceof ExclusivePublishError) {
      return { ok: false, targetAlreadyExists: err.code === "TARGET_EXISTS", exportMode: effectiveMode, message: err.message };
    }
    if (err instanceof MediaProcessAbortedError || signal?.aborted) {
      return { ok: false, canceled: true, exportMode: effectiveMode, message: "已取消成片导出，临时文件已清理，未生成损坏成片。" };
    }
    const rawDetail = err instanceof Error ? err.message : String(err);
    const errCode = (err as NodeJS.ErrnoException | null)?.code;
    if (errCode === "ENOENT" || /\bENOENT\b|aivora-export-/i.test(rawDetail)) {
      return { ok: false, exportMode: effectiveMode, message: "导出未完成（临时工作目录被中断或不可访问），原文件未被修改，请重试。" };
    }
    throw err;
  } finally {
    if (activeJournalId) releaseActiveDeliveryJournalId(activeJournalId);
    unregisterActiveExportScratchDir(scratchDir);
    await rm(scratchDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
  }
}
