import { attemptIssue, checkAttemptFrames } from "./attempt-review";
import { reviewContext } from "./candidate-review-context";
import { tailWindow } from "./reading-plan";
import type { PageAlignment } from "./spatial-calibration";
import type { ActionAttempt } from "./types/candidate-video-review";
import type { ProjectWorkspace, Shot, Take } from "./types/domain";

type Evidence = { rows: ActionAttempt[]; revision?: number; issue?: string };

// Show failed and incomplete attempts too. They can explain why a repair
// is needed, but never authorize reuse or count as a completed performance.
export function contactObservations(projectId:string, shot:Shot, take?:Take):Evidence {
  const review=take?.candidateReview, verdict=review?.verdict;
  const rows=verdict?.attempts ?? [];
  if (!review || !take) return {rows:[]};
  if (!verdict) return {rows:[],issue:"原版审片依据不完整，请先在 A/B 复核。"};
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

// A tail-only edit keeps [0, locked) from the 24 fps source, including the
// last partial beat. Never let omitting a calibration erase a contrary review.
export function retainedReviewIssue(projectId:string, shot:Shot, take:Take, locked:number) {
  if (!take.candidateReview) return;
  const evidence=contactObservations(projectId,shot,take);
  if (evidence.issue) return evidence.issue;
  const v=take.candidateReview.verdict!;
  if (!Number.isSafeInteger(locked) || locked<1) return "无法核实保留段，请核对末两拍。";
  const conflict=v.observations?.find(o=>o.finding!=="相符" && o.dimension!=="声音" && o.at<locked/24);
  if (conflict)
    return "保留段 "+conflict.at+" 秒记录了"+conflict.dimension+"“"+conflict.finding+"”。请先在 A/B 复核，末段补拍无法改变这一帧。";
  if (v.marks.includes("fail") && (v.marks.length<3 || v.marks.slice(0,-2).includes("fail")))
    return "保留段含未达标节拍，补拍末两拍无法修复。请先在 A/B 复核。";
  const contactAt=(locked-1)/24;
  const unresolved=evidence.rows.find(row=>row.outcome!=="完成" && row.start<locked/24 && row.end>contactAt);
  if (unresolved) return "保留段最后一帧仍处于“"+unresolved.outcome+"”尝试，请复核交接帧。";
  try { checkAttemptFrames(evidence.rows,24,Math.round(shot.durationSec*24)); }
  catch { return "夹持和带动需要不同实帧，请在 A/B 重新核对动作时点。"; }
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
  if (handoff) {
    const locked=tailWindow(shot)?.locked ?? Math.floor(mark.sourceSec*24+1e-8)+1;
    const issue=retainedReviewIssue(ws.project.id,shot,take,locked);
    if (issue) return issue;
  }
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
