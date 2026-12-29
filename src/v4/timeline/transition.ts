import { frameToTick, requireTick, type FrameRate } from "./time";
import { isRetimed } from "./retime";
import type { RenderPlan, VideoRenderSpan } from "./document";

/** A right placement owns this explicitly identified incoming picture transition. */
export interface VideoTransition {
  readonly kind: "dissolve";
  readonly frames: number;
  readonly leftClipId: string;
}
export type VideoTransitionEdit = Omit<VideoTransition, "leftClipId">;
export interface VideoTransitionSpan {
  readonly kind: "dissolve";
  readonly frames: number;
  readonly leftClipId: string;
  readonly rightClipId: string;
  readonly startFrame: number;
  readonly endFrame: number;
  /** Incoming B pre-in handle starts here; it ends at B's original sourceInTick. */
  readonly sourceInTick: number;
}
export interface VideoFrameContributor {
  readonly span: VideoRenderSpan;
  readonly sourceTick: number;
  readonly weightNumerator: number;
  readonly weightDenominator: number;
  /** The source tick is from the incoming pre-in handle, not the primary placement. */
  readonly handle: boolean;
}

/** Each pre-cut range occupies existing presentation frames, never extra film duration.
 * Both participants must be normal 1×, the incoming pre-in source range must exist
 * at nonnegative ticks, and no other transition may overlap.
 */
export function compileTransitions(spans: readonly VideoRenderSpan[], rate: FrameRate): readonly VideoTransitionSpan[] {
  const result: VideoTransitionSpan[] = [];
  for (let i = 0; i < spans.length; i++) {
    const right = spans[i]!;
    const transition = right.transitionIn;
    if (transition === undefined) continue;
    const left = spans[i - 1];
    if (!transition || transition.kind !== "dissolve" || !Number.isSafeInteger(transition.frames) || transition.frames < 2) {
      throw new Error("叠化至少需要两个整数输出帧");
    }
    if (!left || left.clipId !== transition.leftClipId ||
        left.outputStartFrame + left.outputFrames !== right.outputStartFrame) throw new Error("叠化的原相邻剪点已变更");
    if (isRetimed(left.retime) || isRetimed(right.retime)) throw new Error("变速或定格镜头暂不支持叠化");
    if (transition.frames > left.outputFrames) throw new Error("叠化超出左侧镜头长度");
    const startFrame = right.outputStartFrame - transition.frames;
    const sourceInTick = right.sourceInTick - frameToTick(transition.frames, rate);
    if (sourceInTick < 0) throw new Error("叠化需要右侧素材入点前的真实可用源区间");
    requireTick(sourceInTick, "叠化素材入点");
    if (result.at(-1) && result.at(-1)!.endFrame > startFrame) throw new Error("叠化区间不可重叠");
    result.push(Object.freeze({
      kind: "dissolve", frames: transition.frames, leftClipId: left.clipId,
      rightClipId: right.clipId, startFrame, endFrame: right.outputStartFrame, sourceInTick,
    }));
  }
  return Object.freeze(result);
}

/** Renderer validation independently checks that all compiled transitions match the
 * authoritative source/placement data, not just a supplied list of effect windows.
 */
export function validateTransitions(plan: Pick<RenderPlan, "frameRate" | "videoSpans" | "transitions">): void {
  const expected = compileTransitions(plan.videoSpans, plan.frameRate);
  if (!Array.isArray(plan.transitions) || expected.length !== plan.transitions.length) throw new Error("叠化渲染计划与画面片段不一致");
  expected.forEach((a, i) => {
    const b = plan.transitions[i];
    if (!b || a.kind !== b.kind || a.frames !== b.frames || a.leftClipId !== b.leftClipId ||
      a.rightClipId !== b.rightClipId || a.startFrame !== b.startFrame || a.endFrame !== b.endFrame ||
      a.sourceInTick !== b.sourceInTick) throw new Error("叠化渲染计划与画面片段不一致");
  });
}

export function videoFrameContributors(
  plan: RenderPlan, primary: VideoRenderSpan, sourceTick: number, frame: number,
): readonly VideoFrameContributor[] {
  let lo = 0, hi = plan.transitions.length - 1;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const transition = plan.transitions[mid]!;
    if (frame < transition.startFrame) hi = mid - 1;
    else if (frame >= transition.endFrame) lo = mid + 1;
    else {
      const incoming = plan.videoSpans.find((span) => span.clipId === transition.rightClipId);
      if (primary.clipId !== transition.leftClipId || !incoming) throw new Error("叠化渲染计划缺少相邻源");
      const numerator = frame - transition.startFrame, denominator = transition.frames - 1;
      return [
        { span: primary, sourceTick, weightNumerator: denominator - numerator, weightDenominator: denominator, handle: false },
        { span: incoming, sourceTick: transition.sourceInTick + frameToTick(numerator, plan.frameRate),
          weightNumerator: numerator, weightDenominator: denominator, handle: true },
      ];
    }
  }
  return [{ span: primary, sourceTick, weightNumerator: 1, weightDenominator: 1, handle: false }];
}
