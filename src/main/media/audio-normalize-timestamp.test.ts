import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { buildAudioNormalizationFilter } from "./audio-normalize";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

it("preserves an authored timestamp gap as silence when normalizing the audio clock", async () => {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) throw new Error("FFmpeg required");
  const base = mkdtempSync(path.join(tmpdir(), "aivora-authored-gap-"));
  try {
    const input = path.join(base, "gap.mka"), output = path.join(base, "normalized.wav");
    await runMediaBinary(ff.ffmpegPath, ["-nostdin", "-y", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4", "-af", "aselect='not(between(t,1,1.2))'", "-c:a", "pcm_s16le", input]);
    const filter = await buildAudioNormalizationFilter(input, ff.ffmpegPath, runMediaBinary);
    expect(filter.applicable).toBe(true);
    await runMediaBinary(ff.ffmpegPath, ["-nostdin", "-y", "-i", input, "-af", filter.filter, "-c:a", "pcm_s16le", output]);
    const probe = await runMediaBinary(ff.ffprobePath, ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", output]);
    expect(Number(probe.stdout.trim())).toBeGreaterThan(3.95);
    const silence = await runMediaBinary(ff.ffmpegPath, ["-hide_banner", "-nostdin", "-i", output, "-af", "silencedetect=n=-60dB:d=0.1", "-f", "null", "-"]);
    expect(silence.stderr).toContain("silence_start");
  } finally { rmSync(base, { recursive: true, force: true }); }
}, 30_000);
