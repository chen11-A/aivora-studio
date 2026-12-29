import { isDeepStrictEqual } from "node:util";
import { computePerformanceSheetDependencyDigest, performanceContractConflict } from "../../shared/performance-sheet";
import { extractContinuityPlanFromSheet, extractSeamStateFromSheet } from "../../shared/shot-seam-helpers";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import { recommendPerformanceProfile, ShotPerformanceSheetSchema } from "../../shared/types/performance-sheet";
import type { ActionPolishProposal } from "../../shared/types/story-pipeline";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import { readShotByIdFromDb } from "./project-reader";
import { updateShotInDb } from "./shot-mutations";
import type { SqliteDriver } from "./sqlite-driver";

// The exact, rebuilt context has already bound the take's shot, kind, version, and recorded digest.
export function verifyRepairFile(ws: ProjectWorkspace, shotId: string, takeId: string) {
  const take = ws.takes.find(t => t.id === takeId && t.shotId === shotId && t.kind === "video" && !t.rejected);
  try {
    if (take?.mediaSha256 && hashConfinedFile(ws.dirPath, take.mediaPath) === take.mediaSha256) return;
  } catch {
    // Keep file paths out of feedback errors.
  }
  throw new Error("返修版本文件已变化、缺失或无法校验，请重新选择。");
}

const timedBeat = /^(\d+(?:\.\d+)?)\s*(?:s|秒)?\s*[-–—~至]\s*(\d+(?:\.\d+)?)\s*(?:s|秒)?\s*[｜|:：]\s*(.+)$/isu;
const looksTimed = /^\[?\s*[+-]?\d+(?:\.\d+)?\s*(?:s|秒)?\s*[-–—~至|｜:：]/i;

function repairBeats(lines: string[], duration: number) {
  if (!Array.isArray(lines) || !lines.length || lines.some(s => typeof s !== "string" || !s.trim())) {
    throw new Error("返修需要有效的动作节拍。");
  }
  const timed = lines.some(s => looksTimed.test(s.trim()));
  const split = (i: number) => i === lines.length ? duration : Number((i * duration / lines.length).toFixed(3));
  let cursor = 0;
  return lines.map((line, i) => {
    const match = timedBeat.exec(line.trim());
    if (timed && !match) throw new Error("请统一使用“0-1s｜动作”标注每个返修节拍，或全部省略时间。");
    const start = match ? Number(match[1]) : cursor;
    const end = match ? Number(match[2]) : split(i + 1);
    if (start !== cursor || end <= start || end > duration || (i === lines.length - 1 && end !== duration)) {
      throw new Error("返修节拍必须从第 0 秒连续覆盖本镜，不能重叠、留空或改变时长。");
    }
    cursor = end;
    return { order: i + 1, timeRange: `${start}-${end}s`, action: (match?.[3] ?? line).trim() };
  });
}

export function buildRepairDraft(ws: ProjectWorkspace, shot: Shot, proposal: ActionPolishProposal) {
  if (proposal.shotId !== shot.id || proposal.originalPrompt !== shot.visualPrompt ||
      !proposal.refinedVisualPrompt?.trim() || proposal.suggestedScale !== shot.scale ||
      proposal.suggestedCameraMove !== shot.cameraMove || proposal.suggestedDurationSec !== shot.durationSec) {
    throw new Error("局部返修只能调整当前镜头的动作，须保留原景别、运镜与时长。");
  }
  const visualPrompt = proposal.refinedVisualPrompt;
  const updated = { ...shot, visualPrompt };
  const result = ShotPerformanceSheetSchema.safeParse({
    profile: recommendPerformanceProfile(updated),
    intent: visualPrompt,
    beats: repairBeats(proposal.actionBeats, shot.durationSec),
    keepConstraints: proposal.keepConstraints ?? [],
    sourceMode: "ai",
    providerSummary: proposal.skillTrace.providerSummary,
    dependencyDigest: computePerformanceSheetDependencyDigest(ws, updated),
    updatedAt: new Date().toISOString(),
  });
  if (!result.success) throw new Error("返修表演单的节拍或约束无效，请重新生成。");
  const conflict = performanceContractConflict(visualPrompt, result.data, shot.negativePrompt);
  if (conflict) throw new Error("返修动作与镜头要求冲突。" + conflict);
  return { visualPrompt, performanceSheet: result.data };
}

// Use the normal seam-aware writer, but never accept its incidental changes to any other shot field.
// Both adoption and undo run inside the caller's feedback transaction.
export function writeRepairDraft(
  db: SqliteDriver, projectId: string, current: Shot, draft: Pick<Shot, "visualPrompt" | "performanceSheet">,
) {
  const { visualPrompt, performanceSheet } = draft;
  updateShotInDb(db, { projectId, shotId: current.id, visualPrompt, performanceSheet: performanceSheet ?? null });
  const after = readShotByIdFromDb(db, current.id);
  const expectedSheet = performanceSheet ? {
    ...performanceSheet,
    ...extractContinuityPlanFromSheet(after?.performanceSheet),
    ...extractSeamStateFromSheet(after?.performanceSheet),
  } : null;
  if (!after || !isDeepStrictEqual(after, {
    ...current, visualPrompt, performanceSheet: expectedSheet, updatedAt: after.updatedAt,
  })) {
    throw new Error("返修影响了本镜动作之外的内容，已取消修改。");
  }
}
