import { COPYFILE_EXCL } from "node:constants";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, realpath, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { probeMedia, type ExportResult, type MediaTools } from "../media";
import { checkAbort, fingerprint, flushFile, LOCAL_INPUT_OPTIONS, runMedia } from "../media/process";
import { ticksPerFrame, TICKS_PER_SECOND, type FrameRate } from "../timeline";
import { ceilDiv, inspectVfrSource, integer, safeNumber, sourceDuration, type Rational, type VfrSourceInspection, type VfrVideoIndex } from "./inspect";
export { inspectVfrSource, sourceDuration } from "./inspect";
export type { Rational, VfrSourceInspection, VfrVideoIndex, VfrAudioIndex } from "./inspect";

export interface VfrOptions {
  /** Explicit project-selected output rate; never guessed from nominal source FPS. */
  frameRate: FrameRate;
  /** Largest presentation hold (including the final source frame) the caller accepts. */
  maxGapTick: number;
  /** Explicit resource/length guard for the requested derivative. */
  maxOutputFrames: number;
}
export interface VfrFrameMapping {
  outputFrame: number;
  outputTick: number;
  sourceFrame: number;
  sourcePts: string;
}
export interface VfrAudioEvidence {
  sampleRate: number;
  channels: number;
  decodedSamples: number;
  decodedFloatSha256: string;
  sourceOffsetSeconds: Rational;
  outputOffsetSamples: number;
  offsetQuantizationSeconds: Rational;
}
export interface VfrManifest {
  version: 1;
  method: "pts-hold-lossless-h264-float-pcm";
  original: VfrSourceInspection & { relativePath: "original.media"; decodedVideoFrameSha256: string[] };
  derivative: Omit<ExportResult, "path"> & { relativePath: "normalized.mov" };
  targetRate: FrameRate;
  sourceVideoDurationSeconds: Rational;
  outputVideoDurationTick: number;
  durationRoundingSeconds: Rational;
  mapping: VfrFrameMapping[];
  audio?: VfrAudioEvidence;
}
export interface VfrResult {
  packageDirectory: string;
  originalPath: string;
  derivativePath: string;
  manifestPath: string;
  manifest: VfrManifest;
}

/** Independent oracle. Output samples use the latest original presentation PTS
 * at or before each requested frame timestamp, never a nominal FPS guess.
 */
export function mapVfrFrames(video: VfrVideoIndex, options: VfrOptions): VfrFrameMapping[] {
  const step = ticksPerFrame(options.frameRate);
  if (!Number.isSafeInteger(options.maxGapTick) || options.maxGapTick <= 0 ||
      !Number.isSafeInteger(options.maxOutputFrames) || options.maxOutputFrames <= 0) throw new Error("请明确预演允许的最大持帧和输出帧数");
  if (video.maxGapTick > options.maxGapTick) throw new Error("源视频时间戳间隔超出明确允许的持帧，不自动修复中断");
  const duration = sourceDuration(video);
  const count = safeNumber(ceilDiv(integer(duration.num) * BigInt(TICKS_PER_SECOND), integer(duration.den) * BigInt(step)));
  if (count < 1 || count > options.maxOutputFrames || !Number.isSafeInteger(count * step)) throw new Error("VFR 工作副本超出已确认的帧数范围");
  const base = video.timeBase;
  const first = integer(video.frames[0]);
  let index = 0;
  const result: VfrFrameMapping[] = [];
  for (let frame = 0; frame < count; frame++) {
    const tick = frame * step;
    while (index + 1 < video.frames.length &&
      (integer(video.frames[index + 1]) - first) * BigInt(base.num) * BigInt(TICKS_PER_SECOND) <= BigInt(tick) * BigInt(base.den)) index++;
    result.push({ outputFrame: frame, outputTick: tick, sourceFrame: index, sourcePts: video.frames[index]! });
  }
  return result;
}
function audioTiming(source: VfrSourceInspection): Omit<VfrAudioEvidence, "decodedFloatSha256"> | undefined {
  if (!source.audio) return;
  const a = source.audio, v = source.video;
  const num = integer(a.firstPts) * BigInt(a.timeBase.num) * BigInt(v.timeBase.den) -
    integer(v.frames[0]) * BigInt(v.timeBase.num) * BigInt(a.timeBase.den);
  const den = BigInt(a.timeBase.den) * BigInt(v.timeBase.den);
  if (num < 0n) throw new Error("本轮不重写先于第一画面的原声时间戳，请保留原素材");
  const sampleNumerator = num * BigInt(a.sampleRate);
  const offset = (sampleNumerator * 2n + den) / (2n * den);
  return { sampleRate: a.sampleRate, channels: a.channels, decodedSamples: a.sampleCount,
    sourceOffsetSeconds: { num: num.toString(), den: den.toString() },
    outputOffsetSamples: safeNumber(offset),
    offsetQuantizationSeconds: { num: (offset * den - sampleNumerator).toString(), den: (den * BigInt(a.sampleRate)).toString() } };
}
function gcd(a: bigint, b: bigint): bigint { while (b !== 0n) [a, b] = [b, a % b]; return a; }
function movieTimescale(sampleRate: number | undefined): number {
  const v = BigInt(TICKS_PER_SECOND), a = BigInt(sampleRate ?? TICKS_PER_SECOND);
  const rate = v * a / gcd(v, a);
  if (rate > 2147483647n) throw new Error("无法以 MOV 时间基精确表达音视频偏移");
  return Number(rate);
}

