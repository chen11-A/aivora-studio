import path from "node:path";
import { rename, unlink } from "node:fs/promises";
import { buildAigcMetadataFfmpegArgs, buildAigcWatermarkDrawtextFilter } from "./aigc-compliance";
import { AUDIO_ENC, BASE_FFMPEG } from "./ffmpeg-presets";
import { buildDialogueMicroFadeFilter, buildRoomToneLavfiSource, inferRoomTonePreset } from "./room-tone";
import type { HardwareEncoderId } from "../../shared/types/v24-cinematics";
import { runWithVideoEncoderFallback } from "./hw-encoder";

type ExecStep = (bin: string, args: string[], opts?: { cwd?: string }) => Promise<{ stdout: string; stderr: string }>;

/**
 * Optional v3 post-mastering pass:
 * - Subtle continuous Room Tone bed (anti-dead-air across cuts) + 3-frame dialogue micro-fades
 * - 2026 AIGC compliance dual-labeling (visible corner badge + MP4 metadata)
 * Only runs when explicitly opted in by the caller so default exports & LUFS tests stay untouched.
 */
export async function applyV3ExportPostPass(params: {
  scratchDir: string;
  masterFile: string;
  totalDurationSec: number;
  sceneText: string;
  ffmpegPath: string;
  encoderId: HardwareEncoderId;
  run: ExecStep;
  burnAigcWatermark?: boolean;
  aigcLabelText?: string;
  embedAigcMetadata?: boolean;
  autoRoomTone?: boolean;
}): Promise<{ encoderUsed?: string; aigcLabeled: boolean; roomTonePreset: string | null }> {
  const { burnAigcWatermark, embedAigcMetadata, autoRoomTone } = params;
  if (!burnAigcWatermark && !embedAigcMetadata && !autoRoomTone) {
    return { aigcLabeled: false, roomTonePreset: null };
  }

  const inputAbs = path.join(params.scratchDir, params.masterFile);
  const tmpOutName = "master_v3.mp4";
  const tmpOutAbs = path.join(params.scratchDir, tmpOutName);
  const preset = autoRoomTone ? inferRoomTonePreset(params.sceneText) : null;
  const lavfiSrc = preset ? buildRoomToneLavfiSource(preset, params.totalDurationSec) : null;
  const metadataArgs = embedAigcMetadata
    ? buildAigcMetadataFfmpegArgs({ modelSummary: "AIVORA v3 Pipeline" })
    : [];

  let encoderUsed: string | undefined;
  const buildBaseAudio = () => {
    if (lavfiSrc) {
      return [
        "-f",
        "lavfi",
        "-i",
        lavfiSrc,
        "-filter_complex",
        `[0:a:0]${buildDialogueMicroFadeFilter(params.totalDurationSec)}[dry];` +
          `[1:a:0]aformat=channel_layouts=stereo,volume=-24dB[bed];` +
          `[dry][bed]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]`,
        "-map",
        "0:v:0",
        "-map",
        "[aout]",
        ...AUDIO_ENC,
      ];
    }
    return ["-c:a", "copy"];
  };

  if (burnAigcWatermark) {
    const vf = buildAigcWatermarkDrawtextFilter(params.aigcLabelText || "AI生成");
    const encRes = await runWithVideoEncoderFallback({
      ffmpegPath: params.ffmpegPath,
      encoderId: params.encoderId,
      cwd: params.scratchDir,
      run: params.run,
      buildArgs: (vArgs) => [
        ...BASE_FFMPEG,
        "-i",
        params.masterFile,
        ...(lavfiSrc ? ["-f", "lavfi", "-i", lavfiSrc] : []),
        "-vf",
        vf,
        ...vArgs,
        ...(lavfiSrc
          ? [
              "-filter_complex",
              `[0:a:0]${buildDialogueMicroFadeFilter(params.totalDurationSec)}[dry];` +
                `[1:a:0]aformat=channel_layouts=stereo,volume=-24dB[bed];` +
                `[dry][bed]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]`,
              "-map",
              "0:v:0",
              "-map",
              "[aout]",
              ...AUDIO_ENC,
            ]
          : ["-c:a", "copy"]),
        ...metadataArgs,
        "-movflags",
        embedAigcMetadata ? "+faststart+use_metadata_tags" : "+faststart",
        tmpOutName,
      ],
    });
    encoderUsed = encRes.encoderUsed;
  } else {
    await params.run(
      params.ffmpegPath,
      [
        ...BASE_FFMPEG,
        "-i",
        params.masterFile,
        ...buildBaseAudio(),
        "-c:v",
        "copy",
        ...metadataArgs,
        "-movflags",
        embedAigcMetadata ? "+faststart+use_metadata_tags" : "+faststart",
        tmpOutName,
      ],
      { cwd: params.scratchDir },
    );
  }

  try {
    await unlink(inputAbs);
  } catch {
    // rename below handles overwrite on POSIX
  }
  await rename(tmpOutAbs, inputAbs);
  return { encoderUsed, aigcLabeled: Boolean(burnAigcWatermark || embedAigcMetadata), roomTonePreset: preset };
}
