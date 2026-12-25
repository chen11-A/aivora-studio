import { parseDetectIntervals } from "./export-qc";
import { runMediaBinary } from "./ffmpeg-locator";
import type { Shot } from "../../shared/types/domain";

/** Detect wholly silent dialogue windows in the decoded final mix; this cannot identify speech masked by music. */
export async function findSilentDialogueWindows(input: {
  ffmpegPath: string;
  mediaPath: string;
  durationSec: number;
  windows: Array<{ shotId: string; startSec: number; endSec: number }>;
  signal?: AbortSignal;
}): Promise<string[]> {
  if (input.windows.length === 0) return [];
  const result = await runMediaBinary(input.ffmpegPath, ["-hide_banner", "-nostdin", "-i", input.mediaPath, "-map", "0:a:0", "-af", "silencedetect=n=-70dB:d=0.05", "-f", "null", "-"], { signal: input.signal });
  const silences = parseDetectIntervals(result.stderr, "silence", input.durationSec);
  return input.windows.filter((window) => silences.some((span) => span.start <= window.startSec + 0.05 && span.end >= window.endSec - 0.05)).map((window) => window.shotId);
}

export async function assertFinalDialogueAudio(input: {
  ffmpegPath: string; mediaPath: string; durationSec: number; shots: Shot[];
  windows: Array<{ shotId: string; startSec: number; endSec: number }>; signal?: AbortSignal;
}): Promise<void> {
  const ids = new Set(input.shots.filter((shot) => shot.dialogue.trim()).map((shot) => shot.id));
  const silent = await findSilentDialogueWindows({ ...input, windows: input.windows.filter((window) => ids.has(window.shotId)) });
  if (silent.length) throw new Error(`最终成片中的对白镜头「${input.shots.find((shot) => shot.id === silent[0])?.title ?? silent[0]}」全段无声，已阻止正式交付。`);
}
