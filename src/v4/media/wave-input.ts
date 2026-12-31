import { open } from "node:fs/promises";
import { LOCAL_INPUT_OPTIONS } from "./process";

/** Periodic PCM can outscore the RIFF signature in MPEG-TS packet sniffing.
 * Pin the demuxer for our own WAV masters or a confirmed WAVE container only.
 * FFmpeg still validates the stream and we still check decoded samples. */
export const WAVE_INPUT_OPTIONS = [...LOCAL_INPUT_OPTIONS, "-f", "wav"] as const;

export async function localInputOptions(path: string) {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(12);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    return bytesRead === 12 && ["RIFF", "RF64", "BW64", "RIFX"].includes(header.toString("latin1", 0, 4)) &&
      header.toString("latin1", 8, 12) === "WAVE" ? WAVE_INPUT_OPTIONS : LOCAL_INPUT_OPTIONS;
  } finally {
    await file.close();
  }
}
