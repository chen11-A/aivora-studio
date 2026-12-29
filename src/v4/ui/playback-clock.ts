import type { FrameRate } from "../timeline";

// Seek inside the presentation interval, not just before a rational boundary.
export function playbackStartSeconds(frame:number,rate:FrameRate):number {
  return frame===0?0:(frame+0.0001)*rate.den/rate.num;
}

/** Actual presented mediaTime is the playback clock, not currentTime or a timer. */
export function playbackFrame(mediaTime:number,rate:FrameRate,totalFrames:number,
  pendingStart:number|null,initialSeekReady:boolean):number|null {
  if(!initialSeekReady||!Number.isFinite(mediaTime)||mediaTime<0||totalFrames<1)return null;
  const frame=Math.min(totalFrames-1,Math.round(mediaTime*rate.num/rate.den));
  // A late pre-seek callback cannot move the playhead backwards. After the
  // seeked event a busy machine may present a later frame; accept that real frame.
  return pendingStart!==null&&frame<pendingStart?null:frame;
}
