import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalJson } from "../core/json";
import { probeMedia, type MediaProbe, type MediaTools, type ResolveMedia } from "../media";
import { checkAbort, fingerprint, flushFile, LOCAL_INPUT_OPTIONS, publishNew, runMedia } from "../media/process";
import { isRetimed, ticksPerFrame, type RenderPlan } from "../timeline";
import { exportOtioPackage, verifyOtioPackage, type OtioOptions } from "./index";
import { AV_STEM_LIMITATIONS, AV_NORMALIZED_LIMITATIONS, applyAvStemTimeline, createAvStemEvidence, isNormalizedAvEvidence, requireStemPlan,
  type AvStemEvidence, type StrictAvStemEvidence, type NormalizedAvStemEvidence } from "./kdenlive-stem-support";

/**
 * Explicit, opt-in candidate for Kdenlive 26.12's source-offset import issue.
 * It is distinct from generic OTIO; exact selected picture intervals become
 * zero-in-point lossless derivatives. Original standard package stays intact.
 */
const LIMITATIONS = [
  "独立的 Kdenlive 兼容候选；仅针对零入点无损画面代理，不替换通用 OTIO。",
  "仅无音轨的 YUV420P 逐行、同画幅同 CFR 帧率硬切；不支持变速、叠化、字幕（含内嵌 Closed Captions）、音频或复杂效果。",
  "代理只含已采用源区间，不能直接向区间外延长；原素材和原始 OTIO 保存在 original 中。",
  "无损 H.264 MP4 代理会增加空间占用和本地处理时间；逐帧解码像素和展示时长校验，不代表接收端已完整创作验收。",
] as const;
const digest = /^[a-f0-9]{64}$/;
const shaText = (s: string) => createHash("sha256").update(s).digest("hex");
const proxyPath = (index: number) => `proxies/${String(index + 1).padStart(6, "0")}.mp4`;
type OriginalMedia = { assetId: string; path: string; sha256: string; byteLength: number; probe: MediaProbe };
export type OriginalManifest = { timelineSha256: string; plan: RenderPlan; media: OriginalMedia[] };
type FrameEvidence = { count: number; orderedFrameMd5Sha256: string };
type PresentationEvidence = {
  timeBase: string; startPts: number; frameDurationTs: number; durationTs: number; frameCount: number;
};
type ProxyOccurrence = {
  clipId: string; assetId: string; originalPath: string; originalSha256: string;
  sourceInFrame: number; sourceOutFrameExclusive: number; timelineStartFrame: number; frameCount: number;
  path: string; sha256: string; byteLength: number; decoded: FrameEvidence; presentation: PresentationEvidence;
};
type ExactManifest = {
  schema: "aivora-kdenlive-exact-video-v2"; originalPackage: "original"; originalManifestSha256: string;
  originalTimelineSha256: string; timelineSha256: string; receivingClient: "not-tested";
  limitations: readonly string[]; originalMediaBytes: number; proxyBytes: number; occurrences: ProxyOccurrence[];
};
type ExactAvManifest = Omit<ExactManifest, "schema"> & ({ schema: "aivora-kdenlive-exact-av-stems-v1"; audio: StrictAvStemEvidence } |
  { schema: "aivora-kdenlive-exact-av-stems-v2"; audio: NormalizedAvStemEvidence });
type PackageManifest = ExactManifest | ExactAvManifest;
type Variant = "video" | "av";
const isAvSchema = (schema: string) => schema === "aivora-kdenlive-exact-av-stems-v1" || schema === "aivora-kdenlive-exact-av-stems-v2";
const limitationsFor = (variant: Variant, normalized = false) => variant === "video" ? LIMITATIONS :
  normalized ? AV_NORMALIZED_LIMITATIONS : AV_STEM_LIMITATIONS;
