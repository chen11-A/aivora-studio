// All editor-visible frame numbers use one-based inclusive ranges.
export type RetakeWindow = { first: number; actionFirst: number; actionLast: number };
export type RetakeChoice = {
  token: string;
  fps: number;
  frames: number;
  length: number;
  targetFirst: number;
  label: string;
};
export type RetakeStep =
  | { kind: "pick" }
  | { kind: "view"; token: string; frame: number }
  | { kind: "commit"; token: string; window: RetakeWindow };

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
  const low = Math.max(1, actionLast - length + 1);
  const high = Math.min(actionFirst, frames - length + 1);
  if (!Number.isSafeInteger(first) || first < low || first > high)
    return "要完整保留动作，补片起帧须在第 " + low + "–" + high + " 帧之间。";
  return null;
}
