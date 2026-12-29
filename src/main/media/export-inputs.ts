import { deliveryIntegrityProblem } from "./delivery-integrity";
import { deliverySelectionIssue, deliveryVisual } from "../../shared/delivery-selection";
import { validateEpisodeSourceCoverage } from "./source-coverage";
import { existsSync } from "node:fs";

import path from "node:path";
import type { ExportMode } from "../../shared/ipc-contract";
import {
  isSvgPlaceholderPath,
  isRhythmPath,
  resolveActiveVisualTake,
  resolveEffectiveSpeechTake,
} from "../../shared/media-selection";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";

import { runEpisodeContentAndSubtitleQc, type ContentQcReport } from "./content-qc";
import { hasEpisodeReviewSignOff } from "./delivery-journal";

import { exportVisualReviewProblem } from "./export-visual-review-gate";

import { validateNativeDialogueSources } from "./native-dialogue-gate";

import type { exportEpisodeToMp4 } from "./export-pipeline";

export async function prepareExportInputs(
  params: Parameters<typeof exportEpisodeToMp4>[0], ffmpegPath: string, ffprobePath: string,
) {
  const signal = params.signal;
  const epShots = params.workspace.shots
    .filter((s) => s.episodeId === params.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  if (epShots.length === 0) {
    return { ok: false as const, message: "当前分集没有任何镜头，无法导出。" };
  }

  const shotSelections = epShots.map((shot) => {
    const confirmedTake = resolveActiveVisualTake(shot, params.workspace.takes);
    const previewTake = deliveryVisual(params.workspace, shot);
    const effectiveSpeech = resolveEffectiveSpeechTake(shot, params.workspace.takes, params.workspace.assets);
    return { shot, confirmedTake, previewTake, speechTake: effectiveSpeech.take };
  });
  const missingAnyVisual = shotSelections.filter((item) => !item.previewTake);
  if (missingAnyVisual.length > 0) {
    return {
      ok: false as const,
      message: `镜头「${missingAnyVisual[0]!.shot.title}」缺少已采用画面。未采用候选仅可审看，请先采用或使用节奏卡试片。`,
    };
  }
  const unconfirmedShots = shotSelections.filter((item) => !item.confirmedTake);
  const placeholderShots = shotSelections.filter((item) => isSvgPlaceholderPath(item.previewTake?.mediaPath));
  const effectiveMode: ExportMode =
    params.exportMode ?? (placeholderShots.length > 0 || unconfirmedShots.length > 0 ? "preview" : "formal");

  if (effectiveMode === "formal" && placeholderShots.some(item => isRhythmPath(item.previewTake?.mediaPath))) {
    return { ok: false as const, exportMode: "formal" as const, message: "本集仍有本地节奏占位卡，请先补齐真实画面或选择导出试片。" };
  }
  if (effectiveMode === "formal" && unconfirmedShots.length > 0) {
    return {
      ok: false as const,
      exportMode: "formal" as const,
      message: `包含 ${unconfirmedShots.length} 个尚未选定正式画面的镜头（如「${unconfirmedShots[0]!.shot.title}」），正式交付不会自动替选候选素材；请回分镜页点击采用或改选「导出试片」。`,
    };
  }

  for (const shot of epShots) {
    const issue = deliverySelectionIssue(params.workspace, shot, effectiveMode === "formal");
    if (issue) return { ok: false as const, exportMode: effectiveMode, message: shot.title + " · " + issue };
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
  if (coverageProblem) return { ok: false as const, exportMode: effectiveMode, message: coverageProblem };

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
  if (timedReviewProblem) return { ok: false as const, exportMode: effectiveMode, message: timedReviewProblem };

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
      ok: false as const,
      exportMode: "formal" as const,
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
      ok: false as const,
      exportMode: "formal" as const,
      snapshotDigest,
      message: `正式交付内容质检未通过（共 ${contentQc.errorCount} 项阻塞错误，未写入最终成片）：${errDetail}`,
    };
  }

  if (effectiveMode === "formal") {
    const changed = params.projects && deliveryIntegrityProblem(params.projects, params.workspace, params.episodeId, true);
    if (changed) return { ok: false as const, exportMode: effectiveMode, message: changed };
    const failure = await validateNativeDialogueSources({
      shots: resolvedShots,
      projectDir: params.projectDir,
      ffmpegPath,
      ffprobePath,
      signal,
    });
    if (failure) return { ok: false as const, exportMode: "formal" as const, message: failure };
  }

  // Main-process formal delivery gate: enforce persisted same-snapshot human sign-off by default whenever projects is present.
  if (effectiveMode === "formal" && params.projects && params.requireHumanSignOff !== false && !persistedSignedOff) {
    return {
      ok: false as const,
      exportMode: "formal" as const,
      snapshotDigest,
      message: "正式交付前须先完成当前版本的人工审片确认（修改剧本/剪点/台词/素材后须重新确认）；可先导出试片。",
    };
  }

  if (!params.fsOps && existsSync(path.resolve(params.outputPath))) {
    return {
      ok: false as const,
      targetAlreadyExists: true,
      exportMode: effectiveMode,
      message: `目标文件已存在（${path.basename(params.outputPath)}），为防覆盖已有成片已拒绝写入，请另选新文件名保存。`,
    };
  }

  return { ok: true as const, epShots, effectiveMode, resolvedShots, snapshotDigest, contentQc };
}
