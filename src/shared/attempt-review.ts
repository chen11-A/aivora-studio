import { reviewContext } from "./candidate-review-context";
import { isVideoMediaPath, resolveShotTrimWindow } from "./media-selection";
import type { ActionAttempt, ReviewObservation } from "./types/candidate-video-review";
import type { Shot, Take } from "./types/domain";

export function attemptIssue(shot: Shot, rows: ActionAttempt[], failed: boolean,
  duration?: number | null, observations: ReviewObservation[] = []) {
  if (!failed && shot.performanceSheet?.profile === "hand_object_contact" &&
      !rows.some(a => a.outcome === "完成") &&
      !observations.some(o => o.dimension === "动作" && o.finding === "相符"))
    return "手物接触请至少记录一个实际动作时点或独立完成的尝试。单个时点仅供人工复看。";
  if (!rows.length) return;
  if (!duration || !Number.isFinite(duration)) return "缺少候选源片时长，不能登记动作区间。";
  const trim = resolveShotTrimWindow(shot);
  const last = Math.min(trim.trimOutSec, duration);
  const seen = new Set<string>();
  for (const a of rows) {
    if (seen.has(a.id) || !a.action.trim()) return "请为每次尝试填写同一动作名称，分次记录滑脱和重夹。";
    seen.add(a.id);
    const left = a.pauseFrom ?? a.start;
    if (![left, a.start, a.contact, a.motion, a.end].every(Number.isFinite) ||
        left < trim.trimInSec || (a.pauseFrom !== undefined && left >= a.start) ||
        a.start > a.contact || a.contact > a.motion || a.motion >= a.end || a.end > last + 1e-6)
      return "请按源片秒标记动作起点、夹持、带动、结束。停顿应在动作之前，全部时刻须在本次审看范围内。";
    if (a.outcome === "完成" && (!a.note.trim() || a.motion <= a.contact))
      return "完成动作请分别定位夹持和后续带动，并写明实见结果或本次保留理由。";
    if (a.outcome === "完成" && observations.some(o => o.at >= a.start && o.at < a.end &&
        ["动作","视觉","空间"].includes(o.dimension) && o.finding !== "相符"))
      return "本次动作内有遮挡、偏差或待核时点。请按重新夹持的实际时间分段。";
    if (rows.some(b => a !== b && a.action.trim() === b.action.trim() && left < b.end && (b.pauseFrom ?? b.start) < a.end))
      return "同一动作的多次尝试不能重叠。请把滑脱、重夹和各自的停顿分开记录。";
    const permit = a.localUse;
    if (permit && (!failed || a.outcome !== "完成" || !Number.isFinite(permit.from) || !Number.isFinite(permit.to) ||
        permit.from < trim.trimInSec || permit.from > left || permit.to < a.end || permit.to > last + 1e-6 ||
        (permit.from <= 0 && permit.to >= duration - 1e-6) ||
        rows.some(b => b !== a && b.outcome !== "完成" && b.start < permit.to && b.end > permit.from) ||
        observations.some(o => o.finding !== "相符" && o.at >= permit.from && o.at < permit.to)))
      return "单独许可只限退回版内已完成的局部动作，范围须覆盖该次表演且排除失败、未知与偏差，不能批准整条。";
  }
}

export function checkAttemptFrames(attempts: ActionAttempt[], fps:number, count:number) {
  const at = (t:number) => Math.floor(t * fps + 1e-5);
  for (const a of attempts) {
    if (a.outcome !== "完成") continue;
    if (at(a.contact) >= at(a.motion) || at(a.motion) >= count || a.end*fps > count + 1e-5)
      throw Error("夹持与带动须在两帧独立画面中，且结束点不能超出实片。请重新定位。");
  }
}

function reviewed(projectId: string, shot: Shot, take: Take, failed: boolean) {
  const r = take.candidateReview;
  const v = r?.verdict;
  if (!v?.attempts?.length || !r || r.blocked !== failed || r.projectId !== projectId ||
      r.shotId !== shot.id || r.episodeId !== shot.episodeId || r.takeId !== take.id ||
      take.shotId !== shot.id || take.kind !== "video" || take.rejected || take.inkProtection !== undefined ||
      !isVideoMediaPath(take.mediaPath) || !take.mediaSha256 || r.mediaSha256 !== take.mediaSha256 ||
      !/^[0-9a-f]{64}$/i.test(take.mediaSha256) || v.marks.includes("fail") !== failed) return [];
  const current = reviewContext({ projectId, shot, take });
  if (current.stamp !== v.stamp || current.beats.length !== v.marks.length ||
      attemptIssue(shot, v.attempts, failed, take.durationSec, v.observations)) return [];
  return v.attempts.filter(a => a.outcome === "完成" && (!failed || !!a.localUse));
}

export const reusableAttempts = (projectId: string, shot: Shot, take: Take): ActionAttempt[] =>
  reviewed(projectId, shot, take, false);

// No whole-take right is granted. The main process must verify the proposed
// frame window, revision, digest and local-use scope again before committing.
export const authorizedAttempts = (projectId: string, shot: Shot, take: Take): ActionAttempt[] =>
  reviewed(projectId, shot, take, true);

export function attemptText(rows: ActionAttempt[] = []) {
  if (!rows.length) return "";
  return ["作者逐次观察，按源片秒记录。禁止跨次拼接成功证据，表演取舍只限这版。",
    ...rows.map((a,i) => [`第${i+1}次 ${a.action} ${a.start}–${a.end}秒 ${a.outcome}`,
      a.outcome === "完成" ? `夹持 ${a.contact}，带动 ${a.motion}` : "",
      a.pauseFrom == null ? "" : `前导停顿从 ${a.pauseFrom} 秒起，${a.pauseChoice}`, a.note].filter(Boolean).join(" · "))].join("\n");
}
