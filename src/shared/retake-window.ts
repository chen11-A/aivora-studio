// All editor-visible frame numbers use one-based inclusive ranges.
// target is relative to the replacement window, including its first frame.
export type RetakeAnchor = { source: number; target: number };
export type RetakeWindow = { first: number; actionFirst: number; actionLast: number; anchors?: RetakeAnchor[] };
export type RetakeSource = { takeId: string; sha: string; revision: number; confirmedLocalUse: true };
export type RetakeRank = { first: number; difference: number; boundaries: number };
export type RetakeCue = { event: "contact" | "motion"; baseFrame: number };
export type RetakeStyle = "保留犹豫" | "直接成功";
export type RetakePlan = {
  style: RetakeStyle; attemptId: string; action: string; window: RetakeWindow; rank: RetakeRank;
  version: number; takeId: string; attemptNumber: number; limited: boolean; contact: number; motion: number;
};
export type RetakeTrial = RetakePlan & { choice: RetakeChoice; videoUrl: string };
export type RetakeTrials = {
  clips: RetakeTrial[]; ranked: RetakePlan[]; gaps: string[];
  durationSec: number; sound: string;
};
export type RetakeChoice = {
  token: string;
  fps: number;
  frames: number;
  length: number;
  targetFirst: number;
  label: string;
  baseFrames?: number;
  previewRange?: { first: number; last: number };
  source?: RetakeSource;
  ranked?: RetakeRank[];
};
export type RetakeStep =
  | { kind: "pick"; source?: RetakeSource }
  | { kind: "rehearse"; sources: RetakeSource[]; action: string; cues: RetakeCue[]; scope: string }
  | { kind: "discard"; tokens: string[] }
  | { kind: "rank"; token: string; window: RetakeWindow }
  | { kind: "view"; token: string; frame: number; base?: boolean }
  | { kind: "commit"; token: string; window: RetakeWindow; checkedContinuity?: boolean; watchedTrial?: boolean };

export function retakeWindowIssue(frames: number, length: number, window?: RetakeWindow) {
  if (!Number.isSafeInteger(frames) || !Number.isSafeInteger(length) || length < 1 || frames < length)
    return "补片不足目标帧数，原速无法填满。请换片或重新选择目标，不补帧、不变速。";
  if (!window) return "请指定补片起帧和必须完整保留的动作首尾帧。";
  const { first, actionFirst, actionLast } = window;
  if (![actionFirst, actionLast].every(n => Number.isSafeInteger(n) && n >= 1 && n <= frames) ||
      actionLast < actionFirst) return "请从补片标出必须保留的首帧和末帧，含两端。";
  if (actionLast - actionFirst + 1 > length)
    return "原速无解。夹住至停留等必保动作比目标多 " + (actionLast - actionFirst + 1 - length) +
      " 帧，请另选补片或重新确认目标范围，不会压缩动作。";
  const bounds = alignedStarts(frames, length, window);
  if (bounds.problem) return bounds.problem;
  const {low, high} = bounds;
  if (!Number.isSafeInteger(first) || first < low || first > high)
    return "按完整动作和标记，原速补片起帧须在第 " + low + "–" + high + " 帧之间。";
  return null;
}

export function alignedStarts(frames: number, length: number, window: RetakeWindow) {
  const { actionFirst, actionLast, anchors = [] } = window;
  const bad = (problem: string) => ({low: 0, high: -1, problem});
  if (![frames, length, actionFirst, actionLast].every(Number.isSafeInteger) || length < 1 ||
      length > frames || actionFirst < 1 || actionLast < actionFirst || actionLast > frames ||
      actionLast - actionFirst + 1 > length) return bad("请核对必保范围和目标帧数。");
  if (!Array.isArray(anchors) || anchors.length > 2) return bad("请最多标记两个声画对齐点。");
  let low = Math.max(1, actionLast - length + 1);
  let high = Math.min(actionFirst, frames - length + 1);
  for (const pair of anchors) {
    if (!pair || !Number.isSafeInteger(pair.source) || !Number.isSafeInteger(pair.target) ||
        pair.source < 1 || pair.source > frames || pair.target < 1 || pair.target > length)
      return bad("请核对每个补片动作帧和底片声点，均应在选定范围内。");
    const required = pair.source - pair.target + 1;
    if (required < low || required > high)
      return bad("原速无解。声点要求从补片第 " + required + " 帧开始，与当前可选范围 " + low + "–" + high +
        " 冲突。请复核标记或另选片段，未改动速度和声音。");
    low = high = required;
  }
  return {low, high, problem: ""};
}
