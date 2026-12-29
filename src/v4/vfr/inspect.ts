import { realpath, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { fingerprint, LOCAL_INPUT_OPTIONS, runMedia } from "../media/process";
import type { MediaTools } from "../media";
import { TICKS_PER_SECOND, type FrameRate } from "../timeline";

type Stream = {
  index: number; codec_type?: string; pix_fmt?: string; width?: number; height?: number;
  r_frame_rate?: string; avg_frame_rate?: string; time_base?: string; start_pts?: number | string;
  duration_ts?: number | string; sample_rate?: string; channels?: number; sample_aspect_ratio?: string;
  color_range?: string; color_space?: string; color_transfer?: string; color_primaries?: string;
  chroma_location?: string; field_order?: string; disposition?: { attached_pic?: number };
  side_data_list?: { rotation?: number }[]; tags?: { rotate?: string };
};
export type Rational = { num: string; den: string };
export interface VfrVideoIndex {
  streamIndex: number;
  width: number;
  height: number;
  sampleAspectRatio?: string;
  color: Partial<Pick<Stream, "color_range" | "color_space" | "color_transfer" | "color_primaries" | "chroma_location">>;
  timeBase: FrameRate;
  nominalRate?: FrameRate;
  averageRate?: FrameRate;
  frames: readonly string[];
  endPts: string;
  maxGapTick: number;
  /** Actual PTS do not match a verified nominal CFR sequence. */
  variable: boolean;
}
export interface VfrAudioIndex {
  streamIndex: number;
  timeBase: FrameRate;
  firstPts: string;
  sampleRate: number;
  channels: number;
  sampleCount: number;
}
export interface VfrSourceInspection {
  name: string;
  sha256: string;
  byteLength: number;
  video: VfrVideoIndex;
  audio?: VfrAudioIndex;
}

function validRate(v: string | undefined): FrameRate | undefined {
  if (!v || !/^\d+\/\d+$/.test(v)) return;
  const [num, den] = v.split("/").map(Number);
  if (!num || !den || !Number.isSafeInteger(num) || !Number.isSafeInteger(den)) return;
  return { num, den };
}
function timeBase(v: string | undefined): FrameRate {
  const rate = validRate(v);
  if (!rate) throw new Error("源素材没有有效时间基");
  return rate;
}
export function integer(v: unknown): bigint {
  if ((typeof v === "number" && !Number.isSafeInteger(v)) || !/^-?\d+$/.test(String(v))) {
    throw new Error("源素材缺少安全整数 PTS");
  }
  return BigInt(String(v));
}
function maybeInteger(v: unknown): bigint | undefined {
  return v === undefined || v === "N/A" ? undefined : integer(v);
}
export function safeNumber(v: bigint): number {
  if (v < 0n || v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("源素材时间或样本数超出范围");
  return Number(v);
}
export function ceilDiv(num: bigint, den: bigint): bigint {
  if (num < 0n || den <= 0n) throw new Error("时间分数无效");
  return (num + den - 1n) / den;
}
function field(line: string, key: string): string | undefined {
  for (const item of line.split("|")) if (item.startsWith(key + "=")) return item.slice(key.length + 1);
  return undefined;
}
function abs(v: bigint): bigint { return v < 0n ? -v : v; }

async function videoIndex(path: string, stream: Stream, tools: MediaTools, signal?: AbortSignal): Promise<VfrVideoIndex> {
  if (stream.pix_fmt !== "yuv420p" || !stream.width || !stream.height ||
      !Number.isSafeInteger(stream.width) || !Number.isSafeInteger(stream.height) ||
      stream.width < 2 || stream.height < 2 || stream.width % 2 || stream.height % 2 ||
      stream.side_data_list?.some((s) => s.rotation !== undefined && s.rotation !== 0) ||
      (stream.tags?.rotate !== undefined && Number(stream.tags.rotate) !== 0) ||
      (stream.field_order !== undefined && !["progressive", "unknown"].includes(stream.field_order)) ||
      ["smpte2084", "arib-std-b67"].includes(stream.color_transfer ?? "")) {
    throw new Error("本轮 VFR 工作副本仅支持无旋转、逐行、偶数尺寸、8 位 yuv420p 非 HDR 视频");
  }
  const base = timeBase(stream.time_base);
  const nominal = validRate(stream.r_frame_rate), average = validRate(stream.avg_frame_rate);
  const frames: string[] = [];
  let first: bigint | undefined, previous: bigint | undefined, lastDuration: bigint | undefined;
  let maxGap = 0n, variable = !nominal;
  await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-select_streams", String(stream.index),
    "-show_frames", "-show_entries", "frame=best_effort_timestamp,duration,pkt_duration", "-of", "compact=p=0:nk=0", path,
  ], signal, (line) => {
    const raw = field(line, "best_effort_timestamp");
    if (raw === undefined) {
      if (field(line, "duration") !== undefined || field(line, "pkt_duration") !== undefined) throw new Error("视频帧缺少 PTS");
      return;
    }
    const pts = integer(raw);
    first ??= pts;
    if (previous !== undefined) {
      const gap = pts - previous;
      if (gap <= 0n) throw new Error("视频 PTS 不严格递增，不支持此时间戳中断");
      if (gap > maxGap) maxGap = gap;
    }
    if (nominal) {
      const numerator = BigInt(nominal.den) * BigInt(base.den);
      const denominator = BigInt(nominal.num) * BigInt(base.num);
      const error = abs((pts - first) * denominator - BigInt(frames.length) * numerator);
      if (numerator % denominator === 0n ? error !== 0n : error >= denominator) variable = true;
    }
    frames.push(pts.toString()); previous = pts;
    lastDuration = maybeInteger(field(line, "duration") ?? field(line, "pkt_duration"));
  });
  if (first === undefined || previous === undefined) throw new Error("未解码到视频帧");
  const metadataDuration = maybeInteger(stream.duration_ts);
  const metadataStart = maybeInteger(stream.start_pts);
  const streamEnd = metadataDuration !== undefined && metadataStart !== undefined && metadataDuration > 0n
    ? metadataStart + metadataDuration : undefined;
  const decodedEnd = lastDuration !== undefined && lastDuration > 0n ? previous + lastDuration : undefined;
  // A container may trim the last decoded frame, but must not place the exclusive
  // end before its PTS or extend beyond its known decoded duration.
  if (streamEnd !== undefined && (streamEnd <= previous || decodedEnd !== undefined && streamEnd > decodedEnd)) {
    throw new Error("视频流终点与最后解码帧矛盾，拒绝猜测时长");
  }
  const end = streamEnd ?? decodedEnd;
  if (end === undefined || end <= previous) throw new Error("无法确认最后视频帧的排他终点");
  if (end - previous > maxGap) maxGap = end - previous;
  if (nominal) {
    const num = BigInt(nominal.den) * BigInt(base.den), den = BigInt(nominal.num) * BigInt(base.num);
    const difference = abs((end - first) * den - BigInt(frames.length) * num);
    if (num % den === 0n ? difference !== 0n : difference >= den) variable = true;
  }
  const color: VfrVideoIndex["color"] = {};
  for (const key of ["color_range", "color_space", "color_transfer", "color_primaries", "chroma_location"] as const) {
    if (stream[key] && stream[key] !== "unknown" && stream[key] !== "unspecified") color[key] = stream[key];
  }
  return { streamIndex: stream.index, width: stream.width, height: stream.height,
    ...(stream.sample_aspect_ratio && stream.sample_aspect_ratio !== "N/A" ? { sampleAspectRatio: stream.sample_aspect_ratio } : {}),
    color, timeBase: base, ...(nominal ? { nominalRate: nominal } : {}), ...(average ? { averageRate: average } : {}),
    frames, endPts: end.toString(),
    maxGapTick: safeNumber(ceilDiv(maxGap * BigInt(base.num) * BigInt(TICKS_PER_SECOND), BigInt(base.den))),
    variable };
}