type Rational = { value: number; rate: number; OTIO_SCHEMA: string };
type TimeRange = { start_time: Rational; duration: Rational; OTIO_SCHEMA: string };
type CanonicalClip = {
  name: string; OTIO_SCHEMA: string; source_range: TimeRange; metadata: Record<string, unknown>;
  media_references: { DEFAULT_MEDIA: { target_url: string; name: string; available_range: TimeRange } };
};
export type CanonicalTimeline = {
  metadata: Record<string, unknown>;
  tracks: { children: { kind: string; name: string; children: CanonicalClip[] }[] };
};
export interface KdenliveExactVideoPackageResult {
  directory: string; timelinePath: string; manifestPath: string; originalPackagePath: string;
  receivingClient: "not-tested"; proxyCount: number; originalMediaBytes: number; proxyBytes: number;
  limitations: readonly string[];
}

export interface KdenliveExactAvStemPackageResult extends KdenliveExactVideoPackageResult {
  stemCount: number; stemBytes: number;
}

function requirePlan(plan: RenderPlan, options: OtioOptions | undefined, variant: Variant): void {
  if ((plan.audioMode !== "tracks" && plan.audioMode !== "mixed") || (variant === "video" && plan.audioSpans.length) ||
      plan.videoSpans.some(s => s.nativeAudio) || plan.dialogueDucking) {
    throw new Error(variant === "video" ? "Kdenlive 精确画面兼容包暂不支持任何音频或混音；请使用通用 OTIO 原包。" :
      "Kdenlive 整轨兼容包暂不支持原声混合、对白优先包络或其他混音；请使用通用 OTIO 原包。");
  }
  if (variant === "av") requireStemPlan(plan);
  if (plan.transitions.length || plan.videoSpans.some(s => s.transitionIn || isRetimed(s.retime)) || options?.unsupportedFeatures?.length) {
    throw new Error("Kdenlive 精确画面兼容包暂不支持转场、变速、字幕或其他效果；不会静默丢失。");
  }
}

function requireVideo(probe: MediaProbe, plan: RenderPlan) {
  const v = probe.video;
  if (probe.kind !== "video" || !v || probe.audio || v.startTick !== 0 ||
      v.width !== plan.width || v.height !== plan.height ||
      v.frameRate.num * plan.frameRate.den !== plan.frameRate.num * v.frameRate.den) {
    throw new Error("Kdenlive 精确画面兼容包仅支持无音频、零起点、与工程同画幅同 CFR 帧率的视频。");
  }
  return v;
}

type RawVideo = {
  codec_type?: string; codec_name?: string; pix_fmt?: string; field_order?: string; sample_aspect_ratio?: string;
  color_range?: string; color_space?: string; color_primaries?: string; color_transfer?: string; chroma_location?: string;
  tags?: Record<string, string>; side_data_list?: unknown[]; closed_captions?: number;
  time_base?: string; start_pts?: number | string; duration_ts?: number | string;
};
type PictureDescription = { range: string; space: string; primaries: string; transfer: string; chroma: string; sampleAspect: string };
const value = (v?: string) => !v || v === "unknown" || v === "N/A" ? "unspecified" : v;
function hasTimecodeOrRotation(tags?: Record<string, string>): boolean {
  return Object.keys(tags ?? {}).some(k => /^(timecode|rotate|rotation)$/i.test(k));
}
const rejectClosedCaptions = () => new Error("Kdenlive 精确画面兼容包暂不支持内嵌字幕（Closed Captions）；请使用通用 OTIO 原包。");
async function inspectPicture(path: string, tools: MediaTools, signal?: AbortSignal, scanSourceCaptions = false): Promise<{picture: PictureDescription; stream: RawVideo}> {
  const data = JSON.parse(await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-show_streams", "-show_format", "-of", "json", path,
  ], signal)) as { streams?: RawVideo[]; format?: { tags?: Record<string, string> } };
  const v = data.streams?.[0];
  if (v?.closed_captions === 1) throw rejectClosedCaptions();
  if (data.streams?.length !== 1 || v?.codec_type !== "video" || v.pix_fmt !== "yuv420p" ||
      v.field_order !== "progressive" ||
      (value(v.sample_aspect_ratio) !== "unspecified" && v.sample_aspect_ratio !== "1:1") ||
      hasTimecodeOrRotation(v.tags) || hasTimecodeOrRotation(data.format?.tags) || v.side_data_list?.length) {
    throw new Error("Kdenlive 精确画面兼容包暂不支持非 YUV420P 逐行方形像素、时间码、旋转、附加数据流或额外显示元数据。");
  }
  if (scanSourceCaptions) {
    // A valid H.264 stream can carry A53 payloads only in decoded frame
    // side data; ffprobe's stream flag may still be zero. Read line by
    // line so a long video cannot expand into one unbounded JSON object.
    // Ordinary encoder user-data/SEI is not the embedded-caption format.
    await runMedia(tools.ffprobePath, [
      "-v", "error", ...LOCAL_INPUT_OPTIONS, "-select_streams", "v:0",
      "-show_frames", "-show_entries", "frame=best_effort_timestamp:frame_side_data=side_data_type",
      "-of", "compact=p=0:nk=0", path,
    ], signal, line => {
      if (/side_data_type=ATSC A53 Part 4 Closed Captions(?:\||$)/i.test(line)) throw rejectClosedCaptions();
    });
  }
  return { picture: { range: value(v.color_range), space: value(v.color_space), primaries: value(v.color_primaries),
    transfer: value(v.color_transfer), chroma: value(v.chroma_location), sampleAspect: value(v.sample_aspect_ratio) }, stream: v };
}