async function videoHashes(path: string, streamIndex: number, tools: MediaTools, signal?: AbortSignal): Promise<string[]> {
  const hashes: string[] = [];
  await runMedia(tools.ffmpegPath, [
    "-v", "error", "-nostdin", ...LOCAL_INPUT_OPTIONS, "-noautorotate", "-i", path,
    "-map", `0:${streamIndex}`, "-an", "-pix_fmt", "yuv420p", "-c:v", "rawvideo", "-threads", "1",
    "-fps_mode", "passthrough", "-f", "framehash", "-hash", "sha256", "pipe:1",
  ], signal, (line) => {
    if (!line.trim() || line.startsWith("#")) return;
    const hash = /,\s*([0-9a-f]{64})\s*$/i.exec(line);
    if (!hash) throw new Error("实际解码视频帧哈希无效");
    hashes.push(hash[1]!.toLowerCase());
  });
  return hashes;
}
async function audioHash(path: string, streamIndex: number, tools: MediaTools, signal?: AbortSignal): Promise<string> {
  const hash = /^SHA256=([a-f0-9]{64})$/iu.exec((await runMedia(tools.ffmpegPath, [
    "-v", "error", "-nostdin", ...LOCAL_INPUT_OPTIONS, "-i", path, "-map", `0:${streamIndex}`,
    "-c:a", "pcm_f32le", "-f", "hash", "-hash", "sha256", "pipe:1",
  ], signal)).trim());
  if (!hash) throw new Error("实际解码 PCM 哈希无效");
  return hash[1]!.toLowerCase();
}
function verifiedColor(original: VfrVideoIndex, derivative: VfrVideoIndex): void {
  if (original.width !== derivative.width || original.height !== derivative.height ||
      (original.sampleAspectRatio !== undefined && original.sampleAspectRatio !== derivative.sampleAspectRatio) ||
      Object.entries(original.color).some(([key, value]) => derivative.color[key as keyof typeof derivative.color] !== value)) {
    throw new Error("工作副本的画面尺寸、像素比例或色彩属性改变，未发布");
  }
}

/** New package reservation + same-filesystem no-clobber links, with manifest as
 * commit marker. Only links created by this operation are removed on failure.
 */
