import { COPYFILE_EXCL } from "node:constants";
import { copyFile, open, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { frameToTick, sourceFrameAtTick, ticksPerFrame, TICKS_PER_SECOND, type RenderPlan } from "../timeline";
import { probeMedia, type ExportResult, type MediaProbe, type MediaTools, type ResolveMedia } from "../media";
import { checkAbort, filterGraphFileArgs, fingerprint, LOCAL_INPUT_OPTIONS, publishNew, runMedia } from "../media/process";
import { compileOverlay, overlayChannelExpression, overlayTimelineBasis, sampleOverlayFrame, type OverlayPlan, type OverlayRenderClip } from "./domain";

type Source = { path: string; probe: MediaProbe; assetId: string; sha256: string };
export interface PreparedOverlay {
  args: string[];
  filters: string[];
  outputLabel: string;
  assertCurrent(): Promise<void>;
}
function verifyPlan(plan: RenderPlan, overlay: OverlayPlan): void {
  if (overlay.timelineBasis !== overlayTimelineBasis(plan) ||
      JSON.stringify(compileOverlay(overlay.document, plan)) !== JSON.stringify(overlay)) {
    throw new Error("叠加轨主时间线依据已失效，请重新计算");
  }
}
async function currentSource(assetId: string, sha256: string, resolver: ResolveMedia, signal?: AbortSignal): Promise<string> {
  checkAbort(signal);
  const path = await realpath(resolve(await resolver(assetId)));
  if (!(await stat(path)).isFile() || (await fingerprint(path, signal)).sha256 !== sha256) {
    throw new Error("叠加源素材已改变，未发布输出");
  }
  return path;
}
function fit(clip: OverlayRenderClip): string {
  const w = clip.width, h = clip.height;
  // Preserve original alpha, fit display aspect in the box, transparent letterbox.
  return `format=rgba,scale=w='max(2,trunc(min(${w},${h}*dar)/2)*2)':h='max(2,trunc(min(${h},${w}/dar)/2)*2)',setsar=1,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black@0,format=gbrap`;
}
function alpha(expression: string): string {
  return `geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*(${expression})/255'`;
}
function videoSample(
  source: Source, clip: OverlayRenderClip, sourceTick: number,
): { streamIndex: number; frame: number } {
  if (clip.kind === "still") {
    if (source.probe.kind !== "image" || !source.probe.image) throw new Error("静态叠加必须使用已验证的单张图片");
    return { streamIndex: source.probe.image.streamIndex, frame: 0 };
  }
  const v = source.probe.video;
  if (!v || clip.sourceOutTick > source.probe.durationTick) throw new Error("视频叠加源区间越界或不是已验证 CFR 视频");
  const frame = sourceFrameAtTick(sourceTick, v.frameRate);
  if (frame >= v.frameCount) throw new Error("叠加源帧越界");
  return { streamIndex: v.streamIndex, frame };
}

function sourceFilter(
  index: number, source: Source, clip: OverlayRenderClip, plan: OverlayPlan, frame?: number,
): string {
  const step = ticksPerFrame(plan.frameRate);
  if (frame !== undefined) {
    const sample = sampleOverlayFrame(plan, frame);
    if (!sample || sample.clipId !== clip.id) throw new Error("叠加采样与片段不一致");
    const selected = videoSample(source, clip, sample.sourceTick);
    return `[${index}:${selected.streamIndex}]trim=start_frame=${selected.frame}:end_frame=${selected.frame + 1},setpts=PTS-STARTPTS,${fit(clip)},${alpha(String(sample.opacityByte))}`;
  }
  const frames = clip.endFrame - clip.startFrame;
  const first = videoSample(source, clip, clip.sourceInTick);
  const last = videoSample(source, clip, clip.kind === "still" ? 0 : clip.sourceInTick + frameToTick(frames - 1, plan.frameRate));
  let graph = `[${index}:${first.streamIndex}]trim=start_frame=${first.frame}:end_frame=${last.frame + 1}`;
  if (clip.kind === "still") {
    if (frames > 2147483647) throw new Error("静态叠加帧数超出 FFmpeg 精确范围");
    graph += `,tpad=stop_mode=clone:stop=${frames - 1},settb=1/${TICKS_PER_SECOND},setpts=N*${step}`;
  } else {
    const sourceStep = ticksPerFrame(source.probe.video!.frameRate);
    const remainder = clip.sourceInTick - first.frame * sourceStep;
    const fps = `${plan.frameRate.num}/${plan.frameRate.den}`;
    // The extra clone is only a timestamp look-ahead at the next source
    // threshold, then trim to the explicit presentation range.
    graph += `,tpad=stop_mode=clone:stop=1,settb=1/${TICKS_PER_SECOND},setpts=N*${sourceStep}-${remainder},fps=${fps}:round=up:start_time=0,trim=end_frame=${frames}`;
  }
  graph += `,${fit(clip)},${alpha(overlayChannelExpression(clip.keyframes, "alpha", "N"))},settb=1/${TICKS_PER_SECOND},setpts=N*${step}+${clip.startFrame * step}`;
  return graph;
}

/** Prepare a graph for the real export or single settled preview. The eventual
 * renderer can place this before its subtitle filter and single video encode.
 * All V2 source inputs have only video stream mappings; no V2 audio is exposed.
 */
export async function prepareOverlayGraph(
  plan: RenderPlan, overlay: OverlayPlan, baseLabel: string, firstInput: number, staging: string,
  resolver: ResolveMedia, tools: MediaTools, signal?: AbortSignal, frame?: number,
): Promise<PreparedOverlay> {
  plan = structuredClone(plan);
  overlay = structuredClone(overlay);
  verifyPlan(plan, overlay);
  if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(baseLabel) || baseLabel.startsWith("ovr_") ||
      !Number.isSafeInteger(firstInput) || firstInput < 0) throw new Error("叠加滤镜图标识无效");
  const sample = frame === undefined ? undefined : sampleOverlayFrame(overlay, frame);
  const clips = frame === undefined ? overlay.clips : overlay.clips.filter((clip) => clip.id === sample?.clipId);
  const args: string[] = [], filters: string[] = [];
  const snapshots = new Map<string, Source>();
  let outputLabel = baseLabel;
  for (const [i, clip] of clips.entries()) {
    checkAbort(signal);
    const key = JSON.stringify([clip.assetId, clip.sha256]);
    let source = snapshots.get(key);
    if (!source) {
      const path = join(staging, `ovr-source-${snapshots.size}.media`);
      await copyFile(await currentSource(clip.assetId, clip.sha256, resolver, signal), path, COPYFILE_EXCL);
      if ((await fingerprint(path, signal)).sha256 !== clip.sha256) throw new Error("叠加源素材已改变，未发布输出");
      source = { path, probe: await probeMedia(path, tools, signal), assetId: clip.assetId, sha256: clip.sha256 };
      snapshots.set(key, source);
    }
    const input = firstInput + i;
    args.push(...LOCAL_INPUT_OPTIONS, "-i", source.path);
    filters.push(sourceFilter(input, source, clip, overlay, frame) + `[ovr_src_${i}]`);
    const next = `ovr_base_${i}`;
    if (frame === undefined) {
      const at = `round(t*${overlay.frameRate.num}/${overlay.frameRate.den})`;
      const local = `(${at}-${clip.startFrame})`;
      const x = overlayChannelExpression(clip.keyframes, "x2", local);
      const y = overlayChannelExpression(clip.keyframes, "y2", local);
      filters.push(`[${outputLabel}][ovr_src_${i}]overlay=x='2*(${x})':y='2*(${y})':eval=frame:eof_action=pass:repeatlast=0:shortest=0:enable='gte(${at},${clip.startFrame})*lt(${at},${clip.endFrame})'[${next}]`);
    } else {
      filters.push(`[${outputLabel}][ovr_src_${i}]overlay=x=${sample!.x}:y=${sample!.y}:eof_action=pass:repeatlast=0:shortest=0[${next}]`);
    }
    outputLabel = next;
  }
  return { args, filters, outputLabel, async assertCurrent() {
    for (const source of snapshots.values()) await currentSource(source.assetId, source.sha256, resolver, signal);
  } };
}