const rejectPresentation = () => new Error("Kdenlive 兼容代理未通过逐帧实际展示时长校验；请保留原包重新生成。");
function presentationInteger(v: unknown): number {
  const n = Number(v);
  if (!/^\d+$/.test(String(v)) || !Number.isSafeInteger(n)) throw rejectPresentation();
  return n;
}
function presentationStep(timeBase: string, fps: RenderPlan["frameRate"]): number {
  if (!/^\d+\/\d+$/.test(timeBase)) throw rejectPresentation();
  const [baseNum, baseDen] = timeBase.split("/").map(presentationInteger);
  if (!baseNum || !baseDen) throw rejectPresentation();
  const numerator = BigInt(fps.den) * BigInt(baseDen);
  const denominator = BigInt(fps.num) * BigInt(baseNum);
  if (numerator % denominator !== 0n) throw rejectPresentation();
  const step = Number(numerator / denominator);
  if (!Number.isSafeInteger(step) || step <= 0) throw rejectPresentation();
  return step;
}
function assertPresentationEvidence(evidence: PresentationEvidence | undefined, fps: RenderPlan["frameRate"], count: number) {
  if (!evidence || evidence.startPts !== 0 || evidence.frameCount !== count) throw rejectPresentation();
  const step = presentationStep(evidence.timeBase, fps);
  if (evidence.frameDurationTs !== step || !Number.isSafeInteger(evidence.durationTs) ||
      BigInt(evidence.durationTs) !== BigInt(count) * BigInt(step)) throw rejectPresentation();
}

/** Decode presentation timestamps AND actual sample durations. Counting decoded
 * frames alone misses a valid MP4 sample table whose last sample has duration 0. */
