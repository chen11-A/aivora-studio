import { runMediaBinary } from "./ffmpeg-locator";
type Stream = {
  codec_type: string; width: number; height: number; pix_fmt: string; sample_aspect_ratio?: string;
  color_range?: string; color_space?: string; color_transfer?: string; color_primaries?: string;
  side_data_list?: { rotation?: number }[];
  avg_frame_rate: string; duration?: string; start_time?: string;
  channels?: number; sample_rate?: string;
};
export const localVideo = ["-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm"];

// A nominal FPS value cannot prove an evenly spaced grid.
export async function readFrameClock(probe: string, file: string) {
  const { stdout } = await runMediaBinary(probe, ["-v", "error", ...localVideo,
    "-show_streams", "-of", "json", file], { timeoutMs: 30000 });
  const streams = (JSON.parse(stdout) as {streams: Stream[]}).streams;
  const video = streams.find(s => s.codec_type === "video");
  if (!video || !["24/1", "25/1", "30/1"].includes(video.avg_frame_rate))
    throw Error("仅支持从零开始的恒定 24、25 或 30 帧/秒素材，未更改范围。");
  const fps = Number(video.avg_frame_rate.split("/")[0]);
  const out = await runMediaBinary(probe, ["-v", "error", ...localVideo, "-select_streams", "v:0",
    "-read_intervals", "%+#4097", "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", file],
    { timeoutMs: 60000 });
  const frames = (JSON.parse(out.stdout) as {frames: {best_effort_timestamp_time?: string}[]}).frames;
  if (!frames?.length || frames.length > 4096 ||
      !frames.every((frame, i) => Math.abs(Number(frame.best_effort_timestamp_time) - i / fps) < 0.00001) ||
      (video.duration !== undefined && !(Math.abs(Number(video.duration) - frames.length / fps) < 0.00001)))
    throw Error("不是连续等距的原片帧，或超过 4096 帧，无法精确剪辑。");
  return { fps, count: frames.length, video, audio: streams.filter(s => s.codec_type === "audio") };
}

export function frameBoundary(sec: number, fps: number) {
  const frame = Math.round(sec * fps);
  if (!Number.isFinite(sec) || sec < 0 || Math.abs(sec - frame / fps) > 0.00001)
    throw Error("时间没有对齐原片整帧。请从逐帧复核选定范围，系统不会向前后扩展。");
  return frame;
}
