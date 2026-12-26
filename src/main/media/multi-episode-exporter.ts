import { recheckBatch } from "./batch-current";
import { episodeReviewIssue } from "../../shared/delivery-selection";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ExportMode } from "../../shared/ipc-contract";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { ProjectExportOptionsSchema } from "../../shared/types/project-export-options";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { publishFileExclusively } from "../storage/exclusive-file-staging";
import { readProjectExportOptionsInDb } from "../storage/project-export-options";
import type { ProjectStore } from "../storage/project-store";
import { buildAigcMetadataFfmpegArgs } from "./aigc-compliance";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { BASE_FFMPEG } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { markChangedOutputItem, stopChangedOutputQueue, type ExpectedBatchOptionsGuard } from "./multi-episode-options-guard";
import { verifyMergedTracks, isPassingTechQcReport, scanMultiEpisodeMergedFrameJumps } from "./multi-episode-qc";
import {
  type BatchOutputOptions,
  type MultiEpisodeQueueItem,
  type MultiEpisodeQueueState,
  type MultiEpisodeRunReport,
  computeOptionsSha256,
  mergedOutputSha256,
  getVerifiedMergedOutput,
  persistQueueState,
  loadMultiEpisodeQueue,
  isVerifiedCompletedItem,
  type EpisodeExportRunner,
} from "./multi-episode-queue";
export {
  type MultiEpisodeItemStatus,
  type BatchOutputOptions,
  type MultiEpisodeQueueItem,
  type MultiEpisodeQueueState,
  type MultiEpisodeRunReport,
  loadMultiEpisodeQueue,
  type EpisodeExportRunner,
} from "./multi-episode-queue";
export async function runOrResumeMultiEpisodeExport(input: {
  projects: ProjectStore;
  projectId: string;
  episodeIds: string[];
  outputDir: string;
  queueId?: string;
  exportMode?: ExportMode;
  runQc?: boolean;
  mergeAll?: boolean;
  outputOptions?: BatchOutputOptions;
  expectedOptionsRevision?: number;
  expectedOptionsSha256?: string;
  exporter?: EpisodeExportRunner;
}): Promise<MultiEpisodeRunReport> {
  const ws = input.projects.openProject(input.projectId);
  const exportMode: ExportMode = input.exportMode ?? "formal";
  const runQc = input.runQc ?? false;
  const hasCustomExporter = Boolean(input.exporter);

  const persistedOptionsRecord = input.projects.withProjectDb(input.projectId, (db) =>
    readProjectExportOptionsInDb(db, input.projectId),
  );
  const usingInheritedOptions = input.outputOptions === undefined;
  const outputOptions = usingInheritedOptions
    ? persistedOptionsRecord.options
    : ProjectExportOptionsSchema.parse(input.outputOptions);
  const optionsContentSha256 = usingInheritedOptions
    ? persistedOptionsRecord.contentSha256
    : computeOptionsSha256(outputOptions);
  const optionsRevision = usingInheritedOptions
    ? persistedOptionsRecord.revision
    : input.expectedOptionsRevision;

  const optionsGuard: ExpectedBatchOptionsGuard = {
    projects: input.projects,
    projectId: input.projectId,
    expectedOptionsRevision:
      input.expectedOptionsRevision ?? (usingInheritedOptions ? persistedOptionsRecord.revision : undefined),
    expectedOptionsSha256:
      input.expectedOptionsSha256 ??
      (usingInheritedOptions ? persistedOptionsRecord.contentSha256 : undefined),
  };

  const exporter: EpisodeExportRunner = input.exporter ?? (({ outputOptions: opts, ...args }) =>
    exportEpisodeToMp4({
      ...args, aigcLabeling: opts.aigcLabeling, aigcLabelText: opts.aigcLabelText,
      autoRoomTone: opts.autoRoomTone, encoderPreference: opts.encoderPreference, expectedOptionsRevision: optionsRevision,
    }));

  mkdirSync(input.outputDir, { recursive: true });
  const existing = input.queueId
    ? loadMultiEpisodeQueue(input.projects, input.projectId, input.queueId)
    : null;
  const existingByEp = new Map((existing?.items ?? []).map((it) => [it.episodeId, it]));
  const existingOptionsSha =
    existing?.optionsContentSha256 ??
    (existing?.outputOptions ? computeOptionsSha256(ProjectExportOptionsSchema.parse(existing.outputOptions)) : null);
  const sameOptions = Boolean(
    existingOptionsSha &&
      existingOptionsSha === optionsContentSha256 &&
      (optionsRevision === undefined ||
        existing?.optionsRevision === undefined ||
        existing.optionsRevision === optionsRevision),
  );

  const queueId = existing?.queueId ?? `meq_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const items: MultiEpisodeQueueItem[] = input.episodeIds.map((epId, idx) => {
    const ep = ws.episodes.find((e) => e.id === epId);
    const prev = existingByEp.get(epId);
    const currentDigest = computeEpisodeExportSnapshotDigest(ws, epId);
    if (
      prev &&
      sameOptions &&
      isVerifiedCompletedItem(
        prev,
        currentDigest,
        exportMode,
        optionsContentSha256,
        optionsRevision,
        input.projects,
        input.projectId,
        hasCustomExporter,
      )
    ) {
      return { ...prev, orderIndex: idx, episodeTitle: ep?.title ?? prev.episodeTitle };
    }
    return {
      episodeId: epId,
      episodeTitle: ep?.title ?? `第 ${idx + 1} 集`,
      orderIndex: idx,
      status: "pending",
      snapshotDigest: currentDigest,
      exportMode,
      qcVerified: false,
      optionsRevision,
      optionsContentSha256,
      outputPath: null,
      outputSha256: null,
      errorMessage: null,
    };
  });

  const shouldMerge = Boolean(input.mergeAll && items.length >= 2);
  const previousMerge =
    existing &&
    sameOptions &&
    shouldMerge &&
    (!(exportMode === "formal" || runQc) || existing.mergedFrameJumpCheck?.status === "checked") &&
    existing.episodeOrder.length === input.episodeIds.length &&
    existing.episodeOrder.every((id, idx) => id === input.episodeIds[idx]) &&
    items.every((item) => item.status === "completed")
      ? await getVerifiedMergedOutput(existing, input.outputDir)
      : null;

  const state: MultiEpisodeQueueState = {
    queueId,
    projectId: input.projectId,
    status: "running",
    episodeOrder: [...input.episodeIds],
    outputDir: input.outputDir,
    mergeAll: Boolean(input.mergeAll),
    outputOptions,
    optionsRevision,
    optionsContentSha256,
    mergedOutputPath: previousMerge?.mergedOutputPath ?? null,
    mergedOutputSha256: previousMerge?.mergedOutputSha256 ?? null,
    mergedFrameJumpCheck: previousMerge ? (existing?.mergedFrameJumpCheck ?? null) : null,
    items,
    updatedAt: new Date().toISOString(),
  };
  persistQueueState(input.projects, state);

  let rerenderedCount = 0;
  let skippedVerifiedCount = 0;
  const failedEpisodeIds: string[] = [];

  for (let i = 0; i < state.items.length; i += 1) {
    const item = state.items[i]!;
    if (stopChangedOutputQueue(optionsGuard, state.items.slice(i), failedEpisodeIds)) {
      break;
    }
    const current = exportMode === "formal" ? input.projects.openProject(input.projectId) : ws;
    const currentDigest = computeEpisodeExportSnapshotDigest(current, item.episodeId);
    const issue = exportMode === "formal" && episodeReviewIssue(current, item.episodeId);
    if (issue || item.snapshotDigest !== currentDigest || current.dirPath !== ws.dirPath) {
      item.status = "failed";
      item.errorMessage = issue || "分集版本已变化，请核对后续跑。";
      failedEpisodeIds.push(item.episodeId);
      continue;
    }
    if (
      isVerifiedCompletedItem(
        item,
        currentDigest,
        exportMode,
        optionsContentSha256,
        optionsRevision,
        input.projects,
        input.projectId,
        hasCustomExporter,
      )
    ) {
      skippedVerifiedCount += 1;
      continue;
    }

    item.status = "running";
    item.errorMessage = null;
    state.mergedOutputPath = null;
    state.mergedOutputSha256 = null;
    state.mergedFrameJumpCheck = null;
    state.updatedAt = new Date().toISOString();
    persistQueueState(input.projects, state);

    const safeTitle = item.episodeTitle.replace(/[<>:"/\\|?*]/g, "_").slice(0, 32);
    const baseName = `${String(i + 1).padStart(2, "0")}_${safeTitle}_${currentDigest.slice(0, 8)}`;
    let targetPath = path.join(input.outputDir, `${baseName}.mp4`);
    for (let seq = 2; existsSync(targetPath) && seq <= 99; seq += 1)
      targetPath = path.join(input.outputDir, `${baseName}_${seq}.mp4`);

    try {
      const effectiveRunQc = exportMode === "formal" ? true : runQc;
      const res = await exporter({
        workspace: ws,
        projectDir: ws.dirPath,
        episodeId: item.episodeId,
        outputPath: targetPath,
        exportMode,
        runQc: effectiveRunQc,
        projects: input.projects,
        requireHumanSignOff: exportMode === "formal",
        outputOptions,
      });
      if (res.ok && res.outputPath && existsSync(res.outputPath)) {
        rerenderedCount += 1;
        item.status = "completed";
        item.snapshotDigest = currentDigest;
        item.exportMode = exportMode;
        item.qcVerified = isPassingTechQcReport(res.qcReport);
        item.optionsRevision = optionsRevision;
        item.optionsContentSha256 = optionsContentSha256;
        item.outputPath = res.outputPath;
        item.outputSha256 = sha256FileSyncChunked(res.outputPath);
        item.errorMessage = null;
        markChangedOutputItem(optionsGuard, item, failedEpisodeIds);
      } else {
        item.status = "failed";
        item.exportMode = exportMode;
        item.qcVerified = false;
        item.errorMessage = res.message || "分集导出失败";
        failedEpisodeIds.push(item.episodeId);
      }
    } catch (err) {
      item.status = "failed";
      item.exportMode = exportMode;
      item.qcVerified = false;
      item.errorMessage = err instanceof Error ? err.message : String(err);
      failedEpisodeIds.push(item.episodeId);
    }

    state.updatedAt = new Date().toISOString();
    persistQueueState(input.projects, state);
  }

  recheckBatch(optionsGuard, state, failedEpisodeIds, hasCustomExporter);
  let mergeErrorMsg: string | null = null;
  if (failedEpisodeIds.length === 0 && shouldMerge && !state.mergedOutputPath) {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) {
      state.status = "partial_failed";
      state.updatedAt = new Date().toISOString();
      persistQueueState(input.projects, state);
      return {
        ok: false,
        queue: state,
        rerenderedCount,
        skippedVerifiedCount,
        failedEpisodeIds,
        mergedOutputPath: null,
        message: "分集已导出，但合并成片时找不到 FFmpeg。",
      };
    }
    const stageId = randomUUID();
    const listFile = path.join(input.outputDir, `.concat-${stageId}.txt`);
    const stageMerged = path.join(input.outputDir, `.merged-${stageId}.mp4`);
    const mergeStem = `合集成片_${queueId.slice(-6)}`;
    let finalMerged = path.join(input.outputDir, `${mergeStem}.mp4`);
    for (let seq = 2; existsSync(finalMerged) && seq <= 99; seq += 1) {
      finalMerged = path.join(input.outputDir, `${mergeStem}_${String(seq).padStart(2, "0")}.mp4`);
    }
    const mergedWindows: Parameters<typeof scanMultiEpisodeMergedFrameJumps>[0]["windows"] = [];
    let mergedTotalDurSec = 0;

    try {
      let canStreamCopy = true;
      let refSig: string | null = null;
      let refW = 1920;
      let refH = 1080;
      for (let idx = 0; idx < state.items.length; idx += 1) {
        const it = state.items[idx]!;
        const probeOut = (
          await runMediaBinary(ff.ffprobePath, [
            "-v",
            "error",
            "-show_streams",
            "-show_format",
            "-of",
            "json",
            it.outputPath!,
          ])
        ).stdout;
        const info = JSON.parse(probeOut) as {
          format?: { duration?: string };
          streams?: Array<{
            codec_type?: string;
            codec_name?: string;
            width?: number;
            height?: number;
            pix_fmt?: string;
            r_frame_rate?: string;
            sample_rate?: string;
            channels?: number;
            duration?: string;
          }>;
        };
        const vs = info.streams?.find((s) => s.codec_type === "video");
        const as = info.streams?.find((s) => s.codec_type === "audio");
        const epDur = Number(info.format?.duration ?? vs?.duration ?? 0);
        if (Number.isFinite(epDur) && epDur > 0) {
          mergedWindows.push({
            shotId: it.episodeId,
            shotIndex: idx + 1,
            shotTitle: it.episodeTitle,
            startSec: mergedTotalDurSec,
            endSec: mergedTotalDurSec + epDur,
          });
          mergedTotalDurSec += epDur;
        }
        if (!vs || !as) {
          canStreamCopy = false;
          continue;
        }
        const sig = `${vs.codec_name}|${vs.width}x${vs.height}|${vs.pix_fmt}|${vs.r_frame_rate}|${as.codec_name}|${as.sample_rate}|${as.channels}`;
        if (!refSig) {
          refSig = sig;
          refW = vs.width ?? 1920;
          refH = vs.height ?? 1080;
        } else if (sig !== refSig) {
          canStreamCopy = false;
        }
        const vDur = Number(vs.duration ?? 0);
        const aDur = Number(as.duration ?? 0);
        if (vDur > 0 && aDur > 0 && Math.abs(vDur - aDur) > 0.08) {
          canStreamCopy = false;
        }
      }

      const aigcMetaArgs = outputOptions.aigcLabeling
        ? buildAigcMetadataFfmpegArgs({ modelSummary: "AIVORA v3.3 Multi-Episode Batch" })
        : [];

      if (canStreamCopy) {
        const lines =
          state.items.map((it) => `file '${it.outputPath!.replaceAll("'", "'\\''")}'`).join("\n") +
          "\n";
        writeFileSync(listFile, lines, "utf8");
        await runMediaBinary(ff.ffmpegPath, [
          ...BASE_FFMPEG,
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          listFile,
          "-c",
          "copy",
          ...aigcMetaArgs,
          "-movflags",
          outputOptions.aigcLabeling ? "+faststart+use_metadata_tags" : "+faststart",
          stageMerged,
        ]);
      } else {
        const concatArgs: string[] = [...BASE_FFMPEG];
        const filterSteps: string[] = [];
        const concatLabels: string[] = [];
        for (let idx = 0; idx < state.items.length; idx += 1) {
          concatArgs.push("-i", state.items[idx]!.outputPath!);
          filterSteps.push(
            `[${idx}:v:0]scale=${refW}:${refH}:force_original_aspect_ratio=decrease,pad=${refW}:${refH}:(ow-iw)/2:(oh-ih)/2,fps=30,format=yuv420p,setsar=1[mv${idx}]`,
          );
          filterSteps.push(
            `[${idx}:a:0]aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo[ma${idx}]`,
          );
          concatLabels.push(`[mv${idx}][ma${idx}]`);
        }
        filterSteps.push(
          `${concatLabels.join("")}concat=n=${state.items.length}:v=1:a=1[vout][aout]`,
        );
        concatArgs.push(
          "-filter_complex",
          filterSteps.join(";"),
          "-map",
          "[vout]",
          "-map",
          "[aout]",
          "-c:v",
          "libx264",
          "-preset",
          "fast",
          "-crf",
          "20",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-b:a",
          "192k",
          "-ar",
          "48000",
          "-ac",
          "2",
          ...aigcMetaArgs,
          "-movflags",
          outputOptions.aigcLabeling ? "+faststart+use_metadata_tags" : "+faststart",
          stageMerged,
        );
        await runMediaBinary(ff.ffmpegPath, concatArgs);
      }

      if (mergedWindows.length !== state.items.length) throw new Error("缺少分集时长，无法核对合片范围。");
      await verifyMergedTracks(ff.ffprobePath, stageMerged, mergedTotalDurSec);
      recheckBatch(optionsGuard, state, failedEpisodeIds, hasCustomExporter);
      if (failedEpisodeIds.length) throw new Error("合片期间分集已变化，未发布。");
      let publishedSha: string | null = null;
      const pub = await publishFileExclusively(stageMerged, finalMerged, {
        beforeLink: async (tempPath) => {
          publishedSha = await mergedOutputSha256(tempPath);
          recheckBatch(optionsGuard, state, failedEpisodeIds, hasCustomExporter);
          if (failedEpisodeIds.length) throw new Error("合片暂存期间分集已变化，未发布。");
        },
      });
      state.mergedOutputPath = pub.outputPath;
      state.mergedOutputSha256 = publishedSha;

      if ((exportMode === "formal" || runQc) && mergedTotalDurSec > 0) {
        state.mergedFrameJumpCheck = await scanMultiEpisodeMergedFrameJumps({
          ffmpegPath: ff.ffmpegPath,
          mediaPath: pub.outputPath,
          durationSec: mergedTotalDurSec,
          windows: mergedWindows,
        });
      }
    } catch (err) {
      mergeErrorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      try {
        rmSync(listFile, { force: true });
      } catch {
        /* ignore */
      }
      try {
        rmSync(stageMerged, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  if (state.mergedOutputPath && !previousMerge) {
    if (state.mergedOutputPath && !await getVerifiedMergedOutput(state, input.outputDir)) {
      state.mergedOutputPath = state.mergedOutputSha256 = null;
      mergeErrorMsg = "合片文件在核验期间已变化，请续跑。";
    }
    if ((exportMode === "formal" || runQc) && state.mergedFrameJumpCheck?.status !== "checked")
      mergeErrorMsg ||= state.mergedFrameJumpCheck?.summary ?? "合片未完成帧间扫描。";
  }
  if (state.mergedOutputPath) recheckBatch(optionsGuard, state, failedEpisodeIds, hasCustomExporter);
  const ok = failedEpisodeIds.length === 0 && !mergeErrorMsg;
  state.status = ok ? "completed" : "partial_failed";
  state.updatedAt = new Date().toISOString();
  persistQueueState(input.projects, state);

  return {
    ok,
    queue: state,
    rerenderedCount,
    skippedVerifiedCount,
    failedEpisodeIds,
    mergedOutputPath: state.mergedOutputPath,
    mergedFrameJumpCheck: state.mergedFrameJumpCheck ?? null,
    message: mergeErrorMsg
      ? `分集已全部导出，但多集合片失败：${mergeErrorMsg}`
      : failedEpisodeIds.length === 0
        ? `多集导出完成：本次新渲染 ${rerenderedCount} 集，复用已校验成片 ${skippedVerifiedCount} 集${state.mergedOutputPath ? "，并已按序合片" : ""}。`
        : `多集导出部分失败：新渲染 ${rerenderedCount} 集，复用已校验 ${skippedVerifiedCount} 集，失败 ${failedEpisodeIds.length} 集（修复后可直接续跑，不重渲已通过分集）。`,
  };
}