async function inspectPresentation(path: string, stream: RawVideo, fps: RenderPlan["frameRate"], count: number,
  tools: MediaTools, signal?: AbortSignal): Promise<PresentationEvidence> {
  const timeBase = stream.time_base ?? "";
  const step = presentationStep(timeBase, fps);
  const startPts = presentationInteger(stream.start_pts);
  const durationTs = presentationInteger(stream.duration_ts);
  let frames = 0;
  await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-select_streams", "v:0",
    "-show_frames", "-show_entries", "frame=best_effort_timestamp,duration,pkt_duration", "-of", "compact=p=0:nk=0", path,
  ], signal, line => {
    const pts = /(?:^|\|)best_effort_timestamp=([^|\r]+)/.exec(line)?.[1];
    if (pts === undefined) {
      if (line.includes("best_effort_timestamp")) throw rejectPresentation();
      return; // supplemental frame side-data rows are not frames
    }
    const duration = /(?:^|\|)duration=([^|\r]+)/.exec(line)?.[1];
    const packetDuration = /(?:^|\|)pkt_duration=([^|\r]+)/.exec(line)?.[1];
    const frameDuration = presentationInteger(duration ?? packetDuration);
    if (frameDuration !== step || (packetDuration !== undefined && presentationInteger(packetDuration) !== step) ||
        presentationInteger(pts) !== frames * step) throw rejectPresentation();
    frames++;
  });
  const actual = { timeBase, startPts, frameDurationTs: step, durationTs, frameCount: frames };
  assertPresentationEvidence(actual, fps, count);
  return actual;
}

// Keep only source-declared values. An unspecified range is not guessed
// from YUV420P, and the strict probe equality check still rejects changes.
function pictureArgs(p: PictureDescription): string[] {
  const values = [["-color_range", p.range], ["-colorspace", p.space], ["-color_primaries", p.primaries],
    ["-color_trc", p.transfer], ["-chroma_sample_location", p.chroma]];
  return values.flatMap(([key, v]) => v === "unspecified" ? [] : [key!, v!]);
}

function sourceRange(plan: RenderPlan, index: number) {
  const s = plan.videoSpans[index]!;
  const t = ticksPerFrame(plan.frameRate);
  if ([s.sourceInTick, s.sourceOutTick].some(v => v % t !== 0) ||
      (s.sourceOutTick - s.sourceInTick) / t !== s.outputFrames) {
    throw new Error("Kdenlive 兼容代理不能接受非帧对齐源区间或隐式变速。");
  }
  return { start: s.sourceInTick / t, end: s.sourceOutTick / t, frameCount: s.outputFrames };
}

async function frameEvidence(path: string, tools: MediaTools, streamIndex: number, interval: {start: number; end: number} | undefined,
  signal?: AbortSignal): Promise<FrameEvidence> {
  const hash = createHash("sha256");
  let count = 0;
  const filter = interval ? ["-vf", `trim=start_frame=${interval.start}:end_frame=${interval.end},setpts=PTS-STARTPTS`] : [];
  await runMedia(tools.ffmpegPath, [
    "-v", "error", "-nostdin", ...LOCAL_INPUT_OPTIONS, "-noautorotate", "-i", path,
    "-map", `0:${streamIndex}`, ...filter, "-c:v", "rawvideo", "-pix_fmt", "yuv420p",
    "-threads", "1", "-f", "framemd5", "-",
  ], signal, line => {
    if (!line.trim() || line.startsWith("#")) return;
    const columns = line.split(",").map(s => s.trim());
    if (columns.length !== 6 || !/^\d+$/.test(columns[4]!) || !/^[a-f0-9]{32}$/i.test(columns[5]!)) {
      throw new Error("解码帧证据格式无效。");
    }
    hash.update(columns[4]! + ":" + columns[5]!.toLowerCase() + "\n");
    count++;
  });
  return { count, orderedFrameMd5Sha256: hash.digest("hex") };
}

