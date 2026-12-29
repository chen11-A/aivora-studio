import { runMediaBinary } from "../media/ffmpeg-locator";

export async function makeVideoWithToneMp4(
  ffmpegPath: string,
  outPath: string,
  hexColor: string,
  freqHz: number | null,
  durationSec = 2.4,
): Promise<void> {
  if (freqHz === null) {
    await runMediaBinary(ffmpegPath, [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `color=c=${hexColor}:s=320x180:r=24:d=${durationSec}`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      outPath,
    ]);
    return;
  }
  await runMediaBinary(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `color=c=${hexColor}:s=320x180:r=24:d=${durationSec}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=${freqHz}:duration=${durationSec}`,
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-ar",
    "48000",
    "-ac",
    "2",
    "-shortest",
    outPath,
  ]);
}
