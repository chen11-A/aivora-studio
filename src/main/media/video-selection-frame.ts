import { statSync } from "node:fs";
import { runMediaBinary } from "./ffmpeg-locator";

const MAX_LAST_FRAME_CACHE = 256;
const lastFrameCache = new Map<string, number>();

function buildStatCacheKey(input: { filePath: string; trimInSec: number; trimOutSec: number }): string | null {
  try {
    const st = statSync(input.filePath, { bigint: true });
    if (!st.isFile()) return null;
    return `${input.filePath}|${st.ino}|${st.size}|${st.mtimeNs}|${st.ctimeNs}|${input.trimInSec.toFixed(6)}|${input.trimOutSec.toFixed(6)}`;
  } catch {
    return null;
  }
}

/** Returns a decoded source-frame PTS inside [trimIn, trimOut); never guesses a frame rate. */
export async function probeLastIncludedVideoTimeSec(input: {
  filePath: string; ffprobePath: string; trimInSec: number; trimOutSec: number;
}): Promise<number> {
  const cacheKey = buildStatCacheKey(input);
  if (cacheKey) {
    const cached = lastFrameCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const { stdout } = await runMediaBinary(input.ffprobePath, [
    "-v", "error", "-select_streams", "v:0",
    "-read_intervals", `${Math.max(input.trimInSec, input.trimOutSec - 1).toFixed(6)}%${input.trimOutSec.toFixed(6)}`,
    "-show_frames", "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", input.filePath,
  ]);
  const data = JSON.parse(stdout) as { frames?: Array<{ best_effort_timestamp_time?: string }> };
  const times = (data.frames ?? []).map((f) => Number(f.best_effort_timestamp_time))
    .filter((t) => Number.isFinite(t) && t >= input.trimInSec && t < input.trimOutSec);
  if (!times.length) throw new Error("无法在选定画面范围内解码有效末帧。");
  const maxPts = Math.max(...times);
  if (cacheKey) {
    if (lastFrameCache.size >= MAX_LAST_FRAME_CACHE) lastFrameCache.clear();
    lastFrameCache.set(cacheKey, maxPts);
  }
  return maxPts;
}