async function exactBase(path: string, plan: RenderPlan, tools: MediaTools, signal?: AbortSignal): Promise<MediaProbe> {
  const probe = await probeMedia(path, tools, signal);
  if (!probe.video || probe.video.startTick !== 0 || probe.video.frameCount !== plan.totalFrames ||
      probe.durationTick !== plan.totalTicks || probe.video.width !== plan.width || probe.video.height !== plan.height ||
      ticksPerFrame(probe.video.frameRate) !== ticksPerFrame(plan.frameRate)) throw new Error("叠加基准视频与主时间线不一致");
  const data = JSON.parse(await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-show_streams", "-show_entries", "stream=codec_type,codec_name", "-of", "json", path,
  ], signal)) as { streams?: { codec_type?: string; codec_name?: string }[] };
  const video = data.streams?.filter((s) => s.codec_type === "video") ?? [];
  const audio = data.streams?.filter((s) => s.codec_type === "audio") ?? [];
  if (video.length !== 1 || audio.length > 1 || (audio.length === 1 && audio[0]?.codec_name !== "aac")) {
    throw new Error("局部叠加导出要求已渲染单主画面、至多一条 AAC 原始音轨");
  }
  return probe;
}
function sameAudio(a: MediaProbe["audio"], b: MediaProbe["audio"]): boolean {
  return !a && !b || !!a && !!b && a.sampleRate === b.sampleRate && a.channels === b.channels &&
    a.startTick === b.startTick && a.durationTick === b.durationTick;
}

/** Standalone real compositing proof over an already rendered base MP4.
 * AAC packets are copied from base input only. Future direct integration uses
 * prepareOverlayGraph before the existing single encode (avoiding a base re-encode).
 */
