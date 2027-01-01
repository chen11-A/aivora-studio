import { open, realpath, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { compileDialogueDucking, type DialogueDuckingEvidence, frameToTick, mapVideoFrame, sourceFrameAtTick, validateAudioOwnership, validateAudioPan, validateVideoTiming, validateTransitions, type VideoFrameContributor } from "../timeline";
import {
  checkAbort, filterGraphFileArgs, fingerprint, frameTicks, LOCAL_INPUT_OPTIONS, MEDIA_TICKS_PER_SECOND,
  publishNew, runMedia, sampleCeil,
} from "./process";
import { probeMedia } from "./probe";
import { pageShadowGraph } from "./page-shadow";
import { WAVE_INPUT_OPTIONS } from "./wave-input";
import {firstNativeSample,originalSpan} from "../timeline";
import {checkDialogueCoverage} from "./dialogue-coverage";
import { probeHardwareH264Encoder } from "./hw-accel";
import { duckingFilter } from "./ducking-render";
import { prepareSubtitles } from "./subtitle-render";
import { prepareOverlayGraph, type PreparedOverlay } from "../overlay/render";
import { completeLoudnessReport, measureLoudness, validateLoudnessTarget } from "./loudness";
import { prepareLoudnessDelivery } from "./loudness-delivery";
import type {
  ExportResult, MediaExportResult, MediaProbe, MediaRenderOptions, MediaRenderPlan, MediaSpan, MediaTools, ResolveMedia,
} from "./types";

import { appendDissolves, dissolveFilter, fit, letterTrialSpan, requireVideo, videoFilter, videoSampling, type Source, type VideoInfo } from "./video-render";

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
  validateTransitions(plan);
  validateAudioOwnership(plan);
  compileDialogueDucking(plan);
  for (const span of plan.audioSpans) {
    if (![span.sourceInTick, span.sourceOutTick, span.timelineStartTick, span.timelineEndTick]
      .every((v) => Number.isSafeInteger(v) && v >= 0 && v % 5 === 0) ||
      span.sourceOutTick <= span.sourceInTick ||
      span.timelineEndTick - span.timelineStartTick !== span.sourceOutTick - span.sourceInTick ||
      span.timelineEndTick > plan.totalTicks) throw new Error("独立音频必须在样本边界且位于成片时间范围内");
  }
}

/** Stereo balance after the existing source conversion. At center no filter is added,
 * retaining the exact old graph and samples; no cross-feed or gain boost.
 */
function stereoBalanceFilter(panInput?: number): string {
  const pan = validateAudioPan(panInput);
  if (pan === 0) return "";
  const left = pan > 0 ? 1 - pan : 1, right = pan < 0 ? 1 + pan : 1;
  return `,pan=stereo|c0=${left}*c0|c1=${right}*c1`;
}

function audioLength(span: MediaSpan): number {
  return sampleCeil(span.timelineEndTick) - sampleCeil(span.timelineStartTick);
}

function silence(samples: number): string {
  return `anullsrc=r=48000:cl=stereo,atrim=end_sample=${samples},asetpts=N/SR/TB`;
}

