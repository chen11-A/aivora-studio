import { assertOutsideInkRange } from "./ink-comparison";
import { TailEditSchema, type TailEdit } from "../../shared/tail-edit";
import { constants } from "node:fs";
import { copyFile, mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

const FPS = 24;
type Video = {
  width: number; height: number; pix_fmt: string; sample_aspect_ratio?: string;
  color_range?: string; color_space?: string; color_transfer?: string; color_primaries?: string;
  side_data_list?: { rotation?: number }[];
};

export { inspect as inspectLockedVideo };

async function inspect(probe: string, file: string, locked: boolean) {
  if (!path.isAbsolute(file) || !(await stat(file)).isFile()) throw new Error("请选择本地视频文件。");
  const { stdout } = await runMediaBinary(probe, [
    "-v", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm", "-select_streams", "v:0", "-show_entries",
    "stream=width,height,pix_fmt,sample_aspect_ratio,color_range,color_space,color_transfer,color_primaries:stream_side_data=rotation:frame=best_effort_timestamp_time",
    "-of", "json", file,
  ]);
  const { streams, frames } = JSON.parse(stdout) as {
    streams?: Video[]; frames?: { best_effort_timestamp_time?: string }[];
  };
  const video = streams?.[0];
  if (!video || !frames || frames.length < 2 || !(video.width > 0 && video.height > 0)) {
    throw new Error("素材缺少可解码的连续视频帧。");
  }
  if (video.side_data_list?.some(s => s.rotation) ||
      (video.sample_aspect_ratio && !["1:1", "N/A"].includes(video.sample_aspect_ratio))) {
    throw new Error("请先将旋转或非方形像素素材转成正向、方形像素视频。");
  }
  if (locked && (video.pix_fmt !== "yuv420p" || video.width % 2 || video.height % 2 ||
      !frames.every((f, i) => Math.abs(Number(f.best_effort_timestamp_time) - i / FPS) < 0.001))) {
    throw new Error("无损锁定要求原片为从零开始的 24 帧/秒、偶数尺寸 yuv420p 视频。");
  }
  return { ...video, count: frames.length,
    native24: frames.every((f,i) => Math.abs(Number(f.best_effort_timestamp_time) - i/FPS) < 0.001) };
}

// Pick both endpoints exactly. For very short returns, repeat frames on the 24 fps grid.
function fitTail(count: number, length: number) {
  if (length === 1) return "select='eq(n," + (count - 1) + ")'";
  const ratio = (count - 1) + "/" + (length - 1);
  if (count >= length) return "select='eq(n,round(selected_n*" + ratio + "))'";
  return "settb=1/24,setpts='round(N*" + (length - 1) + "/" + (count - 1) +
    ")',fps=24,tpad=stop_mode=clone:stop=1,trim=end_frame=" + length;
}

/** Local silent candidate only. The caller retains control of import, sound and selection. */
export async function renderLockedTail(input: {
  sourcePath: string; tailPath: string; outputPath: string; lockUntilSec: number; durationSec: number;
  edit: TailEdit; flowSec?: number;
}) {
  const { sourcePath, tailPath, outputPath, lockUntilSec, durationSec } = input;
  const totalFrames = Math.round(durationSec * FPS);
  const lockedFrames = Math.ceil(lockUntilSec * FPS - 1e-8);
  const tailFrames = totalFrames - lockedFrames;
  if (!Number.isFinite(durationSec) || !Number.isFinite(lockUntilSec) ||
      Math.abs(durationSec * FPS - totalFrames) > 1e-6 || lockedFrames < 1 || tailFrames < 1) {
    throw new Error("请使用完整的 24 帧时间轴，并为原片和返修段各保留至少一帧。");
  }
  if (!path.isAbsolute(outputPath) || path.extname(outputPath).toLowerCase() !== ".mp4") {
    throw new Error("请选择新的本地 MP4 输出路径。");
  }
  const { ffmpegPath, ffprobePath } = await probeFfmpegStatus();
  if (!ffmpegPath || !ffprobePath) throw new Error("锁定前段需要本机 FFmpeg 和 FFprobe。");
  const source = await inspect(ffprobePath, sourcePath, true);
  const tail = await inspect(ffprobePath, tailPath, false);
  const { width, height } = source;
  if (source.count !== totalFrames) throw new Error("原片帧数与本镜时长不一致，无法无损锁定。");
  if (width * tail.height !== height * tail.width) throw new Error("返修视频与原片宽高比不同，不能拉伸或裁切。");

  const edit = TailEditSchema.parse(input.edit);
  if (edit.mode === "native" && (!tail.native24 || tail.count < edit.startFrame + tailFrames ||
      (input.flowSec !== undefined && input.flowSec * FPS !== tail.count))) {
    throw new Error("原速取窗要求从零开始且完整覆盖窗口的 24 帧/秒回片。未自动变速。");
  }
  const operation = edit.mode === "native"
    ? "trim=start_frame=" + edit.startFrame + ":end_frame=" + (edit.startFrame + tailFrames)
    : fitTail(tail.count, tailFrames);
  const scale = width === tail.width ? "" : ",scale=" + width + ":" + height + ":flags=lanczos";
  const clock = "setsar=1,settb=1/24,setpts=N";
  const filters = [
    "[0:v:0]trim=end_frame=" + lockedFrames + "," + clock + "[front]",
    "[1:v:0]" + operation + scale + ",format=yuv420p," + clock + "[tail]",
    "[front][tail]concat=n=2:v=1:a=0,settb=1/24,setpts=N[out]",
  ].join(";");
  const colors = [
    ["-colorspace", source.color_space], ["-color_trc", source.color_transfer],
    ["-color_primaries", source.color_primaries], ["-color_range", source.color_range],
  ].flatMap(([key, value]) => key && value && value !== "unknown" ? [key, value] : []);
  const temp = await mkdtemp(path.join(path.dirname(outputPath), ".locked-tail-"));
  try {
    const file = path.join(temp, "candidate.mp4");
    await runMediaBinary(ffmpegPath, [
      "-hide_banner", "-nostdin", "-n", "-v", "error", "-xerror", "-filter_complex_threads", "1",
      "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm", "-i", sourcePath,
      "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm", "-i", tailPath,
      "-filter_complex", filters, "-map", "[out]", "-an", "-c:v", "libx264", "-preset", "veryfast",
      "-threads", "2", "-qp", "0", "-pix_fmt", "yuv420p", "-r", String(FPS), ...colors,
      "-movflags", "+faststart", file,
    ]);
    const output = await inspect(ffprobePath, file, true);
    if (output.count !== totalFrames || output.width !== width || output.height !== height) {
      throw new Error("返修结果帧数或尺寸异常，已取消生成候选。");
    }
    if (totalFrames<=240) await assertOutsideInkRange(ffmpegPath,sourcePath,file,totalFrames,lockedFrames,totalFrames-1);
    await copyFile(file, outputPath, constants.COPYFILE_EXCL);
    return { width, height, fps: FPS, lockedFrames, tailFrames, totalFrames };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
