import { authorizedAttempts, reusableAttempts } from "./attempt-review";
import { resolveShotTrimWindow } from "./media-selection";
import { retakeExclusion, retakeMediaIssue, visibleStarts } from "./retake-ranking";
import { alignedStarts, type RetakeChoice, type RetakeCue, type RetakeStyle, type RetakeWindow } from "./retake-window";
import type { ActionAttempt } from "./types/candidate-video-review";
import type { Shot, Take } from "./types/domain";

export function trialAttempts(project: string, shot: Shot, take: Take, base: Take) {
  const issue = retakeMediaIssue(shot, take, base);
  if (issue) return { issue, list: [], limited: false };
  const exclusion = retakeExclusion(project, shot, take, base);
  // A separate release is only for a named, completed attempt on a reviewed
  // failed take. Never turn a stale or missing pass into excerpt permission.
  if (exclusion) {
    const failed = take.candidateReview?.blocked || take.candidateReview?.verdict?.marks.includes("fail");
    const list = failed ? authorizedAttempts(project, shot, take).filter(a => a.localUse) : [];
    return { issue: list.length ? null : exclusion, list, limited: true };
  }
  const list = reusableAttempts(project, shot, take);
  return { issue: list.length ? null : "缺少已核对的完整动作尝试", list, limited: false };
}

export function frameAt(seconds: number, fps: number) {
  return Math.floor(seconds * fps + 1e-5) + 1;
}

function lastFrame(end: number, fps: number) {
  return Math.ceil(end * fps - 1e-5);
}

// Only whole frames contained in the half-open, author-approved time range.
export function releasedFrames(attempt: ActionAttempt, choice: RetakeChoice, limited: boolean) {
  const { fps, frames } = choice;
  if (!limited) return { first: 1, last: frames };
  const range = attempt.localUse;
  if (!range || !Number.isFinite(range.from) || !Number.isFinite(range.to) ||
      range.from < 0 || range.to > frames / fps + .00001 || range.to <= range.from)
    throw Error("另批区间缺失或超出原片，不能使用该版本。");
  const first = Math.ceil(range.from * fps - 1e-5) + 1, last = Math.floor(range.to * fps + 1e-5);
  if (first <= 1 && last >= frames) throw Error("单独许可不能覆盖整条退回片。");
  return { first, last };
}

export function trialBounds(input: {
  shot: Shot; shots: readonly Shot[]; choice: RetakeChoice; style: RetakeStyle; cues: RetakeCue[];
  attempt: ActionAttempt; all: readonly ActionAttempt[]; limited: boolean;
}) {
  const { choice, attempt: a, style, cues, shot, shots, all, limited } = input;
  const { fps, frames, length, targetFirst } = choice;
  const keep = style === "保留犹豫";
  if (a.outcome !== "完成" || ![a.start, a.contact, a.motion, a.end].every(Number.isFinite) ||
      !(0 <= a.start && a.start <= a.contact && a.contact < a.motion && a.motion < a.end) ||
      all.filter(x => x.id === a.id).length !== 1)
    throw Error("必须由一次已核对的成功尝试独立证明接触、带动和结束。");
  if (keep && a.pauseFrom == null) throw Error("未标记本次成功前的犹豫。");
  if (a.pauseFrom != null && !(a.pauseFrom >= 0 && a.pauseFrom < a.start)) throw Error("犹豫标记不在成功前。");
  if (!keep && a.pauseFrom != null && a.pauseChoice === "保留") throw Error("作者要求保留犹豫，不删减。");
  const from = keep ? a.pauseFrom! : a.start;
  const success = frameAt(a.start, fps);
  if (frameAt(a.contact, fps) >= frameAt(a.motion, fps))
    throw Error("接触和带动同帧，缺少先夹住再移动的连续证据。");
  const actionFirst = frameAt(from, fps), actionLast = lastFrame(a.end, fps);
  if (!keep && a.pauseFrom != null && frameAt(a.pauseFrom, fps) === success)
    throw Error("犹豫与成功同帧，无法按原速分开比较。");
  if (actionLast > frames || actionLast < actionFirst) throw Error("实见记录越界，请按原片复审。");
  if (actionLast - actionFirst + 1 > length)
    throw Error("原速无解，完整动作比目标多 " + (actionLast - actionFirst + 1 - length) + " 帧。");
  const window: RetakeWindow = { first: 0, actionFirst, actionLast, anchors: cues.map(cue => ({
    source: frameAt(a[cue.event], fps), target: cue.baseFrame - targetFirst + 1,
  })) };
  const bounds = alignedStarts(frames, length, window);
  if (bounds.problem) throw Error(bounds.problem);
  const visible = visibleStarts(shot, choice, window, shots);
  if (visible.problem) throw Error(visible.problem);
  const allowed = releasedFrames(a, choice, limited);
  const trim = resolveShotTrimWindow(shot);
  let low = Math.max(visible.low, allowed.first, Math.ceil(trim.trimInSec * fps - 1e-5) + 1);
  let high = Math.min(visible.high, Math.min(allowed.last, Math.floor(trim.trimOutSec * fps + 1e-5)) - length + 1);
  if (low > high) throw Error((limited ? "另批区间" : "本次审看范围") + "装不下含完整动作和声点的原速窗口。");
  if (!keep && a.pauseFrom != null) low = Math.max(low, success);
  if (low > high) throw Error("去掉犹豫后，剩余帧或声点不足以原速填满，不能补定格。");
  // Do not import a fragment of an adjacent try, including its lead-in.
  for (const other of all) {
    if (other.id === a.id) continue;
    const first = frameAt(other.pauseFrom ?? other.start, fps), last = lastFrame(other.end, fps);
    if (last < actionFirst) low = Math.max(low, last + 1);
    else if (first > actionLast) high = Math.min(high, first - length);
    else throw Error("与另一尝试重叠，不能跨次拼接动作。");
  }
  if (low > high) throw Error("余量会混入另一尝试，无法保持完整单次动作。");
  return { window, visible: { low, high, problem: "" } };
}

export function sameTrialWindow(actual: RetakeWindow, locked: RetakeWindow) {
  return actual?.first === locked.first && actual.actionFirst === locked.actionFirst &&
    actual.actionLast === locked.actionLast && Array.isArray(actual.anchors) &&
    actual.anchors.length === locked.anchors?.length &&
    actual.anchors.every((a, i) => a?.target === locked.anchors?.[i]?.target && a?.source === locked.anchors?.[i]?.source);
}

// Input is ranked within each style. The same performance is a stronger
// comparison than two unrelated winners, even if its seams score slightly worse.
export function pairedTrials<T extends { plan: { takeId:string; attemptId:string; style:RetakeStyle;
  rank:{ difference:number } } }>(ranked: T[]): T[] {
  const paused = ranked.filter(item => item.plan.style === "保留犹豫");
  const direct = ranked.filter(item => item.plan.style === "直接成功");
  const identity = (item: T) => JSON.stringify([item.plan.takeId, item.plan.attemptId]);
  const byAttempt = new Map(direct.map(item => [identity(item), item] as const));
  let score = Infinity, pair: T[] | undefined;
  for (const hold of paused) {
    const straight = byAttempt.get(identity(hold));
    if (!straight) continue;
    const difference = hold.plan.rank.difference + straight.plan.rank.difference;
    if (difference < score) {
      score = difference;
      pair = [hold, straight];
    }
  }
  return pair ?? [...paused.slice(0, 1), ...direct.slice(0, 1)];
}