function sourceAudio(input: number, source: Source, span: MediaSpan, native: boolean, start=sampleCeil(span.sourceInTick)): string {
  const length = audioLength(span);
  const audio = source.probe.audio;
  if (!audio) {
    if (native) return silence(length);
    throw new Error(`独立音轨缺少音频：${span.assetId}`);
  }
  if (!native && span.sourceOutTick > (source.probe.video ? source.probe.durationTick : audio.durationTick)) {
    throw new Error(`独立音轨源区间越界：${span.assetId}`);
  }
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
  ducking = compileDialogueDucking(plan),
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
        const sound=originalSpan(span);
        const reuse=!!videoInputs&&sound.assetId===span.assetId;
        const source = reuse ? videoInputs![i]! : await load(sound.assetId);
        requireVideo(sound, source);
        if(span.lockedSource&&(await fingerprint(source.path)).sha256!==span.lockedSource.sha256)
          throw Error("保留原声音源内容已经变化，请重新核对剪辑。");
        if (plan.audioMode === "mixed" && !source.probe.audio) {
          throw new Error(`已声明原生音频参与，但素材无音频：${sound.assetId}`);
        }
        if (!reuse) {
          args.push(...LOCAL_INPUT_OPTIONS, "-i", source.path);
          graph = sourceAudio(input++, source, sound, true,firstNativeSample(span));
        } else {
          graph = sourceAudio(i, source, sound, true,firstNativeSample(span));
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

  const envelope = duckingFilter(ducking);
  for (const [i, span] of plan.audioSpans.entries()) {
    const source = await load(span.assetId);
    args.push(...(source.probe.container === "wav" ? WAVE_INPUT_OPTIONS : LOCAL_INPUT_OPTIONS), "-i", source.path);
    const delay = sampleCeil(span.timelineStartTick);
    filters.push(sourceAudio(input++, source, span, false) +
      `,volume=${span.gain ?? 1}:precision=float${stereoBalanceFilter(span.pan)},adelay=${delay}S:all=1,apad=whole_len=${plan.totalAudioSamples48k},atrim=end_sample=${plan.totalAudioSamples48k}${span.role === "ambience" || span.role === "music" ? envelope : ""}[a${i}]`);
    mix.push(`[a${i}]`);
  }
  // Ducking is opt-in for declared independent ambience/music only. No automatic gain normalization, limiter or stem extraction.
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
  const trialSpan = options.letterTrial === undefined ? undefined : letterTrialSpan(plan, options.letterTrial);
  const shadow=options.shadowOverlaySha!==undefined;
  if(shadow&&(!trialSpan?.lockedSource||options.overlay?.clips.length!==1||
      options.overlay.clips[0]?.sha256!==options.shadowOverlaySha))
    throw Error("手影跟随仅可用于已核对校字层的候选试剪。");
  if (options.loudness) validateLoudnessTarget(options.loudness);
  const load = await sourceLoader(resolveMedia, tools, signal);
  if(options.dialogueWindows)await checkDialogueCoverage(plan,options.dialogueWindows,load);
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
      const trial = span === trialSpan ? options.letterTrial : undefined;
      filters.push(videoFilter(i, source, span, plan, trial) + `[v${i}]`);
      videoInputs.push(source);
    }
    const picture = appendDissolves(plan, args, filters, videoInputs);
    let nextInput = picture.nextInput;
    const concatenated = `${picture.labels.join("")}concat=n=${picture.labels.length}:v=1:a=0,settb=1/${MEDIA_TICKS_PER_SECOND},setpts=N*${frameTicks(plan.frameRate)}`;
    let overlay: PreparedOverlay | undefined;
    if (options.overlay) {
      filters.push(concatenated + (shadow?",format=yuv420p,split[base_picture][shade_reference]":"[base_picture]"));
      overlay = await prepareOverlayGraph(plan, options.overlay, "base_picture", nextInput, staging, resolveMedia, tools, signal);
      args.push(...overlay.args);
      filters.push(...overlay.filters);
      // All declared V2 clips are distinct input occurrences, even if they
      // share a copied source. Audio input indexes follow those picture inputs.
      nextInput += options.overlay.clips.length;
      const label=shadow?pageShadowGraph(filters,overlay.outputLabel):overlay.outputLabel;
      filters.push(`[${label}]${subtitle?.filter ?? "null"}[video]`);
    } else {
      filters.push(concatenated + (subtitle ? `,${subtitle.filter}[video]` : "[video]"));
    }
    let normalized: Awaited<ReturnType<typeof prepareLoudnessDelivery>> | undefined;
    if (options.loudness) {
      const master = join(staging, "working-master.wav");
      await renderPcm(plan, async (id) => (await load(id)).path, master, tools, signal);
      normalized = await prepareLoudnessDelivery(master, staging, plan.totalAudioSamples48k,
        options.loudness, tools, (path) => verifyPcm(path, plan, tools, signal), signal);
      args.push(...LOCAL_INPUT_OPTIONS, "-i", normalized.path);
    } else {
      await appendAudioGraph(plan, args, filters, load, nextInput, videoInputs);
    }
    if (overlay || plan.dialogueDucking || needsGraphFile(args,filters)) {
      // Avoid Windows command-line limits for authored keyframes and dialogue intervals.
      const script = join(staging, "render.ffgraph");
      await writeFile(script, filters.join(";"), { flag: "wx" });
      args.push(...await filterGraphFileArgs(tools.ffmpegPath, script, signal));
    } else args.push("-filter_complex", filters.join(";"));
    const hwEncoder = options.preferHardwareEncode ? await probeHardwareH264Encoder(tools, {}, signal) : undefined;
    const videoEncodeArgs = hwEncoder
      ? [...hwEncoder.args]
      : ["-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p"];
    args.push("-map", "[video]", "-map", normalized ? `${nextInput}:a:0` : "[audio]",
      // Explicit CFR gives the MP4 muxer a nominal final sample duration.
      "-r", `${plan.frameRate.num}/${plan.frameRate.den}`, "-fps_mode", "cfr",
      "-enc_time_base:v", `${plan.frameRate.den}/${plan.frameRate.num}`,
      "-video_track_timescale", String(MEDIA_TICKS_PER_SECOND), "-movie_timescale", String(MEDIA_TICKS_PER_SECOND),
      ...videoEncodeArgs,
      ...(normalized ? ["-c:a", "copy"] : ["-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "192k"]), "-movflags", "+faststart", "-f", "mp4");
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
    await overlay?.assertCurrent();
    result = { path: resolve(outputPath), ...await fingerprint(temporary, signal), probe, ...(loudness ? { loudness } : {}) };
  });
  if (!result) throw new Error("导出未产生结果");
  return result;
}

async function verifyPcm(path: string, plan: MediaRenderPlan, tools: MediaTools, signal?: AbortSignal): Promise<MediaProbe> {
  const probe = await probeMedia(path, tools, signal);
  if (probe.kind !== "audio" || probe.container !== "wav" || probe.audio?.codec !== "pcm_f32le" ||
      probe.audio.sampleRate !== 48000 || probe.audio.channels !== 2 ||
      probe.audio.startTick !== 0 || probe.durationTick !== plan.totalAudioSamples48k * 5) {
    throw new Error("PCM 格式或时长不符，未发布输出");
  }
  let samples = 0;
  await runMedia(tools.ffprobePath, [
    "-v", "error", ...WAVE_INPUT_OPTIONS, "-select_streams", "a:0",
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
  return renderPcmGraph(plan, resolveMedia, outputPath, tools, compileDialogueDucking(plan), signal);
}

/** Solo a real independent track without discarding its original dialogue envelope. */
export async function renderIndependentStem(
  plan: MediaRenderPlan, trackId: string, resolveMedia: ResolveMedia, outputPath: string,
  tools: MediaTools, signal?: AbortSignal,
): Promise<ExportResult> {
  plan = structuredClone(plan);
  validatePlan(plan);
  const audioSpans = plan.audioSpans.filter(span => span.trackId === trackId);
  if (!audioSpans.length) throw new Error("独立声音分轨不存在");
  const solo: MediaRenderPlan = { ...plan, audioMode: "tracks", audioSpans,
    videoSpans: plan.videoSpans.map(({ nativeAudio: _native, ...span }) => span) };
  validatePlan(solo);
  return renderPcmGraph(solo, resolveMedia, outputPath, tools, compileDialogueDucking(plan), signal);
}

async function renderPcmGraph(
  plan: MediaRenderPlan, resolveMedia: ResolveMedia, outputPath: string,
  tools: MediaTools, ducking?: DialogueDuckingEvidence, signal?: AbortSignal,
): Promise<ExportResult> {
  const args: string[] = ["-hide_banner", "-nostdin", "-loglevel", "error", "-n", "-filter_complex_threads", "1"];
  const filters: string[] = [];
  await appendAudioGraph(plan, args, filters, await sourceLoader(resolveMedia, tools, signal), 0, undefined, ducking);
  let result: ExportResult | undefined;
  await publishNew(outputPath, ".wav", signal, async (temporary) => {
    if (ducking?.ranges.length || needsGraphFile(args,filters)) {
      const script = join(dirname(temporary), "audio.ffgraph");
      await writeFile(script, filters.join(";"), { flag: "wx" });
      args.push(...await filterGraphFileArgs(tools.ffmpegPath, script, signal));
    } else args.push("-filter_complex", filters.join(";"));
    args.push("-map", "[audio]", "-c:a", "pcm_f32le", "-ar", "48000", "-ac", "2", "-f", "wav");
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
  const load = await sourceLoader(resolveMedia, tools, signal);
  const inputs: { source: Source; video: VideoInfo; index: number; contributor: VideoFrameContributor }[] = [];
  for (const contributor of mapping.contributors) {
    const source = await load(contributor.span.assetId);
    const video = requireVideo(contributor.span, source);
    videoSampling(video, contributor.span, plan);
    const index = sourceFrameAtTick(contributor.sourceTick, video.frameRate);
    if (index >= video.frameCount) throw new Error("预览源帧越界");
    inputs.push({ source, video, index, contributor });
  }
  if (inputs.length !== 1 && inputs.length !== 2) throw new Error("预览叠化贡献者无效");
  await publishNew(outputPath, ".png", signal, async (temporary) => {
    const staging = dirname(temporary);
    const subtitle = options.subtitles ? await prepareSubtitles(options.subtitles, plan, staging, frame) : undefined;
    const subtitleFilter = subtitle
      ? `,settb=1/${MEDIA_TICKS_PER_SECOND},setpts=${mapping.timelineTick},${subtitle.filter},setpts=PTS-STARTPTS` : "";
    const args = ["-hide_banner", "-nostdin", "-nostats", "-loglevel", subtitle ? "verbose" : "error", "-n"];
    const single = (input: typeof inputs[number]) =>
      `trim=start_frame=${input.index}:end_frame=${input.index + 1},setpts=PTS-STARTPTS,${fit(plan)}`;
    let overlay: PreparedOverlay | undefined;
    const pictureFilters: string[] = [];
    const pictureInputs: string[] = [];
    for (const input of inputs) pictureInputs.push(...LOCAL_INPUT_OPTIONS, "-i", input.source.path);
    if (inputs.length === 1) {
      const input = inputs[0]!;
      if (!options.overlay) {
        args.push("-filter_threads", "1", ...pictureInputs, "-map", `0:${input.video.streamIndex}`, "-vf", single(input) + subtitleFilter);
      } else {
        pictureFilters.push(`[0:${input.video.streamIndex}]${single(input)}[base_picture]`);
      }
    } else {
      const a = inputs[0]!, b = inputs[1]!;
      const left = a.contributor, right = b.contributor;
      if (left.handle || !right.handle || left.weightDenominator !== right.weightDenominator ||
          left.weightNumerator + right.weightNumerator !== right.weightDenominator ||
          right.weightNumerator < 0 || right.weightNumerator > right.weightDenominator) throw new Error("叠化预览权重无效");
      pictureFilters.push(`[0:${a.video.streamIndex}]${single(a)}[preview_a]`,
        `[1:${b.video.streamIndex}]${single(b)}[preview_b]`,
        `[preview_a][preview_b]${dissolveFilter(String(right.weightNumerator), right.weightDenominator)}[base_picture]`);
    }
    if (options.overlay) {
      overlay = await prepareOverlayGraph(plan, options.overlay, "base_picture", inputs.length, staging, resolveMedia, tools, signal, frame);
      args.push("-filter_complex_threads", "1", ...pictureInputs, ...overlay.args);
      pictureFilters.push(...overlay.filters, `[${overlay.outputLabel}]null${subtitleFilter}[preview]`);
      args.push("-filter_complex", pictureFilters.join(";"), "-map", "[preview]");
    } else if (inputs.length === 2) {
      args.push("-filter_complex_threads", "1", ...pictureInputs);
      pictureFilters.push(`[base_picture]null${subtitleFilter}[preview]`);
      args.push("-filter_complex", pictureFilters.join(";"), "-map", "[preview]");
    }
    await runMedia(tools.ffmpegPath, [
      ...args, "-frames:v", "1", "-an", "-c:v", "png", "-threads", "1", "-f", "image2", temporary,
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
    await overlay?.assertCurrent();
  });
}

/** Leave room for executable, quoting, codec arguments and the final path.
 * Local edits split spans and can exceed Windows' command-line limit even without overlays. */
export function needsGraphFile(inputs:readonly string[], filters:readonly string[]){
  const estimate=(values:readonly string[])=>values.reduce((sum,s)=>sum+s.length+3,0);
  return estimate(inputs)+estimate(filters)>24000;
}