async function audioIndex(path: string, stream: Stream, tools: MediaTools, signal?: AbortSignal): Promise<VfrAudioIndex> {
  const base = timeBase(stream.time_base), sr = Number(stream.sample_rate);
  const channels = stream.channels;
  if (!Number.isSafeInteger(sr) || sr <= 0 || (channels !== 1 && channels !== 2)) {
    throw new Error("本轮仅支持有效单声道或双声道音频");
  }
  let first: bigint | undefined, count = 0n;
  const numerator = BigInt(base.den), denominator = BigInt(base.num) * BigInt(sr);
  await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-select_streams", String(stream.index), "-show_frames",
    "-show_entries", "frame=best_effort_timestamp,nb_samples", "-of", "compact=p=0:nk=0", path,
  ], signal, (line) => {
    const n = field(line, "nb_samples"), p = field(line, "best_effort_timestamp");
    if (n === undefined && p === undefined) return;
    const pts = integer(p), size = integer(n);
    if (size <= 0n) throw new Error("音频帧没有有效样本");
    first ??= pts;
    const error = abs((pts - first) * denominator - count * numerator);
    // A coarse native timebase may quantize another continuous sample clock.
    if (error >= denominator) throw new Error("原始音频存在不可确认的样本时间中断");
    count += size;
  });
  if (first === undefined || count === 0n) throw new Error("原音轨未实际解码出样本");
  return { streamIndex: stream.index, timeBase: base, firstPts: first.toString(), sampleRate: sr, channels, sampleCount: safeNumber(count) };
}

/** Actual frame/sample origin evidence. Source is never modified. */
export async function inspectVfrSource(path: string, tools: MediaTools, signal?: AbortSignal): Promise<VfrSourceInspection> {
  const file = await realpath(resolve(path));
  if (!(await stat(file)).isFile()) throw new Error("请选择本地视频文件");
  const identity = await fingerprint(file, signal);
  const data = JSON.parse(await runMedia(tools.ffprobePath, [
    "-v", "error", ...LOCAL_INPUT_OPTIONS, "-show_streams", "-of", "json", file,
  ], signal)) as { streams?: Stream[] };
  const videos = data.streams?.filter((s) => s.codec_type === "video" && !s.disposition?.attached_pic) ?? [];
  const audios = data.streams?.filter((s) => s.codec_type === "audio") ?? [];
  if (videos.length !== 1 || audios.length > 1) throw new Error("本轮 VFR 工作副本支持单主画面和至多一条音轨");
  const video = await videoIndex(file, videos[0]!, tools, signal);
  const audio = audios[0] ? await audioIndex(file, audios[0], tools, signal) : undefined;
  if ((await fingerprint(file, signal)).sha256 !== identity.sha256) throw new Error("原素材在探测期间发生变化");
  return { name: basename(path), ...identity, video, ...(audio ? { audio } : {}) };
}

/** Exact source video duration as a rational number of seconds. */
export function sourceDuration(video: VfrVideoIndex): Rational {
  return { num: ((integer(video.endPts) - integer(video.frames[0])) * BigInt(video.timeBase.num)).toString(),
    den: String(video.timeBase.den) };
}
