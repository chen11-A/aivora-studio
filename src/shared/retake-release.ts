import { authorizedAttempts } from "./attempt-review";
import { isRestrictedRetake, readRetakeEdit } from "./retake-credit";
import type { Shot, Take } from "./types/domain";

export type CheckReleaseFile = (source: Take) => boolean;

// Approval is local to an exact source take, review revision and half-open
// frame interval. A newer verdict, even a pass, cannot approve an old edit.
export function retakeReleaseIssue(project: string, shot: Shot, takes: readonly Take[],
  child: Take | null | undefined, verify?: CheckReleaseFile): string | null {
  if (!child || !isRestrictedRetake(child)) return null;
  const edit = readRetakeEdit(child);
  const invalid = "另批片段的来源或许可记录不完整，请回到本镜重新试排。";
  if (!edit?.release || edit.project !== project || edit.shot !== shot.id || child.shotId !== shot.id ||
      child.mediaSha256?.toLowerCase() !== edit.output.toLowerCase() || !child.durationSec || ![24, 25, 30].includes(edit.fps) ||
      (edit.target + edit.count) / edit.fps > child.durationSec + .005 ||
      new Set([child.id, edit.base.id, edit.patch.id]).size !== 3) return invalid;
  const source = takes.find(t => t.id === edit.patch.id && t.kind === "video" && t.shotId === shot.id);
  const range = "补片第 " + (edit.first + 1) + "–" + (edit.first + edit.count) + " 帧";
  if (!source || source.rejected || !source.durationSec || source.mediaSha256?.toLowerCase() !== edit.patch.hash.toLowerCase() ||
      source.inkProtection !== undefined || (edit.first + edit.count) / edit.fps > source.durationSec + .005)
    return "另批" + range + "的源版已移除、标废、受保护或发生变化，请重新选段。";
  const { attemptId, revision } = edit.release;
  const attempt = source.candidateReview?.revision === revision &&
    authorizedAttempts(project, shot, source).find(a => a.id === attemptId);
  const retry = "V" + source.versionNumber + " 另批" + range + "的许可已撤回或复审依据已变化。请在 A/B 对比篮核对原版并重新试排。";
  if (!attempt || !attempt.localUse) return retry;
  const first = edit.first, end = first + edit.count;
  const start = attempt.pauseChoice === "保留" ? attempt.pauseFrom ?? attempt.start : attempt.start;
  if (first < Math.ceil(attempt.localUse.from * edit.fps - 1e-5) ||
      end > Math.floor(attempt.localUse.to * edit.fps + 1e-5) ||
      first > Math.floor(start * edit.fps + 1e-5) || end < Math.ceil(attempt.end * edit.fps - 1e-5))
    return retry;
  if (verify) {
    try { if (verify(source) && verify(child)) return null; } catch { /* Report the take, never a local path. */ }
    return "另批" + range + "的源文件或合成候选缺失、摘要不符，请恢复原文件并复核。";
  }
  return null;
}
