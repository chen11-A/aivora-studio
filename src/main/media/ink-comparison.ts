import { runMediaBinary, probeFfmpegStatus } from "./ffmpeg-locator";
import { matchedPrefix } from "../../shared/paper-protection";

const confined = ["-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm"];
const bounded = { timeoutMs: 45_000 };

// Historical takes have no typed receipt. Compare two bounded, local files
// at decoded frame resolution. Never infer a lock from OCR, filenames or prose.
export async function decodeInkPrefix(source: string, candidate: string, count: number, minimum: number) {
  const { ffprobePath, ffmpegPath } = await probeFfmpegStatus();
  if (!ffprobePath || !ffmpegPath) throw Error("补登记需要本机 FFmpeg 与 FFprobe。");
  if (!Number.isInteger(count) || count < 3 || count > 240) throw Error("仅可复核十秒以内的完整视频。");
  async function inspect(file: string, probe: string, encoder: string) {
    const { stdout } = await runMediaBinary(probe, [
      ...confined, "-select_streams", "v:0", "-show_entries",
      "stream=width,height,pix_fmt,sample_aspect_ratio,nb_frames,duration,avg_frame_rate,r_frame_rate:stream_side_data=rotation",
      "-of","json",file,
    ], bounded);
    const stream = JSON.parse(stdout).streams?.[0];
    if (!stream || !(stream.width > 0 && stream.height > 0) || Math.max(stream.width, stream.height) > 1920 ||
        stream.width % 2 || stream.height % 2 || stream.width * stream.height * count > 124416000 ||
        stream.pix_fmt !== "yuv420p" || ![undefined, "1:1", "N/A"].includes(stream.sample_aspect_ratio) ||
        stream.side_data_list?.some((item:{rotation?:number}) => item.rotation) ||
        stream.avg_frame_rate !== "24/1" || stream.r_frame_rate !== "24/1" || Number(stream.nb_frames) !== count ||
        !Number.isFinite(Number(stream.duration)) || Math.abs(Number(stream.duration) - count / 24) > 0.001)
      throw Error("需同长、24 帧/秒、正向方形像素的 YUV420P 视频，长边不超过 1920。");
    const times = await runMediaBinary(probe, [
      ...confined, "-select_streams", "v:0", "-read_intervals", "%+#241", "-show_entries",
      "frame=best_effort_timestamp_time", "-of", "json", file,
    ], bounded);
    const frames = JSON.parse(times.stdout).frames as {best_effort_timestamp_time?:string}[] | undefined;
    if (frames?.length !== count ||
        !frames.every((frame,i) => Math.abs(Number(frame.best_effort_timestamp_time) - i/24) < 0.001))
      throw Error("时间戳并非从零开始的恒定 24 帧/秒，未登记。");
    const values = await hashFrames(encoder,file,count);
    return { width: stream.width, height: stream.height, values };
  }
  const a = await inspect(source, ffprobePath, ffmpegPath);
  const b = await inspect(candidate, ffprobePath, ffmpegPath);
  if (a.width !== b.width || a.height !== b.height) throw Error("两个版本的解码尺寸不同。");
  return matchedPrefix(a.values, b.values, minimum);
}

async function hashFrames(encoder: string, file: string, count: number) {
  const hashes = await runMediaBinary(encoder, [
    ...confined, "-xerror", "-nostdin", "-threads", "2", "-i", file, "-map", "0:v:0",
    "-frames:v", "241", "-fps_mode", "passthrough", "-c:v", "rawvideo", "-threads", "1",
    "-f", "framehash", "-hash", "sha256", "-",
  ], bounded);
  const values = hashes.stdout.split(/\r?\n/).filter(line => line.trim() && !line.startsWith("#"))
    .map(line => line.split(",").at(-1)?.trim() ?? "");
  if (values.length !== count || !values.every(s => /^[a-f0-9]{64}$/i.test(s)))
    throw Error("无法逐帧确认相同前段，未登记。");
  return values;
}

export async function assertOutsideInkRange(
  encoder: string, source: string, result: string, count: number, start: number, end: number,
) {
  const original = await hashFrames(encoder, source, count);
  const candidate = await hashFrames(encoder, result, count);
  if (candidate.some((value, i) => (i < start || i > end) && value !== original[i]))
    throw Error("标记范围外存在画面变化，未保存候选。");
}

// Compare against the requested source indices, not the output index: an
// intentional hold can repeat a frame and an accelerated pull can skip one.
export function neutralFrameDrift(source: string[], control: string[], timeline: number[]) {
  if (!source.length || source.length !== timeline.length || control.length !== timeline.length)
    throw Error("空回贴的帧数不一致，已停止局部合成。");
  return timeline.findIndex((n, i) => !Number.isInteger(n) || n < 0 || n >= source.length || source[n] !== control[i]);
}

export async function assertNeutralComposite(encoder: string, source: string, control: string, timeline: number[]) {
  const expected = await hashFrames(encoder, source, timeline.length);
  const actual = await hashFrames(encoder, control, timeline.length);
  const drift = neutralFrameDrift(expected, actual, timeline);
  if (drift >= 0) throw Error("空回贴从输出帧 " + drift + " 起与对应源帧 " + timeline[drift] +
    " 的解码像素不一致（帧从零计）。请检查色彩、时基和变速，未保存候选。");
}
