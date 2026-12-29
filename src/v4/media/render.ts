import { open, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { frameToTick, mapVideoFrame, sourceFrameAtTick, validateAudioOwnership, validateVideoTiming } from "../timeline";
import {
  checkAbort, fingerprint, frameTicks, LOCAL_INPUT_OPTIONS, MEDIA_TICKS_PER_SECOND,
  publishNew, runMedia, sampleCeil,
} from "./process";
import { probeMedia } from "./probe";
import { prepareSubtitles } from "./subtitle-render";
import { completeLoudnessReport, measureLoudness, normalizeMaster, validateLoudnessTarget } from "./loudness";
import type {
  ExportResult, MediaExportResult, MediaProbe, MediaRenderOptions, MediaRenderPlan, MediaSpan, MediaTools, MediaVideoSpan, ResolveMedia,
} from "./types";

type Source = { path: string; probe: MediaProbe };
type VideoInfo = NonNullable<MediaProbe["video"]>;

function validatePlan(plan: MediaRenderPlan): void {
  const ticks = frameTicks(plan.frameRate);
  if (plan.version !== 1 || plan.ticksPerSecond !== MEDIA_TICKS_PER_SECOND ||
      plan.audioSampleRate !== 48000 || plan.totalFrames < 1 ||
      !Number.isSafeInteger(plan.totalFrames) || frameToTick(plan.totalFrames, plan.frameRate) !== plan.totalTicks ||
      sampleCeil(plan.totalTicks) !== plan.totalAudioSamples48k) {
    throw new Error("渲染计划时间基无效");
  }
  if (![plan.width, plan.height].every((v) => Number.isSafeInteger(v) && v > 0 && v % 2 === 0)) {
    throw new Error("MP4 渲染要求正偶数画布尺寸");
  }
  let cursor = 0;
  for (const span of plan.videoSpans) {
    if (span.outputStartFrame !== cursor || span.timelineStartTick !== cursor * ticks ||
        !Number.isSafeInteger(span.outputFrames) || span.outputFrames < 1 ||
        span.timelineEndTick !== (cursor + span.outputFrames) * ticks ||
        ![span.sourceInTick, span.sourceOutTick].every((v) => Number.isSafeInteger(v) && v >= 0)) {
      throw new Error("主画面渲染必须连续且对齐帧时间轴");
    }
    validateVideoTiming(span, plan.frameRate);
    cursor += span.outputFrames;
  }
  if (cursor !== plan.totalFrames) throw new Error("渲染计划存在画面缺口");
  validateAudioOwnership(plan);
  for (const span of plan.audioSpans) {
    if (![span.sourceInTick, span.sourceOutTick, span.timelineStartTick, span.timelineEndTick]
      .every((v) => Number.isSafeInteger(v) && v >= 0 && v % 5 === 0) ||
      span.sourceOutTick <= span.sourceInTick ||
      span.timelineEndTick - span.timelineStartTick !== span.sourceOutTick - span.sourceInTick ||
      span.timelineEndTick > plan.totalTicks) throw new Error("独立音频必须在样本边界且位于成片时间范围内");
  }
}

function fit(plan: MediaRenderPlan): string {
  const { width: w, height: h } = plan;
  // Use display aspect ratio (including source SAR), not merely stored pixels.
  return `scale=w='max(2,trunc(min(${w},${h}*dar)/2)*2)':h='max(2,trunc(min(${h},${w}/dar)/2)*2)',setsar=1,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,format=yuv420p`;
}

function requireVideo(span: MediaSpan, source: Source): VideoInfo {
  const video = source.probe.video;
  if (!video || span.sourceOutTick > source.probe.durationTick) {
    throw new Error(`画面片段素材无效或源区间越界：${span.assetId}`);
  }
  return video;
}

function audioLength(span: MediaSpan): number {
  return sampleCeil(span.timelineEndTick) - sampleCeil(span.timelineStartTick);
}

function silence(samples: number): string {
  return `anullsrc=r=48000:cl=stereo,atrim=end_sample=${samples},asetpts=N/SR/TB`;
}

function sourceAudio(input: number, source: Source, span: MediaSpan, native: boolean): string {
  const length = audioLength(span);
  const audio = source.probe.audio;
  if (!audio) {
    if (native) return silence(length);
    throw new Error(`独立音轨缺少音频：${span.assetId}`);
  }
  if (!native && span.sourceOutTick > (source.probe.video ? source.probe.durationTick : audio.durationTick)) {
    throw new Error(`独立音轨源区间越界：${span.assetId}`);
  }
  const start = sampleCeil(span.sourceInTick);
  // All placements of a video asset share the first video frame as source origin.
  // Pure audio clips use their first decoded sample as origin.
  const shift = source.probe.video ? Math.round((audio.startTick - source.probe.video.startTick) / 5) : 0;
  const align = shift > 0 ? `,adelay=${shift}S:all=1` :
    shift < 0 ? `,atrim=start_sample=${-shift},asetpts=N/SR/TB` : "";
  if (shift < 0 && sampleCeil(audio.durationTick) <= -shift) {
    return silence(length);
  }
  return `[${input}:${audio.streamIndex}]asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo${align},apad=whole_len=${start + length},atrim=start_sample=${start}:end_sample=${start + length},asetpts=N/SR/TB`;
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

function videoSampling(v: VideoInfo, span: MediaVideoSpan, plan: MediaRenderPlan) {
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

function videoFilter(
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
  return `${trim},settb=1/${MEDIA_TICKS_PER_SECOND},setpts=N*${sourceTicks}-${remainder},tpad=stop_mode=clone:stop=1,fps=${fps}:round=up:start_time=0,trim=end_frame=${span.outputFrames},setpts=PTS-STARTPTS,${fit(plan)}`;
}


async function sourceLoader(
  resolver: ResolveMedia, tools: MediaTools, signal?: AbortSignal,
): Promise<(assetId: string) => Promise<Source>> {
  const sources = new Map<string, Source>();
  return async (assetId) => {
    checkAbort(signal);
    const previous = sources.get(assetId);
    if (previous) return previous;
    const path = await realpath(resolve(await resolver(assetId)));
    const source = { path, probe: await probeMedia(path, tools, signal) };
    sources.set(assetId, source);
    return source;
  };
}

/** Shared float-domain audio graph for lossless evidence and AAC delivery.
 * Native ambience/mixed sound is never classified or split by this renderer.
 */
async function appendAudioGraph(
  plan: MediaRenderPlan, args: string[], filters: string[],
  load: (assetId: string) => Promise<Source>,
  firstNewInput: number, videoInputs?: readonly Source[],
): Promise<void> {
  let input = firstNewInput;
  const mix: string[] = [];
  // The native pieces are contiguous at frame boundaries, with sample-ceil
  // joins and any non-participating occurrence represented by exact silence.
  if (plan.audioMode === "native" || plan.audioMode === "mixed") {
    for (const [i, span] of plan.videoSpans.entries()) {
      const enabled = plan.audioMode === "native" || (span.nativeAudio?.gain ?? 0) > 0;
      let graph = silence(audioLength(span));
      if (enabled) {
        const source = videoInputs?.[i] ?? await load(span.assetId);
        requireVideo(span, source);
        if (plan.audioMode === "mixed" && !source.probe.audio) {
          throw new Error(`已声明原生音频参与，但素材无音频：${span.assetId}`);
        }
        if (!videoInputs) {
          args.push(...LOCAL_INPUT_OPTIONS, "-i", source.path);
          graph = sourceAudio(input++, source, span, true);
        } else {
          graph = sourceAudio(i, source, span, true);
        }
        const gain = span.nativeAudio?.gain ?? 1;
        graph += `,volume=${gain}:precision=float`;
      }
      filters.push(graph + `[native${i}]`);
    }
    const native = plan.videoSpans.map((_, i) => `[native${i}]`).join("");
    filters.push(`${native}concat=n=${plan.videoSpans.length}:v=0:a=1,asetpts=N/SR/TB,atrim=end_sample=${plan.totalAudioSamples48k}[native]`);
    mix.push("[native]");
  }

  for (const [i, span] of plan.audioSpans.entries()) {
    const source = await load(span.assetId);
    args.push(...LOCAL_INPUT_OPTIONS, "-i", source.path);
    const delay = sampleCeil(span.timelineStartTick);
    filters.push(sourceAudio(input++, source, span, false) +
      `,volume=${span.gain ?? 1}:precision=float,adelay=${delay}S:all=1,apad=whole_len=${plan.totalAudioSamples48k},atrim=end_sample=${plan.totalAudioSamples48k}[a${i}]`);
    mix.push(`[a${i}]`);
  }
  // No automatic gain normalization, ducking, limiter or stem extraction.
  // Keep float sample values for exact diagnostics (including overshoots).
  if (mix.length > 1) {
    filters.push(mix.join("") +
      `amix=inputs=${mix.length}:duration=longest:normalize=0,atrim=end_sample=${plan.totalAudioSamples48k},asetpts=N/SR/TB[audio]`);
  } else if (mix.length === 1) {
    filters.push(mix[0] + "anull[audio]");
  } else {
    filters.push(silence(plan.totalAudioSamples48k) + "[audio]");
  }
}

/** Exact CFR hard cuts with one final AAC encode; optional subtitle/loudness
 * settings are explicitly chosen and never alter source media.
 */
export async function exportMp4(
  plan: MediaRenderPlan,
  resolveMedia: ResolveMedia,
  outputPath: string,
  tools: MediaTools,
  signal?: AbortSignal,
  options: MediaRenderOptions = {},
): Promise<MediaExportResult> {
  // Capture all editable input before any await.
  plan = structuredClone(plan);
  options = structuredClone(options);
  validatePlan(plan);
  if (options.loudness) validateLoudnessTarget(options.loudness);
  const load = await sourceLoader(resolveMedia, tools, signal);
  let result: MediaExportResult | undefined;
  await publishNew(outputPath, ".mp4", signal, async (temporary) => {
    const staging = dirname(temporary);
    const subtitle = options.subtitles ? await prepareSubtitles(options.subtitles, plan, staging) : undefined;
    const args: string[] = ["-hide_banner", "-nostdin", "-nostats", "-loglevel", subtitle ? "verbose" : "error", "-n", "-filter_complex_threads", "1"];
    const filters: string[] = [];
    const videoInputs: Source[] = [];
    for (const [i, span] of plan.videoSpans.entries()) {
      const source = await load(span.assetId);
      args.push(...LOCAL_INPUT_OPTIONS, "-i", source.path);
      filters.push(videoFilter(i, source, span, plan) + `[v${i}]`);
      videoInputs.push(source);
    }
    const videos = plan.videoSpans.map((_, i) => `[v${i}]`).join("");
    filters.push(`${videos}concat=n=${plan.videoSpans.length}:v=1:a=0,settb=1/${MEDIA_TICKS_PER_SECOND},setpts=N*${frameTicks(plan.frameRate)}` +
      (subtitle ? `,${subtitle.filter}[video]` : "[video]"));
    let normalized: Awaited<ReturnType<typeof normalizeMaster>> | undefined;
    if (options.loudness) {
      const master = join(staging, "working-master.wav");
      await renderPcm(plan, async (id) => (await load(id)).path, master, tools, signal);
      normalized = await normalizeMaster(master, join(staging, "normalized-master.wav"),
        plan.totalAudioSamples48k, options.loudness, tools, signal);
      await verifyPcm(normalized.path, plan, tools, signal);
      args.push(...LOCAL_INPUT_OPTIONS, "-i", normalized.path);
      filters.push(`[${videoInputs.length}:a]anull[audio]`);
    } else {
      await appendAudioGraph(plan, args, filters, load, videoInputs.length, videoInputs);
    }
    args.push("-filter_complex", filters.join(";"), "-map", "[video]", "-map", "[audio]",
      // Explicit CFR gives the MP4 muxer a nominal final sample duration.
      "-r", `${plan.frameRate.num}/${plan.frameRate.den}`, "-fps_mode", "cfr",
      "-enc_time_base:v", `${plan.frameRate.den}/${plan.frameRate.num}`,
      "-video_track_timescale", String(MEDIA_TICKS_PER_SECOND), "-movie_timescale", String(MEDIA_TICKS_PER_SECOND),
      "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k", "-movflags", "+faststart", "-f", "mp4");
    await runMedia(tools.ffmpegPath, [...args, temporary], signal, undefined, subtitle?.log, subtitle ? staging : undefined);
    subtitle?.assertFont();
    const probe = await probeMedia(temporary, tools, signal);
    const v = probe.video;
    if (!v || v.width !== plan.width || v.height !== plan.height ||
        v.frameCount !== plan.totalFrames || frameTicks(v.frameRate) !== frameTicks(plan.frameRate) ||
        v.startTick !== 0 || probe.durationTick !== plan.totalTicks ||
        !probe.audio || probe.audio.sampleRate !== 48000 || probe.audio.channels !== 2 ||
        probe.audio.startTick !== 0 || probe.audio.durationTick !== plan.totalAudioSamples48k * 5) {
      throw new Error("导出媒体未通过帧与音频时长校验，未发布输出");
    }
    const loudness = normalized && options.loudness ? completeLoudnessReport(normalized.report,
      await measureLoudness(temporary, options.loudness, tools, signal)) : undefined;
    result = { path: resolve(outputPath), ...await fingerprint(temporary, signal), probe, ...(loudness ? { loudness } : {}) };
  });
  if (!result) throw new Error("导出未产生结果");
  return result;
}

async function verifyPcm(path: string, plan: MediaRenderPlan, tools: MediaTools, signal?: AbortSignal): Promise<MediaProbe> {
  const probe = await probeMedia(path, tools, signal);
  if (probe.kind !== "audio" || probe.audio?.sampleRate !== 48000 || probe.audio.channels !== 2 ||
      probe.audio.startTick !== 0 || probe.durationTick !== plan.totalAudioSamples48k * 5) {
    throw new Error("PCM 格式或时长不符，未发布输出");
  }
  let samples = 0;
  await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-select_streams", "a:0",
    "-show_frames", "-show_entries", "frame=nb_samples", "-of", "compact=p=0:nk=0", path,
  ], signal, (line) => {
    const match = /(?:^|\|)nb_samples=(\d+)/.exec(line);
    if (match) samples += Number(match[1]);
  });
  if (samples !== plan.totalAudioSamples48k) throw new Error("PCM 实际解码样本数不符，未发布输出");
  return probe;
}

/** Lossless 48 kHz stereo floating PCM with exact decoded sample evidence.
 * This is a diagnostic/working master, not an AAC sample-equality assertion.
 */
export async function renderPcm(
  plan: MediaRenderPlan, resolveMedia: ResolveMedia, outputPath: string,
  tools: MediaTools, signal?: AbortSignal,
): Promise<ExportResult> {
  plan = structuredClone(plan);
  validatePlan(plan);
  const args: string[] = ["-hide_banner", "-nostdin", "-loglevel", "error", "-n", "-filter_complex_threads", "1"];
  const filters: string[] = [];
  await appendAudioGraph(plan, args, filters, await sourceLoader(resolveMedia, tools, signal), 0);
  args.push("-filter_complex", filters.join(";"), "-map", "[audio]", "-c:a", "pcm_f32le",
    "-ar", "48000", "-ac", "2", "-f", "wav");
  let result: ExportResult | undefined;
  await publishNew(outputPath, ".wav", signal, async (temporary) => {
    await runMedia(tools.ffmpegPath, [...args, temporary], signal);
    const probe = await verifyPcm(temporary, plan, tools, signal);
    result = { path: resolve(outputPath), ...await fingerprint(temporary, signal), probe };
  });
  if (!result) throw new Error("PCM 导出未产生结果");
  return result;
}

/** Settled seek uses the same compiler mapping and pixel normalization as export. */
export async function previewFrame(
  plan: MediaRenderPlan,
  frame: number,
  resolveMedia: ResolveMedia,
  outputPath: string,
  tools: MediaTools,
  signal?: AbortSignal,
  options: MediaRenderOptions = {},
): Promise<void> {
  plan = structuredClone(plan);
  options = structuredClone(options);
  validatePlan(plan);
  const mapping = mapVideoFrame(plan, frame);
  if (!mapping) throw new Error("请求帧不在成片时间线内");
  const source = await (await sourceLoader(resolveMedia, tools, signal))(mapping.span.assetId);
  const video = requireVideo(mapping.span, source);
  videoSampling(video, mapping.span, plan);
  const index = sourceFrameAtTick(mapping.sourceTick, video.frameRate);
  if (index >= video.frameCount) throw new Error("预览源帧越界");
  await publishNew(outputPath, ".png", signal, async (temporary) => {
    const staging = dirname(temporary);
    const subtitle = options.subtitles ? await prepareSubtitles(options.subtitles, plan, staging, frame) : undefined;
    const videoFilter = `trim=start_frame=${index}:end_frame=${index + 1},setpts=PTS-STARTPTS,${fit(plan)}` +
      (subtitle ? `,settb=1/${MEDIA_TICKS_PER_SECOND},setpts=${mapping.timelineTick},${subtitle.filter},setpts=PTS-STARTPTS` : "");
    await runMedia(tools.ffmpegPath, [
      "-hide_banner", "-nostdin", "-nostats", "-loglevel", subtitle ? "verbose" : "error", "-n", "-filter_threads", "1",
      ...LOCAL_INPUT_OPTIONS, "-i", source.path, "-map", `0:${video.streamIndex}`,
      "-vf", videoFilter,
      "-frames:v", "1", "-an", "-c:v", "png", "-threads", "1", "-f", "image2", temporary,
    ], signal, undefined, subtitle?.log, subtitle ? staging : undefined);
    subtitle?.assertFont();
    const file = await open(temporary, "r");
    try {
      const header = Buffer.alloc(24);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      if (bytesRead !== header.length || header.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
          header.readUInt32BE(16) !== plan.width || header.readUInt32BE(20) !== plan.height) {
        throw new Error("预览没有产生有效 PNG");
      }
    } finally {
      await file.close();
    }
  });
}
