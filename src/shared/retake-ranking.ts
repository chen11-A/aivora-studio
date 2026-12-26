import { reviewContext } from "./candidate-review-context";
import { isVideoMediaPath, resolveShotTrimWindow } from "./media-selection";
import { alignedStarts, type RetakeRank, type RetakeWindow, type RetakeChoice } from "./retake-window";
import type { Shot, Take } from "./types/domain";

// Each candidate needs its own, current review. A good mark on the same bytes
// under another take, or a passed beat inside a rejected film, isn't a release.
export function retakeExclusion(projectId: string, shot: Shot, take: Take, base: Take) {
  if (take.shotId !== shot.id || take.kind !== "video" || take.id === base.id ||
      !isVideoMediaPath(take.mediaPath)) return "不属于本镜的可用补片";
  if (take.rejected) return "已标废";
  if (take.inkProtection !== undefined) return "带保护区，请用专用返修";
  if (!take.mediaSha256 || !/^[0-9a-f]{64}$/i.test(take.mediaSha256)) return "来源摘要缺失";
  if (take.mediaSha256.toLowerCase() === base.mediaSha256?.toLowerCase()) return "与底片相同";
  const review = take.candidateReview;
  if (review?.blocked || review?.verdict?.marks.includes("fail")) return "含未通过节拍，整版不参与";
  if (!review?.verdict) return "请先在 A/B 对比篮逐拍审片";
  const { stamp, beats } = reviewContext({ projectId, shot, take });
  if (review.projectId !== projectId || review.takeId !== take.id || review.shotId !== shot.id ||
      review.episodeId !== shot.episodeId || review.mediaSha256.toLowerCase() !== take.mediaSha256.toLowerCase() ||
      review.verdict.stamp !== stamp || review.verdict.marks.length !== beats.length ||
      !review.verdict.marks.every(m => m === "pass")) return "审片依据已变，请重新核对";
  return null;
}

export function retakeJoints(first: number, length: number, targetFirst: number, count: number) {
  const end = targetFirst + length;
  return [
    ...(targetFirst > 1 ? [{base: true, frame: targetFirst - 1}] : []),
    {base: false, frame: first},
    ...(length > 1 ? [{base: false, frame: first + length - 1}] : []),
    ...(end <= count ? [{base: true, frame: end}] : []),
  ];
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
  targetFirst: number, length: number, window: RetakeWindow): RetakeRank[] {
  const count = base.length / stride, frames = patch.length / stride;
  if (![stride, count, frames, targetFirst].every(n => Number.isSafeInteger(n) && n > 0) ||
      targetFirst + length - 1 > count) throw Error("无法核对实际帧和补拍范围。");
  const { low, high, problem } = alignedStarts(frames, length, window);
  if (problem) throw Error(problem);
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
