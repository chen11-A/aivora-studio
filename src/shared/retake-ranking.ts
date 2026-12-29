import { reviewContext } from "./candidate-review-context";
import { isRestrictedRetake } from "./retake-credit";
import { isVideoMediaPath, resolveShotTrimWindow } from "./media-selection";
import { alignedStarts, type RetakeRank, type RetakeWindow, type RetakeChoice } from "./retake-window";
import type { Shot, Take } from "./types/domain";

// Each candidate needs its own, current review. A good mark on the same bytes
// under another take, or a passed beat inside a rejected film, isn't a release.
export function retakeExclusion(projectId: string, shot: Shot, take: Take, base: Take) {
  const issue = retakeMediaIssue(shot, take, base);
  if (issue) return issue;
  const review = take.candidateReview;
  if (review?.blocked || review?.verdict?.marks.includes("fail")) return "含未通过节拍，整版不参与";
  if (!review?.verdict) return "请先在 A/B 对比篮逐拍审片";
  const { stamp, beats } = reviewContext({ projectId, shot, take });
  if (review.projectId !== projectId || review.takeId !== take.id || review.shotId !== shot.id ||
      review.episodeId !== shot.episodeId || review.mediaSha256.toLowerCase() !== take.mediaSha256!.toLowerCase() ||
      review.verdict.stamp !== stamp || review.verdict.marks.length !== beats.length ||
      !review.verdict.marks.every(m => m === "pass")) return "审片依据已变，请重新核对";
  return null;
}

// A limited excerpt release does not remove asset-level restrictions.
export function retakeMediaIssue(shot: Shot, take: Take, base: Take) {
  if (take.shotId !== shot.id || take.kind !== "video" || take.id === base.id ||
      !isVideoMediaPath(take.mediaPath)) return "不属于本镜的可用补片";
  if (take.rejected) return "已标废";
  if (isRestrictedRetake(take)) return restrictedRetakeMessage;
  if (take.inkProtection !== undefined) return "带保护区，请用专用返修";
  if (!take.mediaSha256 || !/^[0-9a-f]{64}$/i.test(take.mediaSha256)) return "来源摘要缺失";
  if (take.mediaSha256.toLowerCase() === base.mediaSha256?.toLowerCase()) return "与底片相同";
  return null;
}

export const restrictedRetakeMessage = "另批片段生成的候选只限本次选版，请回到原版重新试排。";

export function checkDerivation(takes: readonly Take[], take: Take, digest: string) {
  if (isRestrictedRetake(take) || takes.some(t => t.kind === "video" &&
      t.mediaSha256?.toLowerCase() === digest && isRestrictedRetake(t))) throw Error(restrictedRetakeMessage);
}

export function retakeJoints(first: number, length: number, targetFirst: number, count: number,
  range?: RetakeChoice["previewRange"]) {
  const end = targetFirst + length;
  return [
    ...(targetFirst > (range?.first ?? 1) ? [{base: true, frame: targetFirst - 1}] : []),
    {base: false, frame: first},
    ...(length > 1 ? [{base: false, frame: first + length - 1}] : []),
    ...(end <= (range?.last ?? count) ? [{base: true, frame: end}] : []),
  ];
}

// Convert the cut to whole, fully visible source frames. Each candidate start
// shifts both event boundaries by the same amount. Never stretch the event.
export function visibleStarts(shot: Shot, choice: RetakeChoice, range: RetakeWindow, shots?: readonly Shot[]) {
  const bounds = alignedStarts(choice.frames, choice.length, range);
  if (bounds.problem) return bounds;
  const cut = resolveShotTrimWindow(shot);
  const { targetFirst, fps } = choice;
  const trim = (before: number, after: number) => ({
    low: Math.max(bounds.low, targetFirst + range.actionLast -
      Math.floor((cut.trimOutSec - after * cut.playbackRate) * fps + 1e-5)),
    high: Math.min(bounds.high, targetFirst - 1 + range.actionFirst -
      Math.ceil((cut.trimInSec + before * cut.playbackRate) * fps - 1e-5)),
  });
  const usable = trim(0, 0);
  if (usable.low > usable.high) return { ...usable, problem: "当前裁点会截掉必保动作，请先调整范围或换片。" };
  if (!shots) return { ...usable, problem: "" };
  const ordered = shots.filter(s => s.episodeId === shot.episodeId).sort((a,b) => a.orderIndex - b.orderIndex);
  const i = ordered.findIndex(s => s.id === shot.id);
  if (i < 0) return { low: 0, high: -1, problem: "本镜位置已变，请重新选片。" };
  // Conservative upper bound, not a second export planner. The actual handle can
  // be shorter after clamping against the adjacent shot or extending speech.
  const margin = (s?: Shot) => s && (s.seamTransitionType === "dissolve" || s.seamTransitionType === "dip_to_black")
    ? Number(Math.max(.3, Math.min(.8, s.seamTransitionSec ?? .4)).toFixed(2)) : 0;
  const safe = trim(margin(ordered[i-1]), ordered[i+1] ? Math.max(0, margin(shot) - cut.freezeTailSec) : 0);
  return { ...safe, problem: safe.low > safe.high ? "必保动作可能落入转场，已暂停自动推荐。请手动定窗并连看实际剪回。" : "" };
}

