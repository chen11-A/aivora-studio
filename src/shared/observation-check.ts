import type { ReviewObservation } from "./types/candidate-video-review";
import type { Shot } from "./types/domain";
import { resolveShotTrimWindow } from "./media-selection";

export function observationIssue(shot: Shot, observations: ReviewObservation[], failed: boolean, duration?: number | null) {
  if (observations.length === 0) return null;
  const { trimInSec, trimOutSec } = resolveShotTrimWindow(shot);
  const end = Math.min(trimOutSec, duration ?? trimOutSec);
  if (!Number.isFinite(end) || observations.some(o => !Number.isFinite(o.at) || o.at < trimInSec || o.at >= end))
    return "实见记录超出剪辑使用的源片区间，请在当前区间重新定位。";
  if (!failed && observations.some(o => o.finding !== "相符"))
    return "存在偏差或待核记录。请复看并更正记录，或将相应节拍标为需返修。";
  return null;
}

export function observationText(rows: ReviewObservation[] = []) {
  if (!rows.length) return "";
  const lines = rows.map(o => "源片 " + o.at.toFixed(3) + " 秒 · " + o.dimension + " · " +
    o.finding + (o.dimension === "声音" ? " · " + o.voice : "") + " · " + o.detail);
  return ["作者实见（未知不作推断，画外音和反应镜不补口型）", ...lines].join("\n");
}