async function publishPackage(staging: string, target: string, signal?: AbortSignal): Promise<void> {
  checkAbort(signal);
  await mkdir(target);
  const linked: string[] = [];
  try {
    for (const name of ["original.media", "normalized.mov", "manifest.json"]) {
      checkAbort(signal);
      await link(join(staging, name), join(target, name));
      linked.push(name);
    }
  } catch (error) {
    for (const name of linked.reverse()) {
      const path = join(target, name);
      const a = await lstat(join(staging, name));
      const b = await lstat(path).catch(() => undefined);
      if (b && a.dev === b.dev && a.ino === b.ino) await unlink(path);
    }
    await rmdir(target).catch(() => undefined);
    throw error;
  }
}

/** Opt-in VFR→CFR conversion with original + derivative + proof in a new
 * package. No project registration/adoption and never any source modification.
 */
export async function normalizeVfr(
  sourcePath: string, newPackageDir: string, options: VfrOptions, tools: MediaTools, signal?: AbortSignal,
): Promise<VfrResult> {
  options = structuredClone(options);
  checkAbort(signal);
  const sourceFile = await realpath(resolve(sourcePath));
  const target = resolve(newPackageDir);
  try {
    await lstat(target);
    throw new Error("VFR 工作副本目录已存在，请选择新目录");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!(await stat(sourceFile)).isFile()) throw new Error("请选择本地视频文件");
  const before = await fingerprint(sourceFile, signal);
  const staging = await mkdtemp(join(dirname(target), ".vfr-"));
  try {
    const originalPath = join(staging, "original.media"), derivativePath = join(staging, "normalized.mov");
    await copyFile(sourceFile, originalPath, COPYFILE_EXCL);
    await chmod(originalPath, 0o600);
    const original = await inspectVfrSource(originalPath, tools, signal);
    if (original.sha256 !== before.sha256 || original.byteLength !== before.byteLength) throw new Error("原素材已改变，未生成工作副本");
    if (!original.video.variable) throw new Error("源视频已验证为 CFR，不必创建 VFR 工作副本");
    const mapping = mapVfrFrames(original.video, options);
    const sourceHashes = await videoHashes(originalPath, original.video.streamIndex, tools, signal);
    if (sourceHashes.length !== original.video.frames.length) throw new Error("源帧 PTS 与实际解码帧数量不同");
    const audio = audioTiming(original);
    const pcmHash = original.audio ? await audioHash(originalPath, original.audio.streamIndex, tools, signal) : undefined;
    const step = ticksPerFrame(options.frameRate), fps = `${options.frameRate.num}/${options.frameRate.den}`;
    // EOF lookahead only after proving source exclusive end. Actual generated
    // frames are trimmed to the oracle count, then checked individually.
    const padUs = safeNumber(ceilDiv(BigInt(original.video.maxGapTick + step) * 1000000n, BigInt(TICKS_PER_SECOND)));
    const filters = [`[0:${original.video.streamIndex}]setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${padUs}us,fps=${fps}:round=up:start_time=0,trim=end_frame=${mapping.length},settb=1/${TICKS_PER_SECOND},setpts=N*${step}[v]`];
    if (audio && original.audio) filters.push(`[0:${original.audio.streamIndex}]asettb=1/${audio.sampleRate},asetpts=N+${audio.outputOffsetSamples}[a]`);
    const args = ["-hide_banner", "-nostdin", "-v", "error", "-n", "-filter_complex_threads", "1",
      ...LOCAL_INPUT_OPTIONS, "-noautorotate", "-i", originalPath,
      "-filter_complex", filters.join(";"), "-map", "[v]", "-c:v", "libx264", "-crf", "0",
      "-preset", "fast", "-pix_fmt", "yuv420p", "-r", fps, "-fps_mode", "cfr",
      "-enc_time_base:v", `${options.frameRate.den}/${options.frameRate.num}`,
      "-video_track_timescale", String(TICKS_PER_SECOND), "-movie_timescale", String(movieTimescale(audio?.sampleRate)),
      "-map_metadata", "-1"];
    const names = { color_range: "color_range", color_space: "colorspace", color_transfer: "color_trc", color_primaries: "color_primaries", chroma_location: "chroma_sample_location" } as const;
    for (const key of Object.keys(names) as (keyof typeof names)[]) {
      const value = original.video.color[key]; if (value) args.push("-" + names[key], value);
    }
    // x264 can omit VUI when all other color attributes are unspecified even
    // with -color_range tv. Explicitly write the known H.264 range bit rather
    // than accepting unknown metadata or changing picture samples.
    if (original.video.color.color_range === "tv" || original.video.color.color_range === "pc") {
      args.push("-bsf:v", "h264_metadata=video_full_range_flag=" + (original.video.color.color_range === "pc" ? "1" : "0"));
    }
    if (audio) args.push("-map", "[a]", "-c:a", "pcm_f32le", "-ar", String(audio.sampleRate));
    else args.push("-an");
    await runMedia(tools.ffmpegPath, [...args, "-f", "mov", derivativePath], signal);
    const derivative = await inspectVfrSource(derivativePath, tools, signal);
    const probe = await probeMedia(derivativePath, tools, signal);
    const durationTick = mapping.length * step;
    if (derivative.video.variable || probe.video?.startTick !== 0 || probe.video.frameCount !== mapping.length ||
        probe.durationTick !== durationTick || ticksPerFrame(probe.video.frameRate) !== step) {
      throw new Error("工作副本未通过实际 CFR 解码时长校验");
    }
    verifiedColor(original.video, derivative.video);
    const actualHashes = await videoHashes(derivativePath, derivative.video.streamIndex, tools, signal);
    if (actualHashes.length !== mapping.length ||
        mapping.some((item) => actualHashes[item.outputFrame] !== sourceHashes[item.sourceFrame])) {
      throw new Error("工作副本实际解码画面与源 PTS 映射不一致，未发布");
    }
    if (audio && original.audio && pcmHash) {
      const received = derivative.audio;
      if (!received || received.sampleRate !== audio.sampleRate || received.channels !== audio.channels ||
          received.sampleCount !== audio.decodedSamples ||
          integer(received.firstPts) * BigInt(received.timeBase.num) * BigInt(audio.sampleRate) !==
            BigInt(audio.outputOffsetSamples) * BigInt(received.timeBase.den) ||
          await audioHash(derivativePath, received.streamIndex, tools, signal) !== pcmHash) {
        throw new Error("工作副本实际 PCM 样本内容、时长或偏移不一致，未发布");
      }
    } else if (derivative.audio) throw new Error("无原声音频的工作副本意外产生音轨");
    const duration = sourceDuration(original.video);
    const manifest: VfrManifest = {
      version: 1, method: "pts-hold-lossless-h264-float-pcm",
      original: { ...original, name: basename(sourcePath), relativePath: "original.media", decodedVideoFrameSha256: sourceHashes },
      derivative: { relativePath: "normalized.mov", sha256: derivative.sha256, byteLength: derivative.byteLength, probe },
      targetRate: { ...options.frameRate }, sourceVideoDurationSeconds: duration, outputVideoDurationTick: durationTick,
      durationRoundingSeconds: { num: (BigInt(durationTick) * integer(duration.den) - integer(duration.num) * BigInt(TICKS_PER_SECOND)).toString(),
        den: (integer(duration.den) * BigInt(TICKS_PER_SECOND)).toString() },
      mapping, ...(audio && pcmHash ? { audio: { ...audio, decodedFloatSha256: pcmHash } } : {}),
    };
    await writeFile(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2), { encoding: "utf8", flag: "wx" });
    for (const name of ["original.media", "normalized.mov", "manifest.json"]) await flushFile(join(staging, name));
    if ((await fingerprint(sourceFile, signal)).sha256 !== original.sha256) throw new Error("原素材在处理期间发生变化，未发布");
    await publishPackage(staging, target, signal);
    return { packageDirectory: target, originalPath: join(target, "original.media"), derivativePath: join(target, "normalized.mov"),
      manifestPath: join(target, "manifest.json"), manifest };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
