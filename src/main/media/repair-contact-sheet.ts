import { join } from "node:path";
import type { ContactSheetFrame } from "./contact-sheet";
import { probeFfmpegStatus, runMediaBinary, runMediaBinaryBuffer } from "./ffmpeg-locator";
import { escapeFfmpegFilterPath, resolveBundledFontInfo } from "./font-locator";

type Probe = {
  frames: Array<{ best_effort_timestamp_time?: string }>;
  streams: Array<{ width: number; height: number }>;
};

// Unlike the browsing grid (fps midpoint sampling), show the real first/last decoded
// frames. Bias the latter half toward contact, displacement and settling of an action.
export function sampleRepairFrames(pts: number[]): ContactSheetFrame[] {
  if (pts.length < 4 || pts.some((v, i) => !Number.isFinite(v) || (i > 0 && v <= pts[i - 1]!))) {
    throw new Error("至少需要四帧带有效时间码的视频才能预览动作。");
  }
  const times = pts.map(v => v - pts[0]!);
  const end = times.at(-1)!;
  const span = end + end / (times.length - 1);
  const marks = [0, 0.1, 0.2, 0.3, 0.4, 0.525, 0.6, 0.675, 0.75, 0.825, 0.91, 1];
  const selected = times.length <= marks.length ? times.map((_, i) => i)
    : marks.map(f => times.reduce((best, t, i) => Math.abs(t - span * f) < Math.abs(times[best]! - span * f) ? i : best, 0));
  const frames = [...new Set(selected)].map(index => {
    const timeSec = Number(times[index]!.toFixed(3));
    return { index, timeSec, timeLabel: timeSec.toFixed(3) + "s" };
  });
  if (frames.length < 4) throw new Error("视频帧间隔异常，无法确认动作时间。");
  return frames;
}

export async function renderRepairContactSheet(file: string) {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffprobePath || !ff.ffmpegPath) throw new Error("需要可用的 FFmpeg 和 FFprobe。");
  const local = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm,avi,mpeg,mpegts,flv"];
  const probe = await runMediaBinary(ff.ffprobePath, [
    "-v", "error", ...local, "-select_streams", "v:0", "-show_entries",
    "stream=width,height:frame=best_effort_timestamp_time", "-of", "json", file,
  ], { timeoutMs: 30_000 });
  const info = JSON.parse(probe.stdout) as Probe;
  const frames = sampleRepairFrames(info.frames.map(f => Number(f.best_effort_timestamp_time)));
  const stream = info.streams[0]!;
  const [width, height] = stream.width < stream.height ? [270, 480] : [400, 300];
  const columns = Math.min(4, frames.length);
  // Windows FFmpeg builds can lack a working fontconfig in unpacked test runs.
  const font = resolveBundledFontInfo().fontFilePath ??
    (process.platform === "win32" && process.env.SystemRoot ? join(process.env.SystemRoot, "Fonts", "arial.ttf") : null);
  const fontArg = font ? "fontfile=" + escapeFfmpegFilterPath(font) + ":" : "";
  const filters = [
    "select='" + frames.map(f => "eq(n," + f.index + ")").join("+") + "'",
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1`,
    `pad=${width}:${height + 32}:(ow-iw)/2:(${height}-ih)/2:color=#14171d`,
    ...frames.map((frame, i) => `drawtext=${fontArg}text='${i + 1}   ${frame.timeLabel}':`
      + `x=8:y=${height + 5}:fontsize=20:fontcolor=white:enable='eq(n,${i})'`),
    `tile=${columns}x${Math.ceil(frames.length / columns)}:padding=4:margin=4:color=#14171d`,
  ].join(",");
  const { stdout: bytes } = await runMediaBinaryBuffer(ff.ffmpegPath, [
    "-nostdin", "-v", "error", ...local, "-i", file, "-map", "0:v:0", "-an", "-sn", "-dn",
    "-map_metadata", "-1", "-vf", filters, "-frames:v", "1", "-q:v", "2", "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1",
  ], { maxBytes: 8 * 1024 * 1024, timeoutMs: 30_000 });
  if (bytes.length > 8 * 1024 * 1024 || bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 ||
      bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) throw new Error("拼图输出不完整。");
  return { bytes, columns, timesSec: frames.map(f => f.timeSec) };
}
