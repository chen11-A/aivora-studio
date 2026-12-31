import { isRetimed, type RenderPlan } from "../timeline";
import { checkAbort, runMedia } from "./process";
import type { MediaProbe, MediaRenderOptions, MediaTools } from "./types";

export interface H264EncoderSelection {
  readonly codec: string;
  readonly args: readonly string[];
  readonly hardwareAccelerated: boolean;
  readonly fallbackUsed: boolean;
}

const CANDIDATE_HW_ENCODERS: readonly { codec: string; args: readonly string[]; platforms: readonly NodeJS.Platform[] }[] = [
  { codec: "h264_videotoolbox", args: ["-c:v", "h264_videotoolbox", "-b:v", "6M", "-pix_fmt", "yuv420p"], platforms: ["darwin"] },
  { codec: "h264_nvenc", args: ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "20", "-pix_fmt", "yuv420p"], platforms: ["win32", "linux"] },
  { codec: "h264_qsv", args: ["-c:v", "h264_qsv", "-global_quality", "21", "-pix_fmt", "yuv420p"], platforms: ["win32", "linux"] },
  { codec: "h264_amf", args: ["-c:v", "h264_amf", "-rc", "cqp", "-qp_i", "20", "-qp_p", "20", "-pix_fmt", "yuv420p"], platforms: ["win32"] },
];

const SOFTWARE_FALLBACK: H264EncoderSelection = {
  codec: "libx264",
  args: ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"],
  hardwareAccelerated: false,
  fallbackUsed: true,
};

let cachedProbeByFfmpeg = new Map<string, H264EncoderSelection>();

/**
 * Probes actual hardware H.264 encoder availability via a real 2-frame FFmpeg null-mux encode,
 * automatically falling back to `libx264` when no hardware encoder device/driver is usable on this machine.
 */
export async function probeHardwareH264Encoder(
  tools: MediaTools,
  options: { forceRefresh?: boolean } = {},
  signal?: AbortSignal,
): Promise<H264EncoderSelection> {
  checkAbort(signal);
  if (!options.forceRefresh && cachedProbeByFfmpeg.has(tools.ffmpegPath)) {
    return cachedProbeByFfmpeg.get(tools.ffmpegPath)!;
  }

  for (const candidate of CANDIDATE_HW_ENCODERS) {
    if (!candidate.platforms.includes(process.platform)) continue;
    try {
      await runMedia(tools.ffmpegPath, [
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=0x202020:s=128x128:r=30:d=0.1",
        "-frames:v",
        "2",
        ...candidate.args,
        "-f",
        "mp4",
        "-movflags",
        "frag_keyframe+empty_moov",
        "-y",
        process.platform === "win32" ? "NUL" : "/dev/null",
      ], signal);
      const selected: H264EncoderSelection = {
        codec: candidate.codec,
        args: candidate.args,
        hardwareAccelerated: true,
        fallbackUsed: false,
      };
      cachedProbeByFfmpeg.set(tools.ffmpegPath, selected);
      return selected;
    } catch {
      checkAbort(signal);
      // Hardware device unavailable in VM/driver; continue to next candidate or software fallback.
    }
  }

  cachedProbeByFfmpeg.set(tools.ffmpegPath, SOFTWARE_FALLBACK);
  return SOFTWARE_FALLBACK;
}

export function clearHardwareEncoderProbeCache(): void {
  cachedProbeByFfmpeg = new Map();
}

/**
 * Evaluates whether a single-span unmodified H.264/AAC timeline qualifies for lossless GOP-aligned
 * stream copy without re-encoding (`-c copy`). Any cut inside GOP, transition, retime, V2 overlay,
 * burned subtitle, loudness normalization, or canvas resize returns `false` so exact frame re-encode runs.
 */
export function canStreamCopySingleSpan(
  plan: RenderPlan,
  sourceProbe: MediaProbe,
  options: MediaRenderOptions = {},
): boolean {
  if (plan.videoSpans.length !== 1 || plan.transitions.length > 0 || plan.dialogueDucking) return false;
  if (options.subtitles?.plan.cues.length || options.overlay?.clips.length || options.loudness) return false;
  if (plan.audioMode !== "native" || plan.audioSpans.length > 0) return false;

  const span = plan.videoSpans[0]!;
  if (isRetimed(span.retime)) return false;
  if (span.nativeAudio && (span.nativeAudio.participation !== "native-mix" || span.nativeAudio.gain !== 1)) return false;
  if (span.sourceInTick !== 0 || span.timelineStartTick !== 0) return false;

  const video = sourceProbe.video;
  if (sourceProbe.kind !== "video" || !sourceProbe.container.includes("mp4")) return false;
  if (!video || video.codec !== "h264" || video.startTick !== 0) return false;
  if (video.width !== plan.width || video.height !== plan.height) return false;
  if (video.frameRate.num * plan.frameRate.den !== video.frameRate.den * plan.frameRate.num) return false;
  if (span.sourceOutTick !== sourceProbe.durationTick) return false;
  if (sourceProbe.audio && (sourceProbe.audio.codec !== "aac" || sourceProbe.audio.startTick !== 0)) return false;

  return true;
}
