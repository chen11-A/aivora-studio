import type { LetterResponse } from "./letter-motion";
import type { MediaRenderOptions } from "../media";
import { ticksPerFrame, TICKS_PER_SECOND, type VideoRenderSpan } from "../timeline";

export interface TrialTiming {
  /** Absolute frame on the original video. A visual mark is not a physical contact measurement. */
  touchFrame?: number;
  /** Optional absolute source frame for a visual cut-in before contact. Audio stays at the original cut. */
  entryFrame?: number;
  waitForStable?: boolean;
}

export interface TrialRequest extends TrialTiming {
  session: string;
  clipId: string;
  basis: string;
}

// All coordinates are relative to the measured window. The first displayable
// project frame at or after each beat is the constraint, never a fractional frame.
export function trialPlan(r: LetterResponse, rate: {num:number;den:number},
  span: Pick<VideoRenderSpan, "clipId"|"assetId"|"outputFrames"|"sourceInTick"|"sourceOutTick">, choice:TrialTiming={}) {
  const m = r.motion;
  if (m.status !== "measured" || !r.rehearsal) throw Error("没有可对比的稳定纸边和已核对的排练节拍。");
  if (span.clipId !== r.clipId || span.assetId !== r.assetId ||
      span.sourceInTick !== r.sourceInTick || span.sourceOutTick !== r.sourceOutTick)
    throw Error("画面或裁点已变，请重新测量。");
  const frameTicks = ticksPerFrame(rate);
  const frame = (sec:number) => Math.ceil((Math.round(sec*TICKS_PER_SECOND)-r.sourceInTick)/frameTicks);
  if (choice.waitForStable!==undefined && typeof choice.waitForStable!=="boolean") throw Error("停稳选择无效。");
  const stable=choice.waitForStable ? Math.max(m.stable,...m.stableRange) : m.stable;
  const hasTouch=choice.touchFrame!==undefined;
  if (hasTouch && (!Number.isSafeInteger(choice.touchFrame) || r.rehearsal.touchSec===undefined))
    throw Error("请核实触纸原片帧号与排练时点。");
  const touch=hasTouch ? {source:choice.touchFrame!-r.first,output:frame(r.rehearsal.touchSec!)} : undefined;
  let leadInOffset=0;
  if (choice.entryFrame!==undefined) {
    if (!touch || !Number.isSafeInteger(choice.entryFrame) ||
        choice.entryFrame<r.first || choice.entryFrame>=choice.touchFrame!)
      throw Error("试剪入点必须在当前源窗内、首次触纸之前。请先标记触纸帧。");
    leadInOffset=choice.entryFrame-r.first;
  }
  const mapping: NonNullable<MediaRenderOptions["letterTrial"]> = {
    clipId:r.clipId, first:r.first, last:r.last, sourceStart:m.start, sourceStable:stable,
    ...(touch?{touch}:{}),...(leadInOffset?{leadInOffset}:{}),
    outputStart:frame(r.rehearsal.startSec), outputStable:frame(r.rehearsal.stopSec),
    outputFrames:span.outputFrames,
  };
  const input = [leadInOffset,...(touch?[touch.source]:[]),m.start,stable,r.last-r.first];
  const output = [0,...(touch?[touch.output]:[]),mapping.outputStart,mapping.outputStable,span.outputFrames-1];
  const speeds = input.slice(1).map((value,i) => {
    const source = value-input[i]!, dest = output[i+1]!-output[i]!;
    const speed = source*rate.num/(r.fps*rate.den*dest);
    if (!Number.isSafeInteger(source) || !Number.isSafeInteger(dest) || source<=0 || dest<=0 ||
        !Number.isFinite(speed) || speed < 0.5 || speed > 2) throw Error("有一段动作越界或超出 0.5–2 倍范围，保留原版。");
    return speed;
  });
  const basis=JSON.stringify([r.projectId,r.revision,r.shotId,r.takeId,r.assetId,r.sha256,r.sourceInTick,
    r.sourceOutTick,r.fps,rate.num,rate.den,mapping]);
  return {mapping,speeds,basis};
}