function inventoryBytes(media: OriginalMedia[]) {
  return [...new Map(media.map(m => [m.path, m.byteLength])).values()].reduce((sum, n) => sum + n, 0);
}
function originalFor(original: OriginalManifest, index: number) {
  const span = original.plan.videoSpans[index]!;
  const m = original.media.find(i => i.assetId === span.assetId);
  if (!m) throw new Error("原始交付缺少代理源素材。");
  requireVideo(m.probe, original.plan);
  return m;
}
function buildExactTimeline(canonical: CanonicalTimeline, original: OriginalManifest, occurrences: ProxyOccurrence[], audio?: AvStemEvidence) {
  const timeline = structuredClone(canonical);
  if ((!audio && timeline.tracks.children.length !== 1) || timeline.tracks.children[0]?.kind !== "Video" ||
      timeline.tracks.children[0].children.length !== occurrences.length || occurrences.length !== original.plan.videoSpans.length) {
    throw new Error("Kdenlive 精确代理仅支持单条连续画面轨道。");
  }
  const clips = timeline.tracks.children[0].children;
  for (const [i, p] of occurrences.entries()) {
    const clip = clips[i]!;
    const span = original.plan.videoSpans[i]!;
    const m = originalFor(original, i);
    const range = sourceRange(original.plan, i);
    const ref = clip.media_references.DEFAULT_MEDIA;
    assertPresentationEvidence(p.presentation, original.plan.frameRate, range.frameCount);
    if (clip.OTIO_SCHEMA !== "Clip.2" || p.clipId !== span.clipId || p.assetId !== span.assetId ||
        p.originalPath !== "original/" + m.path || p.originalSha256 !== m.sha256 ||
        p.sourceInFrame !== range.start || p.sourceOutFrameExclusive !== range.end ||
        p.timelineStartFrame !== span.outputStartFrame || p.frameCount !== range.frameCount ||
        ref.target_url !== m.path || clip.source_range.start_time.value !== range.start ||
        clip.source_range.duration.value !== range.frameCount || p.path !== proxyPath(i) ||
        !digest.test(p.sha256) || !Number.isSafeInteger(p.byteLength) || p.byteLength <= 0 ||
        p.decoded.count !== p.frameCount || !digest.test(p.decoded.orderedFrameMd5Sha256)) {
      throw new Error("Kdenlive 兼容代理的源区间、素材或证据与原包不一致。");
    }
    // Preserve original occurrence semantics explicitly as provenance, not as
    // the proxy's actual local source range.
    clip.metadata = { aivoraKdenliveExactVideo: { originalOccurrence: clip.metadata, assetId: p.assetId,
      originalPath: p.originalPath, originalSha256: p.originalSha256, sourceInFrame: p.sourceInFrame,
      sourceOutFrameExclusive: p.sourceOutFrameExclusive, proxySha256: p.sha256, presentation: p.presentation } };
    clip.source_range.start_time.value = 0;
    ref.target_url = p.path;
    ref.name = basename(p.path);
    ref.available_range.start_time.value = 0;
    ref.available_range.duration.value = p.frameCount;
  }
  if (audio) applyAvStemTimeline(timeline, original, audio);
  timeline.metadata = { ...timeline.metadata, aivoraKdenliveExactVideo: {
    mode: "zero-in-point-exact-video", originalPackage: "original", receivingClient: "not-tested",
  } };
  return timeline;
}

async function owned(root: string, rel: string) {
  const path = join(root, rel);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || await realpath(path) !== path) throw new Error("兼容交付引用不是包内普通文件。");
  return path;
}
function result(root: string, m: PackageManifest): KdenliveExactVideoPackageResult {
  return { directory: root, timelinePath: join(root, "timeline.otio"), manifestPath: join(root, "manifest.json"),
    originalPackagePath: join(root, "original"), receivingClient: "not-tested", limitations: m.limitations,
    proxyCount: m.occurrences.length, originalMediaBytes: m.originalMediaBytes, proxyBytes: m.proxyBytes };
}

function avResult(root: string, m: PackageManifest): KdenliveExactAvStemPackageResult {
  if (m.schema === "aivora-kdenlive-exact-video-v2") throw new Error("Kdenlive 整轨兼容包类型错误。");
  return { ...result(root, m), stemCount: m.audio.stems.length, stemBytes: m.audio.stemBytes };
}

