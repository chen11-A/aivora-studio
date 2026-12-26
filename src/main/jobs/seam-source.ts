import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolveActiveVisualTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { evaluatePerformanceSheetState } from "../../shared/performance-sheet";
import { hasRejectedMedia } from "../../shared/rejected-media";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { GenerationPlan, LockedGenerationInput } from "../../shared/types/jobs";
import { hashConfinedFile } from "./locked-media-integrity";

type Source = NonNullable<LockedGenerationInput["seamSource"]>;
type Pair = Pick<Source, "episodeId" | "prevShotId" | "nextShotId" | "placement">;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function reviewedSeamPerformance(ws: ProjectWorkspace, shot: Shot) {
  const review = evaluatePerformanceSheetState(ws, shot);
  // Legacy continuity notes can have no approval digest. Never promote them to ready.
  if (shot.performanceSheet?.dependencyDigest && review.status === "needs_review") {
    throw new Error(`镜头「${shot.title}」表演单待复核，请先确认、修改或清除表演单`);
  }
  return review;
}

function shotSource(ws: ProjectWorkspace, shot: Shot): Source["previous"] {
  const take = resolveActiveVisualTake(shot, ws.takes);
  const sha = take && hashConfinedFile(ws.dirPath, take.mediaPath);
  if ((shot.selectedVideoTakeId && take?.id !== shot.selectedVideoTakeId) ||
      (take && (!sha || (take.mediaSha256 && take.mediaSha256 !== sha) || hasRejectedMedia(ws, [sha])))) {
    throw new Error("采用的源文件已变化、丢失或被拒绝");
  }
  const review = reviewedSeamPerformance(ws, shot);
  const window = resolveShotTrimWindow(shot);
  return {
    takeId: take?.id ?? null, mediaPath: take?.mediaPath ?? null, mediaSha256: sha,
    trimInSec: window.trimInSec, trimOutSec: window.trimOutSec,
    renderDigest: digest([
      window, shot.durationSec, shot.reframe, shot.impactFx, shot.colorGradePreset,
      ws.episodes.find((ep) => ep.id === shot.episodeId)?.colorGradePreset,
      shot.selectedSpeechTakeId, shot.speechOffsetSec, shot.speechTrimEndSec,
    ]),
    approvalDigest: digest([review, shot.performanceSheet, shot.continuityPlan, shot.seamState]),
  };
}

export function captureSeamSource(ws: ProjectWorkspace, pair: Pair): Source {
  const { episodeId, prevShotId, nextShotId, placement } = pair;
  const shots = ws.shots.filter((s) => s.episodeId === episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const index = shots.findIndex((s) => s.id === prevShotId);
  const previous = shots[index];
  const next = shots[index + 1];
  if (!previous || !next || next.id !== nextShotId) throw new Error("接缝前后镜不再相邻");
  return { episodeId, prevShotId, nextShotId, placement,
    previous: shotSource(ws, previous), next: shotSource(ws, next) };
}

export function seamSourceError(error: unknown): string {
  const reason = error instanceof Error && !("code" in error) ? error.message : "源文件无法校验";
  return `接缝来源异常（${reason}），请重新准备续拍`;
}

export function checkSeamSource(ws: ProjectWorkspace, plan: GenerationPlan): string | null {
  const source = plan.lockedInput.seamSource;
  if (!source) return "接缝计划缺少来源，请重新准备续拍";
  const target = source.placement === "replace_prev" ? source.prevShotId : source.nextShotId;
  if (plan.kind !== "video" || ws.project.id !== plan.projectId || target !== plan.shotId) {
    return "接缝目标不匹配，请重新准备续拍";
  }
  return checkSeamSourceSnapshot(ws, source);
}

export function checkSeamSourceSnapshot(ws: ProjectWorkspace, source: Source): string | null {
  try {
    const current = captureSeamSource(ws, source);
    if (!isDeepStrictEqual(current, source)) return "接缝采用版本、裁点或表演单已变化，请重新准备续拍";
    return null;
  } catch (error) {
    return seamSourceError(error);
  }
}
