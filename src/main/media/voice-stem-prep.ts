import { existsSync } from "node:fs";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

/**
 * Extracts a clean 48kHz PCM WAV track from a generated video clip for STS/VC voice swapping
 * (`Seed-VC` / `ElevenLabs Voice Changer` / `RVC`) or external stem separation (`BS-Roformer`).
 */
export async function extractCleanWavForSts(params: {
  videoAbsPath: string;
  outputWavAbsPath: string;
}): Promise<{ ok: boolean; wavPath?: string; message: string }> {
  if (!existsSync(params.videoAbsPath)) return { ok: false, message: "视频文件不存在" };
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) return { ok: false, message: ff.message };
  await runMediaBinary(
    ff.ffmpegPath,
    [
      "-hide_banner", "-nostdin", "-y",
      "-i", params.videoAbsPath,
      "-vn", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "1",
      params.outputWavAbsPath,
    ],
    { timeoutMs: 45_000 },
  );
  return { ok: true, wavPath: params.outputWavAbsPath, message: "已提取 48kHz 无损干声音轨" };
}

/**
 * Builds an FFmpeg filtergraph that suppresses "mouth bleed" on a non-speaking actor in a 2-person shot
 * by overlaying a feathered crop from a silent listening plate (`Silent-Plate Split Masking`).
 */
export function buildSilentPlateCropMaskFilter(params: {
  /** Normalized region `[0..1]` covering the silent listener's head/mouth area. */
  xNorm: number;
  yNorm: number;
  wNorm: number;
  hNorm: number;
}): string {
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  const x = clamp(params.xNorm).toFixed(4);
  const y = clamp(params.yNorm).toFixed(4);
  const w = Math.max(0.05, clamp(params.wNorm)).toFixed(4);
  const h = Math.max(0.05, clamp(params.hNorm)).toFixed(4);
  return `[1:v]crop=iw*${w}:ih*${h}:iw*${x}:ih*${y},format=rgba[silent_patch];[0:v][silent_patch]overlay=W*${x}:H*${y}:shortest=1[vout]`;
}

/**
 * Replaces a video's audio track seamlessly with a voice-swapped (STS/VC) 48kHz audio track
 * while copying the original video bitstream (`-c:v copy`, ZERO pixel degradation!).
 */
export async function muxVoiceSwappedAudioLossless(params: {
  videoAbsPath: string;
  swappedAudioAbsPath: string;
  outputVideoAbsPath: string;
}): Promise<{ ok: boolean; message: string }> {
  const ff = await probeFfmpegStatus();
  if (!ff.available || !ff.ffmpegPath) return { ok: false, message: ff.message };
  await runMediaBinary(
    ff.ffmpegPath,
    [
      "-hide_banner", "-nostdin", "-y",
      "-i", params.videoAbsPath,
      "-i", params.swappedAudioAbsPath,
      "-map", "0:v:0", "-map", "1:a:0",
      "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
      "-shortest", params.outputVideoAbsPath,
    ],
    { timeoutMs: 45_000 },
  );
  return { ok: true, message: "已无损替换角色音色音轨（画面零重编码，保持原口型帧对齐）" };
}