async function verifyExactPackage(directory: string, variant: Variant, signal?: AbortSignal): Promise<{root: string; manifest: PackageManifest}> {
  checkAbort(signal);
  const root = await realpath(directory);
  const m = JSON.parse(await readFile(await owned(root, "manifest.json"), "utf8")) as PackageManifest | {schema: "aivora-kdenlive-exact-video-v1"};
  if (m.schema === "aivora-kdenlive-exact-video-v1") {
    throw new Error("旧版 Kdenlive 兼容包未校验逐帧展示时长；请保留 original 原包和原素材，另行重新生成兼容包。");
  }
  const normalized = m.schema === "aivora-kdenlive-exact-av-stems-v2";
  if ((variant === "video" ? m.schema !== "aivora-kdenlive-exact-video-v2" : !isAvSchema(m.schema)) || m.originalPackage !== "original" ||
      m.receivingClient !== "not-tested" || canonicalJson(m.limitations) !== canonicalJson(limitationsFor(variant, normalized)) ||
      !Array.isArray(m.occurrences) || !digest.test(m.originalManifestSha256) || !digest.test(m.timelineSha256)) {
    throw new Error("Kdenlive 兼容交付清单格式无效。");
  }
  if (await realpath(join(root, "original")) !== join(root, "original")) throw new Error("兼容交付原包路径非法。");
  await verifyOtioPackage(join(root, "original"), signal);
  const originalPath = await owned(root, "original/manifest.json");
  const original = JSON.parse(await readFile(originalPath, "utf8")) as OriginalManifest;
  requirePlan(original.plan, undefined, variant);
  const audio = m.schema === "aivora-kdenlive-exact-video-v2" ? undefined : m.audio;
  if (variant === "av" && (!audio || normalized !== isNormalizedAvEvidence(audio))) throw new Error("Kdenlive 整轨兼容包缺少匹配版本的规范化音轨证据。");
  const standard = JSON.parse(await readFile(await owned(root, "original/timeline.otio"), "utf8")) as CanonicalTimeline;
  const timeline = await readFile(await owned(root, "timeline.otio"), "utf8");
  if ((await fingerprint(originalPath, signal)).sha256 !== m.originalManifestSha256 ||
      m.originalTimelineSha256 !== original.timelineSha256 || m.timelineSha256 !== shaText(timeline) ||
      m.originalMediaBytes !== inventoryBytes(original.media) || m.proxyBytes !== m.occurrences.reduce((n, p) => n + p.byteLength, 0) ||
      canonicalJson(JSON.parse(timeline)) !== canonicalJson(buildExactTimeline(standard, original, m.occurrences, audio))) {
    throw new Error("Kdenlive 兼容交付与原包或代理映射不一致。");
  }
  for (const p of m.occurrences) {
    const actual = await fingerprint(await owned(root, p.path), signal);
    if (actual.sha256 !== p.sha256 || actual.byteLength !== p.byteLength) throw new Error("Kdenlive 兼容代理摘要不一致。");
  }
  for (const stem of audio?.stems ?? []) {
    const actual = await fingerprint(await owned(root, stem.path), signal);
    if (actual.sha256 !== stem.sha256 || actual.byteLength !== stem.byteLength) throw new Error("Kdenlive 完整音轨摘要不一致。");
  }
  return { root, manifest: m };
}

export async function verifyKdenliveExactVideoPackage(directory: string, signal?: AbortSignal): Promise<KdenliveExactVideoPackageResult> {
  const { root, manifest } = await verifyExactPackage(directory, "video", signal);
  return result(root, manifest);
}
export async function verifyKdenliveExactAvStemPackage(directory: string, signal?: AbortSignal): Promise<KdenliveExactAvStemPackageResult> {
  const { root, manifest } = await verifyExactPackage(directory, "av", signal);
  return avResult(root, manifest);
}

/** One exclusive compatibility root, one original standard package of the
 * entire original plan. Manifest publication is last for either variant. */
