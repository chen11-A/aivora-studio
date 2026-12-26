import { attemptIssue } from "./attempt-review";
import { reviewContext } from "./candidate-review-context";
import type { PageAlignment } from "./spatial-calibration";
import type { ActionAttempt } from "./types/candidate-video-review";
import type { ProjectWorkspace, Shot, Take } from "./types/domain";

type Evidence = { rows: ActionAttempt[]; revision?: number; issue?: string };

// Show failed and incomplete attempts too. They can explain why a repair
// is needed, but never authorize reuse or count as a completed performance.
export function contactObservations(projectId:string, shot:Shot, take?:Take):Evidence {
  const review=take?.candidateReview, verdict=review?.verdict;
  const rows=verdict?.attempts;
  if (review?.blocked && !verdict) return {rows:[],issue:"原版审片依据不完整，请先在 A/B 复核。"};
  if (!review || !take || !verdict || !rows?.length) return {rows:[]};
  const current=reviewContext({projectId,shot,take});
  if (review.projectId!==projectId || review.episodeId!==shot.episodeId ||
      review.shotId!==shot.id || take.shotId!==shot.id || review.takeId!==take.id ||
      take.rejected || take.kind!=="video" || review.mediaSha256!==take.mediaSha256 ||
      verdict.stamp!==current.stamp || current.beats.length!==verdict.marks.length ||
      review.blocked!==verdict.marks.includes("fail"))
    return {rows:[],issue:"本版动作观察已过期或不完整，仅能单帧对照。请回 A/B 复审。"};
  const issue=attemptIssue(shot,rows,review.blocked,take.durationSec,verdict.observations);
  if (issue) return {rows:[],issue};
  return {rows,revision:review.revision};
}

export function scopeIssue(a:ActionAttempt, phase:PageAlignment["phase"], at:number) {
  const start = phase==="入镜" ? a.pauseFrom ?? a.start : phase==="夹紧" ? a.contact : a.motion;
  const end = phase==="夹紧" && a.contact<a.motion ? a.motion : a.end;
  if (!Number.isFinite(at) || at<start || at>=end)
    return "本帧不在这一次“"+phase+"”可核对区间。请选择 "+start+" 秒起、"+end+" 秒前的实帧。";
}

export function observedCalibrationIssue(ws:ProjectWorkspace, shot:Shot, mark:PageAlignment, handoff=false) {
  const take = ws.takes.find(t=>t.shotId===shot.id && t.id===mark.takeId);
  if (!take || take.rejected || take.mediaSha256!==mark.mediaSha256) return "底片已变化，请重新确认。";
  const observed=contactObservations(ws.project.id, shot, take);
  if (!mark.attempt && !handoff) return;
  if (observed.issue) return observed.issue;
  if (!mark.attempt && !observed.rows.length) return;
  const a=observed.rows.find(row=>row.id===mark.attempt?.id);
  if (!a || observed.revision!==mark.attempt?.revision)
    return "动作尝试未关联或已复审，请按本次源片区间重新标定。";
  const outside=scopeIssue(a,mark.phase,mark.sourceSec);
  if (outside) return outside;
  if (handoff && a.outcome!=="完成")
    return "这次尝试记录为"+a.outcome+"，仅作本地对照。请单独核对重新夹稳的那一次。";
}
