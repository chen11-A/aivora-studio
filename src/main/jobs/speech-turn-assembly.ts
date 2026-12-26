import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { probeFileDurationSec } from "../media/motion-filters";
import { saveContentAddressedBytes } from "../storage/cas-file";
import type { SpeechTurnResult } from "./speech-turn-executor";

/** Combines confirmed per-turn files in order and records timing from decoded media. */
export async function assembleSpeechTurns(
  projectDir: string,
  turns: SpeechTurnResult[],
): Promise<{
  mediaPath: string;
  mediaSha256: string;
  cues: Array<{ turnId: string; startSec: number; endSec: number }>;
}> {
  if (!turns.length) throw new Error("没有逐句音频可合成");
  const files = turns.map(({ mediaPath }) => {
    const file = resolveConfinedMediaPath(projectDir, mediaPath);
    if (!file) throw new Error("逐句音频不在作品目录内");
    return file;
  });
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) throw new Error("FFmpeg 不可用，无法合成逐句音频");
  const scratch = mkdtempSync(path.join(tmpdir(), "aivora-turns-"));
  try {
    const normalized: string[] = [];
    for (const [index, file] of files.entries()) {
      const target = path.join(scratch, `turn-${index}.wav`);
      const trimEnd = turns[index]!.turn.trimEndSec;
      if (trimEnd != null && trimEnd <= 0) throw new Error("逐句音频裁点为空");
      await runMediaBinary(ff.ffmpegPath, [
        "-hide_banner",
        "-nostdin",
        "-y",
        "-i",
        file,
        ...(trimEnd != null ? ["-t", String(trimEnd)] : []),
        "-vn",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-c:a",
        "pcm_s16le",
        target,
      ]);
      normalized.push(target);
    }
    const durations = await Promise.all(normalized.map((file) => probeFileDurationSec(file, "speech")));
    if (durations.some((duration) => duration === null || duration <= 0)) {
      throw new Error("逐句音频无法读取时长");
    }
    const output = path.join(scratch, "combined.wav");
    let cursor = 0;
    const cues = turns.map(({ turn }, index) => {
      const startSec = turn.offsetSec && turn.offsetSec > 0 ? turn.offsetSec : cursor;
      const endSec = startSec + durations[index]!;
      cursor = Math.max(cursor, endSec);
      return { turnId: turn.id, startSec, endSec };
    });
    const filters = files.map(
      (_, index) =>
        `[${index}:a:0]aformat=sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS,adelay=${Math.round(cues[index]!.startSec * 1000)}:all=1[a${index}]`,
    );
    filters.push(
      `${files.map((_, index) => `[a${index}]`).join("")}amix=inputs=${files.length}:duration=longest:normalize=0[out]`,
    );
    await runMediaBinary(ff.ffmpegPath, [
      "-hide_banner",
      "-nostdin",
      "-y",
      ...normalized.flatMap((file) => ["-i", file]),
      "-filter_complex",
      filters.join(";"),
      "-map",
      "[out]",
      "-c:a",
      "pcm_s16le",
      output,
    ]);
    const media = saveContentAddressedBytes(projectDir, readFileSync(output), ".wav");
    return { ...media, cues };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
