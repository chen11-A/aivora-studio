import { frameToTick, requireTick, ticksPerFrame, type FrameRate } from "./time";
import type { VideoRenderSpan } from "./document";

export type VideoRetime =
  | { readonly kind: "speed"; readonly num: number; readonly den: number }
  | { readonly kind: "hold"; readonly outputFrames: number };

type SourceTiming = { readonly sourceInTick: number; readonly sourceOutTick: number; readonly retime?: VideoRetime };
function safe(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("变速时间超出安全范围");
  return Number(value);
}
function positive(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError("变速参数必须为正整数");
}
function checkRetime(retime?: VideoRetime): void {
  if (retime === undefined) return;
  if (!retime || typeof retime !== "object") throw new Error("变速参数无效");
  if (retime.kind === "speed") { positive(retime.num); positive(retime.den); }
  else if (retime.kind === "hold") positive(retime.outputFrames);
  else throw new Error("变速模式不支持");
}
/** 1× (including an explicit equal rational) is ordinary linear timing. */
export function isRetimed(retime?: VideoRetime): boolean {
  checkRetime(retime);
  return !!retime && (retime.kind === "hold" || retime.num !== retime.den);
}
/** Duration is explicit presentation time; a hold keeps the first source tick only. */
export function videoDurationTick(clip: SourceTiming, frameRate: FrameRate): number {
  requireTick(clip.sourceInTick, "素材入点");
  requireTick(clip.sourceOutTick, "素材出点");
  const sourceDuration = clip.sourceOutTick - clip.sourceInTick;
  if (sourceDuration <= 0) throw new RangeError("片段源区间必须为非空半开区间");
  const { retime } = clip;
  checkRetime(retime);
  let duration = sourceDuration;
  if (retime?.kind === "hold") duration = frameToTick(retime.outputFrames, frameRate);
  else if (retime?.kind === "speed") {
    const numerator = BigInt(sourceDuration) * BigInt(retime.den);
    const denominator = BigInt(retime.num);
    if (numerator % denominator !== 0n) throw new RangeError("变速后的时长无法精确表达为整数 tick");
    duration = safe(numerator / denominator);
  }
  if (duration <= 0 || duration % ticksPerFrame(frameRate) !== 0) throw new RangeError("画面出点未对齐时间基（变速后需整帧时长）");
  return duration;
}

export function validateVideoTiming(span: VideoRenderSpan, frameRate: FrameRate): void {
  const duration = videoDurationTick(span, frameRate);
  requireTick(span.timelineStartTick, "画面入点");
  requireTick(span.timelineEndTick, "画面出点");
  requireTick(span.outputStartFrame, "输出起始帧");
  requireTick(span.outputFrames, "输出帧数");
  if (span.timelineStartTick !== frameToTick(span.outputStartFrame, frameRate) ||
      duration !== frameToTick(span.outputFrames, frameRate) ||
      duration !== span.timelineEndTick - span.timelineStartTick) throw new Error("画面呈现区间与变速映射不符");
  if (isRetimed(span.retime) && (span.nativeAudio?.gain ?? 0) > 0) {
    throw new Error("变速或定格不支持原声自动拉伸，请先明确静音、替换或使用独立音轨");
  }
}

/** Source sample time for a presentation offset (not rounded to source CFR frame index). */
export function sourceTickAtOffset(span: VideoRenderSpan, offsetTick: number): number {
  requireTick(offsetTick, "呈现偏移");
  if (offsetTick >= span.timelineEndTick - span.timelineStartTick) throw new RangeError("呈现偏移超出画面片段");
  const retime = span.retime;
  checkRetime(retime);
  const offset = retime?.kind === "hold" ? 0 : retime?.kind === "speed"
    ? safe(BigInt(offsetTick) * BigInt(retime.num) / BigInt(retime.den)) : offsetTick;
  const tick = requireTick(span.sourceInTick + offset, "素材采样时间");
  if (tick >= span.sourceOutTick) throw new Error("变速采样超出素材区间");
  return tick;
}
export interface MappedSourceRange {
  readonly sourceInTick: number; readonly sourceOutTick: number;
  readonly startTick: number; readonly endTick: number;
}
/** Inverse mapping of a half-open source cue to presentation ticks.
 * For floor(t*num/den), the first presentation tick sampling source offset s
 * is ceil(s*den/num); a hold visibly displays only sourceInTick.
 */
export function mapSourceRangeToPresentation(
  span: VideoRenderSpan, sourceInTick: number, sourceOutTick: number,
): MappedSourceRange | null {
  requireTick(sourceInTick, "源区间入点"); requireTick(sourceOutTick, "源区间出点");
  if (sourceOutTick <= sourceInTick) throw new RangeError("源区间必须非空");
  const low = Math.max(sourceInTick, span.sourceInTick);
  const high = Math.min(sourceOutTick, span.sourceOutTick);
  if (high <= low) return null;
  const retime = span.retime;
  checkRetime(retime);
  if (retime?.kind === "hold") {
    if (low !== span.sourceInTick) return null;
    return { sourceInTick: low, sourceOutTick: low + 1, startTick: span.timelineStartTick, endTick: span.timelineEndTick };
  }
  const inverse = (tick: number) => {
    const offset = tick - span.sourceInTick;
    if (retime?.kind !== "speed") return offset;
    return safe((BigInt(offset) * BigInt(retime.den) + BigInt(retime.num - 1)) / BigInt(retime.num));
  };
  const startTick = requireTick(span.timelineStartTick + inverse(low), "字幕呈现入点");
  const endTick = requireTick(span.timelineStartTick + inverse(high), "字幕呈现出点");
  return endTick > startTick ? { sourceInTick: low, sourceOutTick: high, startTick, endTick } : null;
}
