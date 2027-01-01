import type { LetterResponse } from "./letter-motion";
import type { MediaRenderOptions } from "../media";
import { ticksPerFrame, TICKS_PER_SECOND, type VideoRenderSpan } from "../timeline";

export interface TrialRequest {
  session: string;
  clipId: string;
  basis: string;
}

// All coordinates are relative to the measured window. The first displayable
// project frame at or after each beat is the constraint, never a fractional frame.
export function trialPlan(r: LetterResponse, rate: {num:number;den:number},
  span: Pick<VideoRenderSpan, "clipId"|"assetId"|"outputFrames"|"sourceInTick"|"sourceOutTick">) {
  const m = r.motion;
  if (m.status !== "measured" || !r.rehearsal) throw Error("没有可对比的稳定纸边和已核对的排练节拍。");
  if (span.clipId !== r.clipId || span.assetId !== r.assetId ||
      span.sourceInTick !== r.sourceInTick || span.sourceOutTick !== r.sourceOutTick)
    throw Error("画面或裁点已变，请重新测量。");
  const frameTicks = ticksPerFrame(rate);
  const frame = (sec:number) => Math.ceil((Math.round(sec*TICKS_PER_SECOND)-r.sourceInTick)/frameTicks);
  const mapping: NonNullable<MediaRenderOptions["letterTrial"]> = {
    clipId:r.clipId, first:r.first, last:r.last, sourceStart:m.start, sourceStable:m.stable,
    outputStart:frame(r.rehearsal.startSec), outputStable:frame(r.rehearsal.stopSec),
    outputFrames:span.outputFrames,
  };
  const input = [0,m.start,m.stable,r.last-r.first];
  const output = [0,mapping.outputStart,mapping.outputStable,span.outputFrames-1];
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
