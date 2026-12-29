import { mapVideoFrame, sourceFrameAtTick, type VideoFrameContributor } from "../timeline";
import { frameTicks, LOCAL_INPUT_OPTIONS, MEDIA_TICKS_PER_SECOND } from "./process";
import type { MediaProbe, MediaRenderPlan, MediaSpan, MediaVideoSpan } from "./types";

export type Source = { path: string; probe: MediaProbe };
export type VideoInfo = NonNullable<MediaProbe["video"]>;

export function fit(plan: MediaRenderPlan): string {
  const { width: w, height: h } = plan;
  // Use display aspect ratio (including source SAR), not merely stored pixels.
  return `scale=w='max(2,trunc(min(${w},${h}*dar)/2)*2)':h='max(2,trunc(min(${h},${w}/dar)/2)*2)',setsar=1,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,format=yuv420p`;
}

export function requireVideo(span: MediaSpan, source: Source): VideoInfo {
  const video = source.probe.video;
  if (!video || span.sourceOutTick > source.probe.durationTick) {
    throw new Error(`画面片段素材无效或源区间越界：${span.assetId}`);
  }
  return video;
}

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

/** Exact AV rational clock for a forward rational speed. We reduce the
 * denominator and both timestamp offsets together so FFmpeg never rounds
 * the retimed source thresholds before its output-frame sampler.
 */
function speedClock(
  sourceTicks: number, remainder: number, num: number, den: number, inputFrames: number,
): { timeBaseDen: number; stepPts: number; offsetPts: number } {
  const denominator = BigInt(MEDIA_TICKS_PER_SECOND) * BigInt(num);
  const step = BigInt(sourceTicks) * BigInt(den);
  const offset = BigInt(remainder) * BigInt(den);
  const scale = gcd(gcd(step, offset), denominator);
  const timeBaseDen = denominator / scale;
  const stepPts = step / scale, offsetPts = offset / scale;
  // libav rational denominator is signed 32-bit; setpts evaluates expressions
  // as doubles. Do not approximate if an unusual speed cannot be represented.
  if (timeBaseDen > 2147483647n || stepPts * BigInt(inputFrames) + offsetPts > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("当前变速无法以 FFmpeg 精确时间基表示");
  }
  return { timeBaseDen: Number(timeBaseDen), stepPts: Number(stepPts), offsetPts: Number(offsetPts) };
}

export function videoSampling(v: VideoInfo, span: MediaVideoSpan, plan: MediaRenderPlan) {
  const firstMapping = mapVideoFrame(plan, span.outputStartFrame);
  const lastMapping = mapVideoFrame(plan, span.outputStartFrame + span.outputFrames - 1);
  if (!firstMapping || !lastMapping) throw new Error("渲染计划缺少源帧映射");
  const first = sourceFrameAtTick(firstMapping.sourceTick, v.frameRate);
  const last = sourceFrameAtTick(lastMapping.sourceTick, v.frameRate);
  if (first > last || last >= v.frameCount) throw new Error("源帧范围越界");
  const sourceTicks = frameTicks(v.frameRate);
  const remainder = firstMapping.sourceTick - first * sourceTicks;
  const retime = span.retime;
  if (retime?.kind === "hold" && (first !== last || span.outputFrames > 2147483647)) {
    throw new Error("定格帧映射无效或超出 FFmpeg 范围");
  }
  const clock = retime?.kind === "speed" && retime.num !== retime.den
    ? speedClock(sourceTicks, remainder, retime.num, retime.den, last - first + 1) : undefined;
  return { first, last, sourceTicks, remainder, clock };
}

export function videoFilter(
  input: number, source: Source, span: MediaVideoSpan, plan: MediaRenderPlan,
): string {
  const v = requireVideo(span, source);
  const { first, last, sourceTicks, remainder, clock } = videoSampling(v, span, plan);
  const fps = `${plan.frameRate.num}/${plan.frameRate.den}`;
  const retime = span.retime;
  const trim = `[${input}:${v.streamIndex}]trim=start_frame=${first}:end_frame=${last + 1}`;
  if (retime?.kind === "hold") {
    // An explicit hold repeats exactly the one selected decoded frame and
    // assigns presentation PTS on the same output frame grid.
    return `${trim},tpad=stop_mode=clone:stop=${span.outputFrames - 1},settb=1/${MEDIA_TICKS_PER_SECOND},setpts=N*${frameTicks(plan.frameRate)},${fit(plan)}`;
  }
  if (clock) {
    // Clone the EOF sentinel BEFORE resetting timestamps. Its retimed PTS is
    // exactly the following source threshold, supplying the FPS filter's
    // look-ahead; trim to mapped output frames (not additional final content).
    return `${trim},tpad=stop_mode=clone:stop=1,settb=1/${clock.timeBaseDen},setpts=N*${clock.stepPts}-${clock.offsetPts},fps=${fps}:round=up:start_time=0,trim=end_frame=${span.outputFrames},setpts=PTS-STARTPTS,${fit(plan)}`;
  }
  // Existing 1x path. FPS round=up maps each source PTS to its earliest
  // output sample at/after that PTS, with one EOF look-ahead sentinel.
  return linearVideoFilter(trim, sourceTicks, remainder, span.outputFrames, plan);

}


