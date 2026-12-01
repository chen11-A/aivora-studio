import { runMediaBinary } from "./ffmpeg-locator";

/** Returns a decoded source-frame PTS inside [trimIn, trimOut); never guesses a frame rate. */
export async function probeLastIncludedVideoTimeSec(input: {
  filePath: string; ffprobePath: string; trimInSec: number; trimOutSec: number;
}): Promise<number> {
  const { stdout } = await runMediaBinary(input.ffprobePath, [
    "-v", "error", "-select_streams", "v:0",
    "-read_intervals", `${Math.max(input.trimInSec, input.trimOutSec - 1).toFixed(6)}%${input.trimOutSec.toFixed(6)}`,
    "-show_frames", "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", input.filePath,
  ]);
  const data = JSON.parse(stdout) as { frames?: Array<{ best_effort_timestamp_time?: string }> };
  const times = (data.frames ?? []).map((f) => Number(f.best_effort_timestamp_time))
    .filter((t) => Number.isFinite(t) && t >= input.trimInSec && t < input.trimOutSec);
  if (!times.length) throw new Error("无法在选定画面范围内解码末帧，预览时间轴未启用");
  return Math.max(...times);
}