export async function renderOverlayMp4(
  basePath: string, plan: RenderPlan, overlay: OverlayPlan, resolver: ResolveMedia,
  outputPath: string, tools: MediaTools, signal?: AbortSignal,
): Promise<ExportResult> {
  plan = structuredClone(plan); overlay = structuredClone(overlay);
  verifyPlan(plan, overlay);
  const base = await realpath(resolve(basePath));
  const identity = await fingerprint(base, signal);
  const baseProbe = await exactBase(base, plan, tools, signal);
  let result: ExportResult | undefined;
  await publishNew(outputPath, ".mp4", signal, async (temporary) => {
    const staging = dirname(temporary);
    const graph = await prepareOverlayGraph(plan, overlay, "base", 1, staging, resolver, tools, signal);
    const step = ticksPerFrame(plan.frameRate), fps = `${plan.frameRate.num}/${plan.frameRate.den}`;
    const script = join(staging, "overlay.ffgraph");
    await writeFile(script, [`[0:v:0]format=yuv420p,settb=1/${TICKS_PER_SECOND},setpts=N*${step}[base]`, ...graph.filters,
      `[${graph.outputLabel}]format=yuv420p[video]`].join(";"), { flag: "wx" });
    await runMedia(tools.ffmpegPath, [
      "-hide_banner", "-nostdin", "-v", "error", "-n", "-filter_complex_threads", "1",
      ...LOCAL_INPUT_OPTIONS, "-i", base, ...graph.args, ...await filterGraphFileArgs(tools.ffmpegPath, script, signal),
      "-map", "[video]", "-map", "0:a:0?", "-r", fps, "-fps_mode", "cfr",
      "-enc_time_base:v", `${plan.frameRate.den}/${plan.frameRate.num}`, "-video_track_timescale", String(TICKS_PER_SECOND),
      "-movie_timescale", String(TICKS_PER_SECOND), "-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p",
      "-c:a", "copy", "-movflags", "+faststart", "-f", "mp4", temporary,
    ], signal);
    const probe = await exactBase(temporary, plan, tools, signal);
    if (!sameAudio(baseProbe.audio, probe.audio)) throw new Error("叠加导出改变了基准音轨，未发布");
    await graph.assertCurrent();
    if ((await fingerprint(base, signal)).sha256 !== identity.sha256) throw new Error("叠加基准素材已改变，未发布");
    result = { path: resolve(outputPath), ...await fingerprint(temporary, signal), probe };
  });
  if (!result) throw new Error("未生成叠加输出");
  return result;
}

/** Settled PNG compositing proof using the same actual source sample, graph fit,
 * quantized placement and alpha as the rendered MP4.
 */
export async function renderOverlayFrame(
  basePngPath: string, plan: RenderPlan, overlay: OverlayPlan, frame: number, resolver: ResolveMedia,
  outputPath: string, tools: MediaTools, signal?: AbortSignal,
): Promise<void> {
  plan = structuredClone(plan); overlay = structuredClone(overlay);
  verifyPlan(plan, overlay);
  sampleOverlayFrame(overlay, frame);
  const base = await realpath(resolve(basePngPath));
  const identity = await fingerprint(base, signal);
  const probe = await probeMedia(base, tools, signal);
  if (!probe.image || probe.image.width !== plan.width || probe.image.height !== plan.height) {
    throw new Error("叠加基准预览必须是一张与主画幅相符的已验证图片");
  }
  await publishNew(outputPath, ".png", signal, async (temporary) => {
    const staging = dirname(temporary);
    const graph = await prepareOverlayGraph(plan, overlay, "base", 1, staging, resolver, tools, signal, frame);
    const script = join(staging, "overlay.ffgraph");
    await writeFile(script, ["[0:v:0]format=yuv420p,setpts=PTS-STARTPTS[base]", ...graph.filters,
      `[${graph.outputLabel}]format=rgb24[video]`].join(";"), { flag: "wx" });
    await runMedia(tools.ffmpegPath, [
      "-hide_banner", "-nostdin", "-v", "error", "-n", "-filter_complex_threads", "1",
      ...LOCAL_INPUT_OPTIONS, "-i", base, ...graph.args, ...await filterGraphFileArgs(tools.ffmpegPath, script, signal),
      "-map", "[video]", "-frames:v", "1", "-an", "-c:v", "png", "-threads", "1", "-f", "image2", temporary,
    ], signal);
    const file = await open(temporary, "r");
    try {
      const header = Buffer.alloc(24);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      if (bytesRead !== 24 || header.subarray(0,8).toString("hex") !== "89504e470d0a1a0a" ||
          header.readUInt32BE(16) !== plan.width || header.readUInt32BE(20) !== plan.height) throw new Error("叠加预览未产生实际 PNG");
    } finally { await file.close(); }
    await graph.assertCurrent();
    if ((await fingerprint(base, signal)).sha256 !== identity.sha256) throw new Error("叠加基准预览已改变，未发布");
  });
}