function linearVideoFilter(
  trim: string, sourceTicks: number, remainder: number, frames: number, plan: MediaRenderPlan,
): string {
  const fps = `${plan.frameRate.num}/${plan.frameRate.den}`;
  return `${trim},settb=1/${MEDIA_TICKS_PER_SECOND},setpts=N*${sourceTicks}-${remainder},tpad=stop_mode=clone:stop=1,fps=${fps}:round=up:start_time=0,trim=end_frame=${frames},setpts=PTS-STARTPTS,${fit(plan)}`;
}

function incoming(mapping: ReturnType<typeof mapVideoFrame>): VideoFrameContributor {
  if (!mapping || mapping.contributors.length !== 2 || !mapping.contributors[1]?.handle) {
    throw new Error("叠化缺少真实入点前画面映射");
  }
  return mapping.contributors[1];
}

/** Dissolve samples are straight linear weights over normalized YUV code
 * values (not a claim of optical interpolation or linear-light grading).
 */
export function dissolveFilter(weight: string, denominator: number): string {
  if (!Number.isSafeInteger(denominator) || denominator < 1 || denominator * 255 > Number.MAX_SAFE_INTEGER) {
    throw new Error("叠化权重超出精确像素表达范围");
  }
  return `blend=all_expr='floor((A*(${denominator}-(${weight}))+B*(${weight}))/${denominator})':shortest=1:repeatlast=0`;
}

/** The left placement keeps its original presentation duration. Only its
 * declared tail is blended with B's actual pre-in handle; B's normal placement
 * begins at the existing cut. Audio still uses only the primary placements.
 */
export function appendDissolves(
  plan: MediaRenderPlan, args: string[], filters: string[], videoInputs: readonly Source[],
): { labels: string[]; nextInput: number } {
  let nextInput = videoInputs.length;
  const labels: string[] = [];
  for (const [i, span] of plan.videoSpans.entries()) {
    const transition = plan.transitions.find((item) => item.leftClipId === span.clipId);
    if (!transition) {
      labels.push(`[v${i}]`);
      continue;
    }
    const first = incoming(mapVideoFrame(plan, transition.startFrame));
    const last = incoming(mapVideoFrame(plan, transition.endFrame - 1));
    const rightIndex = plan.videoSpans.findIndex((v) => v.clipId === transition.rightClipId);
    const source = videoInputs[rightIndex];
    if (!source || first.span.clipId !== transition.rightClipId || last.span.clipId !== transition.rightClipId ||
        first.weightNumerator !== 0 || last.weightNumerator !== last.weightDenominator ||
        first.weightDenominator !== transition.frames - 1 || last.weightDenominator !== transition.frames - 1 ||
        first.sourceTick !== transition.sourceInTick || last.sourceTick >= first.span.sourceInTick) {
      throw new Error("叠化贡献者与编译计划不一致");
    }
    const video = requireVideo(first.span, source);
    const firstFrame = sourceFrameAtTick(first.sourceTick, video.frameRate);
    const lastFrame = sourceFrameAtTick(last.sourceTick, video.frameRate);
    if (firstFrame > lastFrame || lastFrame >= video.frameCount) throw new Error("叠化入点前素材范围越界");
    const sourceTicks = frameTicks(video.frameRate);
    const remainder = first.sourceTick - firstFrame * sourceTicks;
    args.push(...LOCAL_INPUT_OPTIONS, "-i", source.path);
    const handle = linearVideoFilter(`[${nextInput++}:${video.streamIndex}]trim=start_frame=${firstFrame}:end_frame=${lastFrame + 1}`,
      sourceTicks, remainder, transition.frames, plan);
    filters.push(handle + `[tr_b${i}]`);
    const prefixFrames = span.outputFrames - transition.frames;
    let a = `v${i}`;
    if (prefixFrames > 0) {
      filters.push(`[v${i}]split=2[tr_prefix_src${i}][tr_tail_src${i}]`);
      filters.push(`[tr_prefix_src${i}]trim=end_frame=${prefixFrames},setpts=PTS-STARTPTS[tr_prefix${i}]`);
      filters.push(`[tr_tail_src${i}]trim=start_frame=${prefixFrames}:end_frame=${span.outputFrames},setpts=PTS-STARTPTS[tr_tail${i}]`);
      labels.push(`[tr_prefix${i}]`);
      a = `tr_tail${i}`;
    }
    // T is the zero-based decoded window presentation PTS. FFmpeg's blend N
    // counter is one-based in tested builds, so use the explicit CFR clock.
    const weight = `round(T*${plan.frameRate.num}/${plan.frameRate.den})`;
    filters.push(`[${a}][tr_b${i}]${dissolveFilter(weight, transition.frames - 1)},trim=end_frame=${transition.frames},setpts=PTS-STARTPTS[tr_out${i}]`);
    labels.push(`[tr_out${i}]`);
  }
  return { labels, nextInput };
}
