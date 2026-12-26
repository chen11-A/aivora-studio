import type { Shot } from "./types/domain";

export function readingTarget(text: string) {
  const count = Array.from(text.replace(/[\s\p{P}]/gu, "")).length;
  return Math.max(2, Math.ceil(count * 2.5) / 10);
}

export function readingHint(shot: Shot, flowSec?: number) {
  const lines = shot.visibleTextConstraint?.trim() ?? "";
  const text = [...lines.matchAll(/[「“『"]([^」”』"]+)[」”』"]/gu)].map(m => m[1]).join("");
  const move = flowSec && shot.performanceSheet?.beats.at(-2)?.timeRange;
  const start = move ? Number(move.match(/^\s*(\d+(?:\.\d+)?)/)?.[1]) : 0;
  const locked = Math.ceil(start * 24 - 1e-8);
  const frames = Math.round(shot.durationSec * 24) - locked;
  if (flowSec && (!Number.isFinite(start) || frames <= 0)) return "请核对保留区间，无法估计末段。";
  const available = flowSec ? frames / 24 : shot.durationSec;
  const pre = flowSec ? "保留 " + locked + " 帧，可改 " + frames + " 帧（" + available.toFixed(3) +
    " 秒）。若回片 " + flowSec + " 秒，平均约 " + (flowSec / available).toFixed(2) + " 倍速。" : "";
  if (!text) return pre + (lines ? "请用「」标出完整可读原文以估计阅读时间。" : "");
  const target = readingTarget(text);
  const gap = target - available;
  return pre + "原文「" + text + "」预计需 " + target + " 秒。" +
    (gap > 0.0001 ? "即使全程显字仍差 " + gap.toFixed(3) + " 秒，请确认是否调整节拍或改用本地叠字。"
      : "遮挡和逐步显字会缩短窗口，请原速连看。");
}