async function exportExactPackage(plan: RenderPlan, resolveMedia: ResolveMedia,
  outputDirectory: string, tools: MediaTools, options: OtioOptions, variant: Variant, signal?: AbortSignal): Promise<{root: string; manifest: PackageManifest}> {
  plan = structuredClone(plan);
  options = structuredClone(options);
  requirePlan(plan, options, variant);
  checkAbort(signal);
  const root = join(await realpath(dirname(resolve(outputDirectory))), basename(resolve(outputDirectory)));
  await mkdir(root);
  const createdFiles = new Set<string>();
  const createdDirs = [root];
  try {
    const originalRoot = join(root, "original");
    await exportOtioPackage(plan, resolveMedia, originalRoot, tools, options, signal);
    createdDirs.push(originalRoot, join(originalRoot, "media"));
    const originalPath = join(originalRoot, "manifest.json");
    const standardPath = join(originalRoot, "timeline.otio");
    createdFiles.add(originalPath); createdFiles.add(standardPath);
    const original = JSON.parse(await readFile(originalPath, "utf8")) as OriginalManifest;
    for (const m of original.media) createdFiles.add(join(originalRoot, m.path));
    const standard = JSON.parse(await readFile(standardPath, "utf8")) as CanonicalTimeline;
    const pictures = new Map<string, PictureDescription>();
    const bySourcePath = new Map<string, PictureDescription>();
    const videoAssets = new Set(plan.videoSpans.map(s => s.assetId));
    for (const m of original.media) {
      if (!videoAssets.has(m.assetId)) continue;
      requireVideo(m.probe, plan);
      // Probe the staged canonical copy, including frame-side CC evidence,
      // only once per unique physical source path.
      let picture = bySourcePath.get(m.path);
      if (!picture) {
        picture = (await inspectPicture(join(originalRoot, m.path), tools, signal, true)).picture;
        bySourcePath.set(m.path, picture);
      }
      pictures.set(m.assetId, picture);
    }
    let audio: AvStemEvidence | undefined;
    if (variant === "av") {
      await mkdir(join(root, "stems")); createdDirs.push(join(root, "stems"));
      audio = await createAvStemEvidence(root, original, tools, file => { createdFiles.add(file); }, signal);
    }
    await mkdir(join(root, "proxies")); createdDirs.push(join(root, "proxies"));
    const occurrences: ProxyOccurrence[] = [];
    // Verified staged sources and exact selected ranges only, scoped to this export.
    // Every occurrence still encodes and validates its own proxy bytes and presentation.
    const sourceEvidence = new Map<string, FrameEvidence>();
    for (const [i, span] of plan.videoSpans.entries()) {
      checkAbort(signal);
      const m = originalFor(original, i);
      const v = requireVideo(m.probe, plan);
      const range = sourceRange(plan, i);
      const input = join(originalRoot, m.path);
      const path = proxyPath(i);
      let decoded: FrameEvidence | undefined;
      let presentation: PresentationEvidence | undefined;
      const sourcePicture = pictures.get(m.assetId)!;
      await publishNew(join(root, path), ".mp4", signal, async temporary => {
        await runMedia(tools.ffmpegPath, ["-v", "error", "-nostdin", "-n", ...LOCAL_INPUT_OPTIONS, "-noautorotate",
          "-i", input, "-map", `0:${v.streamIndex}`, "-vf", `trim=start_frame=${range.start}:end_frame=${range.end},setpts=PTS-STARTPTS`,
          "-fps_mode", "cfr", "-r", `${plan.frameRate.num}/${plan.frameRate.den}`, "-c:v", "libx264", "-qp", "0", "-preset", "ultrafast",
          "-pix_fmt", "yuv420p", "-threads", "2", "-an", ...pictureArgs(sourcePicture), temporary], signal);
        const pv = requireVideo(await probeMedia(temporary, tools, signal), plan);
        const {picture, stream} = await inspectPicture(temporary, tools, signal);
        if (pv.frameCount !== range.frameCount) throw new Error("Kdenlive 兼容代理的帧数改变。");
        presentation = await inspectPresentation(temporary, stream, plan.frameRate, range.frameCount, tools, signal);
        if (canonicalJson(picture) !== canonicalJson(sourcePicture)) {
          throw new Error("Kdenlive 兼容代理的显示色彩描述改变；不猜测或改写原素材色彩：" +
            JSON.stringify(sourcePicture) + " → " + JSON.stringify(picture));
        }
        const key = `${m.sha256}:${v.streamIndex}:${range.start}:${range.end}`;
        const before = sourceEvidence.get(key) ?? await frameEvidence(input, tools, v.streamIndex, range, signal);
        const after = await frameEvidence(temporary, tools, pv.streamIndex, undefined, signal);
        if (before.count !== range.frameCount || canonicalJson(before) !== canonicalJson(after)) {
          throw new Error("Kdenlive 兼容代理未通过源区间逐帧解码像素校验。");
        }
        sourceEvidence.set(key, before);
        decoded = after;
      });
      createdFiles.add(join(root, path));
      if (!decoded || !presentation) throw new Error("Kdenlive 兼容代理缺少解码或展示时长证据。");
      occurrences.push({ clipId: span.clipId, assetId: span.assetId, originalPath: "original/" + m.path, originalSha256: m.sha256,
        sourceInFrame: range.start, sourceOutFrameExclusive: range.end, timelineStartFrame: span.outputStartFrame,
        frameCount: range.frameCount, path, ...(await fingerprint(join(root, path), signal)), decoded, presentation });
    }
    const timeline = JSON.stringify(buildExactTimeline(standard, original, occurrences, audio), null, 2) + "\n";
    const common = { originalPackage: "original" as const,
      originalManifestSha256: (await fingerprint(originalPath, signal)).sha256, originalTimelineSha256: original.timelineSha256,
      timelineSha256: shaText(timeline), receivingClient: "not-tested" as const, limitations: limitationsFor(variant, !!audio && isNormalizedAvEvidence(audio)),
      originalMediaBytes: inventoryBytes(original.media), proxyBytes: occurrences.reduce((n,p) => n + p.byteLength, 0), occurrences };
    const manifest: PackageManifest = audio ? (isNormalizedAvEvidence(audio) ? { schema: "aivora-kdenlive-exact-av-stems-v2", ...common, audio } :
      { schema: "aivora-kdenlive-exact-av-stems-v1", ...common, audio }) : { schema: "aivora-kdenlive-exact-video-v2", ...common };
    for (const [name, data] of [["timeline.otio", timeline], ["manifest.json", JSON.stringify(manifest, null, 2) + "\n"]] as const) {
      checkAbort(signal);
      const target = join(root, name);
      await writeFile(target, data, { flag: "wx" }); createdFiles.add(target); await flushFile(target);
    }
    return await verifyExactPackage(root, variant, signal);
  } catch (error) {
    for (const file of Array.from(createdFiles).reverse()) await rm(file, { force: true }).catch(() => undefined);
    for (const dir of createdDirs.reverse()) await rmdir(dir).catch(() => undefined);
    throw error;
  }
}

/** Existing video-only v2 API, unchanged scope and manifest. */
export async function exportKdenliveExactVideoPackage(plan: RenderPlan, resolveMedia: ResolveMedia,
  outputDirectory: string, tools: MediaTools, options: OtioOptions, signal?: AbortSignal): Promise<KdenliveExactVideoPackageResult> {
  const { root, manifest } = await exportExactPackage(plan, resolveMedia, outputDirectory, tools, options, "video", signal);
  return result(root, manifest);
}

/** Explicit independent full-length audio stems plus the same verified
 * zero-in-point picture proxies. This does not change default OTIO export. */
export async function exportKdenliveExactAvStemPackage(plan: RenderPlan, resolveMedia: ResolveMedia,
  outputDirectory: string, tools: MediaTools, options: OtioOptions, signal?: AbortSignal): Promise<KdenliveExactAvStemPackageResult> {
  const { root, manifest } = await exportExactPackage(plan, resolveMedia, outputDirectory, tools, options, "av", signal);
  return avResult(root, manifest);
}