// Nominal timeline only. Speech extension, holds and the final mixed cut
// can move the outgoing overlap, so no approval follows from an empty list.
export function retakeVisibility(shots: readonly Shot[], shot: Shot, choice: RetakeChoice, window: RetakeWindow) {
  const ordered = shots.filter(s => s.episodeId === shot.episodeId).sort((a,b) => a.orderIndex - b.orderIndex);
  const i = ordered.findIndex(s => s.id === shot.id);
  const incoming = ordered[i-1];
  const cut = resolveShotTrimWindow(shot);
  const start = (choice.targetFirst - 1 + window.actionFirst - window.first) / choice.fps;
  const end = start + (window.actionLast - window.actionFirst + 1) / choice.fps;
  const warnings: string[] = [];
  if (start < cut.trimInSec - 1e-5 || end > cut.trimOutSec + 1e-5)
    warnings.push("必保动作超出本镜当前裁点，成片可能少动作。");
  const a = (start - cut.trimInSec) / cut.playbackRate;
  const b = (end - cut.trimInSec) / cut.playbackRate;
  if (incoming?.seamTransitionType === "dissolve" && a < (incoming.seamTransitionSec ?? 0.4))
    warnings.push("必保动作可能与前镜溶解重叠。");
  if (i >= 0 && ordered[i+1] && shot.seamTransitionType === "dissolve" &&
      b > cut.effectiveDurationSec - (shot.seamTransitionSec ?? 0.4))
    warnings.push("必保动作可能与后镜溶解重叠。");
  if (cut.playbackRate !== 1 || cut.freezeTailSec || shot.preservedNativeAudio || shot.selectedSpeechTakeId)
    warnings.push("已有变速、定格或独立声音安排。选段仅对齐原片帧，须另核成片节奏和声点。");
  return warnings;
}

// Only compare edges to actual retained neighbours. Never read the footage
// inside the replaced span as a positive reference. Differences are RGB units
// (0..255), not confidence, identity, semantics, optical flow or pass/fail.
export function rankRetakeWindows(base: Uint8Array, patch: Uint8Array, stride: number,
  targetFirst: number, length: number, window: RetakeWindow,
  visible?: ReturnType<typeof visibleStarts>): RetakeRank[] {
  const count = base.length / stride, frames = patch.length / stride;
  if (![stride, count, frames, targetFirst].every(n => Number.isSafeInteger(n) && n > 0) ||
      targetFirst + length - 1 > count) throw Error("无法核对实际帧和补拍范围。");
  const bounds = alignedStarts(frames, length, window);
  if (bounds.problem || visible?.problem) throw Error(bounds.problem || visible?.problem);
  const low = Math.max(bounds.low, visible?.low ?? bounds.low), high = Math.min(bounds.high, visible?.high ?? bounds.high);
  if (low > high) throw Error("无可见的完整动作窗口。");
  const before = targetFirst - 2, after = targetFirst - 1 + length;
  const boundaries = Number(before >= 0) + Number(after < count);
  if (!boundaries) throw Error("全镜都在替换范围内，没有保留邻帧可供排序。请手动选择起帧。");
  function distance(left: number, right: number) {
    let sum = 0;
    for (let i = 0; i < stride; i++) sum += Math.abs(base[left * stride + i]! - patch[right * stride + i]!);
    return sum / stride;
  }
  const ranks: RetakeRank[] = [];
  for (let first = low; first <= high; first++) {
    const head = before >= 0 ? distance(before, first - 1) : 0;
    const tail = after < count ? distance(after, first + length - 2) : 0;
    ranks.push({ first, difference: (head + tail) / boundaries, boundaries });
  }
  return ranks.sort((a,b) => a.difference - b.difference || a.first - b.first).slice(0, 3);
}
