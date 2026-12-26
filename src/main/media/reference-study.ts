import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { STUDY_LIMIT, STUDY_SHOTS, type StudyScan } from "../../shared/reference-study";
import { probeFfmpegStatus, runMediaBinaryBuffer } from "./ffmpeg-locator";
import { mergedOutputSha256 } from "./multi-episode-queue";
import { measureStudyFrames } from "./study-frame-metrics";
import { presentationTimes, videoArgs, type ScanWindow } from "./short-occlusion-scan";

export class StudyError extends Error {}
const THUMB_LIMIT = 16 * 1024 * 1024;
const SIDE = 32;
const STRIDE = SIDE * SIDE * 3;
const extension = /\.(?:mov|mp4|m4v|mkv|webm)$/i;
const security = ["-max_alloc", "268435456", "-protocol_whitelist", "file,pipe"];

// Never allow playlist autodetection or MOV references to other local / remote files.
function format(file: string) {
  return /\.(mkv|webm)$/i.test(file) ? ["-f", "matroska"] :
    ["-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0"];
}

async function inspectFile(file: string) {
  if (!path.isAbsolute(file) || !extension.test(file) || /^[\\/]{2}/.test(file))
    throw new StudyError("请选择本机 MP4、M4V、MOV、MKV 或 WebM 文件。");
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || info.size <= 0n || info.size > 2147483648n)
    throw new StudyError("只读取非空、非链接且不超过 2 GiB 的本地普通文件。");
  const canonical = await realpath(file);
  if (/^[\\/]{2}/.test(canonical)) throw new StudyError("请先将参考片保存在本机。");
  return [canonical, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("|");
}

async function engines() {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffprobePath || !ff.ffmpegPath) throw new StudyError("请先准备本机 FFmpeg 和 FFprobe。");
  return { probe: ff.ffprobePath, video: ff.ffmpegPath };
}

type Stream = { codec_type?: string; width?: number; height?: number; disposition?: { attached_pic?: number } };

export async function openStudySource(file: string, expectedSha?: string) {
  const identity = await inspectFile(file);
  const { probe } = await engines();
  const max = 256 * 1024;
  const { stdout } = await runMediaBinaryBuffer(probe, [
    "-v", "error", ...security, ...format(file), "-probesize", "8388608", "-analyzeduration", "5000000",
    "-show_entries", "format=duration:stream=codec_type,width,height:stream_disposition=attached_pic",
    "-of", "json", "-i", file,
  ], { timeoutMs: 12000, maxBytes: max });
  if (stdout.length >= max) throw new StudyError("参考片轨道过多，请使用简化的本地副本。");
  const meta = JSON.parse(stdout.toString("utf8")) as { streams?: Stream[]; format?: { duration?: string } };
  const duration = Number(meta.format?.duration);
  const first = meta.streams?.find(s => s.codec_type === "video");
  const width = Number(first?.width), height = Number(first?.height);
  if (!first || first.disposition?.attached_pic || !Number.isFinite(duration) || duration <= 0 || duration > 86400 ||
      !Number.isInteger(width) || !Number.isInteger(height) || Math.min(width, height) < 1 ||
      Math.max(width, height) > 4096 || width * height > 4096 * 2160)
    throw new StudyError("请使用时长明确、24 小时以内且画幅不超过 4096×2160 或等效竖屏的视频。");
  const sha256 = await mergedOutputSha256(file);
  if (expectedSha && expectedSha !== sha256) throw new StudyError("所选文件与笔记原片不一致。请重选原版，或新建分析。");
  if (identity !== await inspectFile(file)) throw new StudyError("选择过程中原片发生变化，请重选。");
  return { file, identity, sha256, duration, width, height,
    hasAudio: meta.streams?.some(s => s.codec_type === "audio") ?? false };
}

export type LocalStudySource = Awaited<ReturnType<typeof openStudySource>>;

function decodeOptions(window: ScanWindow, filter: string) {
  const args = videoArgs(window, filter);
  args.splice(args.indexOf("-i"), 0, ...format(window.file), "-max_pixels", "8847360", "-threads", "2");
  return ["-max_alloc", "268435456", "-filter_threads", "1", ...args];
}

// A local baseline distinguishes sudden changes from sustained movement. Keep adjacent
// high jumps so that even a single-frame insert can be inspected and merged by hand.
export function measureStudyCuts(rgb: Buffer, count: number) {
  if (rgb.length !== STRIDE * count) throw new StudyError("无法把解码画面对应到原始时码。");
  const differences = [0];
  for (let i = 1; i < count; i++) {
    let delta = 0;
    for (let p = i * STRIDE; p < (i + 1) * STRIDE; p++) delta += Math.abs(rgb[p]! - rgb[p - STRIDE]!);
    differences.push(Math.round(delta * 10 / STRIDE) / 10);
  }
  const candidates: number[] = [];
  for (let i = 1; i < count; i++) {
    const near: number[] = [];
    for (let j = Math.max(1, i - 5); j <= Math.min(count - 1, i + 5); j++)
      if (Math.abs(j - i) > 1) near.push(differences[j]!);
    near.sort((a, b) => a - b);
    const baseline = near[Math.floor(near.length / 2)] ?? 0;
    if (differences[i]! >= Math.min(66, Math.max(23, 2.8 * baseline))) candidates.push(i);
  }
  if (candidates.length >= STUDY_SHOTS) throw new StudyError("检测到大量突变。请缩短选段后再看，以免截掉短镜。");
  return { differences, candidates };
}

async function frames(bin: string, window: ScanWindow, pts: number[]) {
  const filter = "scale=288:288:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1";
  const { stdout, stderr } = await runMediaBinaryBuffer(bin,
    [...decodeOptions(window, filter), "-c:v", "mjpeg", "-threads:v", "1", "-q:v", "6", "-f", "mjpeg", "pipe:1"],
    { maxBytes: THUMB_LIMIT, timeoutMs: 45000 });
  if (stdout.length >= THUMB_LIMIT) throw new StudyError("缩略图超过 16 MiB，请缩短选段。");
  const actual = presentationTimes(stderr, window);
  if (pts.length !== actual.length || actual.some((t, i) => t !== pts[i]))
    throw new StudyError("逐帧预览与切点时码不一致，请重选区间。");
  const images: string[] = [];
  const marker = Buffer.from([255, 217]);
  let offset = 0;
  while (stdout[offset] === 255 && stdout[offset + 1] === 216) {
    const end = stdout.indexOf(marker, offset + 2);
    if (end < 0) break;
    images.push("data:image/jpeg;base64," + stdout.toString("base64", offset, end + 2));
    offset = end + 2;
  }
  if (offset !== stdout.length || images.length !== pts.length) throw new StudyError("预览帧数与原片时间不符。");
  return images;
}

async function sound(bin: string, { file, start, end }: ScanWindow) {
  const limit = 2_000_000;
  const duration = (end - start).toFixed(6);
  const { stdout } = await runMediaBinaryBuffer(bin, [
    "-nostdin", "-v", "error", "-xerror", ...security, ...format(file),
    "-ss", start.toFixed(6), "-t", duration, "-threads", "2", "-i", file,
    "-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1", "-ar", "16000",
    "-af", "aresample=16000:async=1:first_pts=0,atrim=end=" + duration,
    "-c:a", "pcm_s16le", "-map_metadata", "-1", "-f", "wav", "pipe:1",
  ], { maxBytes: limit, timeoutMs: 20000 });
  const mark = stdout.indexOf("data", 12);
  const size = stdout.length - mark - 8;
  if (mark < 0 || size <= 0 || size % 2 || stdout.length >= limit) throw new StudyError("声音不可读。");
  stdout.writeUInt32LE(stdout.length - 8, 4);
  stdout.writeUInt32LE(size, mark + 4);
  const rms: number[] = [];
  for (let i = mark + 8; i < stdout.length; i += 3200) {
    const n = Math.min(3200, stdout.length - i);
    let sum = 0;
    for (let j = i; j < i + n; j += 2) sum += stdout.readInt16LE(j) ** 2;
    rms.push(Math.round(1000 * Math.sqrt(sum / (n / 2)) / 32768) / 1000);
  }
  return { audio: "data:audio/wav;base64," + stdout.toString("base64"), rms, duration: size / 32000 };
}

export async function scanStudySource(source: LocalStudySource, start: number, end: number): Promise<StudyScan> {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > source.duration ||
      end <= start || end - start > STUDY_LIMIT + 1e-7)
    throw new StudyError("起止点须在片内、从小到大，每次不超过 60 秒。");
  const { video } = await engines();
  const { file, identity, sha256 } = source;
  if (identity !== await inspectFile(file)) throw new StudyError("原片已变化，请重新选择。");
  const window = { file, start, end };
  const { stdout, stderr } = await runMediaBinaryBuffer(video,
    [...decodeOptions(window, "scale=32:32:flags=area,format=rgb24"),
      "-c:v", "rawvideo", "-threads:v", "1", "-f", "rawvideo", "pipe:1"],
    { maxBytes: STRIDE * 4097, timeoutMs: 45000 });
  const pts = presentationTimes(stderr, window);
  const times = pts.map(t => start + t);
  if (times.some(t => t < start || t >= end)) throw new StudyError("末帧不在选段内，请微调入点或出点后重试。");
  const cuts = measureStudyCuts(stdout, pts.length);
  const images = await frames(video, window, pts);
  const track = source.hasAudio ? await sound(video, window).catch(() => null) : null;
  if (identity !== await inspectFile(file) || await mergedOutputSha256(file) !== sha256 || identity !== await inspectFile(file))
    throw new StudyError("分析期间原片发生变化，结果已丢弃，请重新选择。");
  const sparse = times.length < 3 || times[0]! - start > 0.1 || end - times.at(-1)! > 0.1 ||
    times.some((t, i) => i && t - times[i - 1]! > 0.1);
  const warning = [
    sparse ? "首尾覆盖不足或帧间隔超过 0.1 秒，需核对原片。" : "",
    track && Math.abs(track.duration - (end - start)) > 0.1 ? "声音覆盖不全，请核对音轨起止。" : "",
  ].filter(Boolean).join(" ");
  return { ...cuts, images, times, start, end, sha256, warning, audio: track?.audio, rms: track?.rms ?? [],
    metrics: measureStudyFrames(stdout), audioDuration: track?.duration,
    audioState: !source.hasAudio ? "absent" : track ? "decoded" : "unreadable" };
}
