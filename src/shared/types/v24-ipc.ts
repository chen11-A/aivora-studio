import type { ColorGradePreset, ProjectWorkspace } from "./domain";

export type HardwareEncoderId =
  | "h264_nvenc"
  | "h264_qsv"
  | "h264_amf"
  | "h264_vaapi"
  | "libx264";

export type HardwareEncoderPreference = "auto" | "cpu_only";

export type HardwareEncoderProbeResult = {
  availableEncoders: HardwareEncoderId[];
  selectedAutoEncoder: HardwareEncoderId;
  label: string;
  probedAt: string;
};

export type ExportFinishingPackInput = {
  projectId: string;
  episodeId: string;
  fps?: "30/1" | "24000/1001";
};

export type ExportFinishingPackResponse = {
  ok: boolean;
  packDir?: string;
  fcpxmlPath?: string;
  otioPath?: string;
  assPath?: string;
  mediaCount?: number;
  message: string;
};

export const V24_IPC_CHANNELS = {
  EPISODE_UPDATE_COLOR_GRADE: "aivora:v24:episode-update-color-grade",
  SHOT_REORDER: "aivora:v24:shot-reorder",
  SHOT_SPLIT: "aivora:v24:shot-split",
  SHOT_DUPLICATE: "aivora:v24:shot-duplicate",
  MEDIA_PROBE_HW_ENCODER: "aivora:v24:probe-hw-encoder",
  MEDIA_EXPORT_FINISHING_PACK: "aivora:v24:export-finishing-pack",
} as const;

export interface V24DesktopApi {
  updateEpisodeColorGrade(input: {
    projectId: string;
    episodeId: string;
    colorGradePreset: ColorGradePreset;
  }): Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>;
  reorderEpisodeShots(input: {
    projectId: string;
    episodeId: string;
    orderedShotIds: string[];
  }): Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>;
  splitShotAtTime(input: {
    projectId: string;
    shotId: string;
    splitOffsetSec: number;
  }): Promise<{
    ok: boolean;
    workspace?: ProjectWorkspace;
    firstShotId?: string;
    secondShotId?: string;
    message: string;
  }>;
  duplicateShot(input: {
    projectId: string;
    shotId: string;
  }): Promise<{
    ok: boolean;
    workspace?: ProjectWorkspace;
    newShotId?: string;
    message: string;
  }>;
  probeHardwareEncoder(): Promise<HardwareEncoderProbeResult>;
  exportFinishingPack(input: ExportFinishingPackInput): Promise<ExportFinishingPackResponse>;
}
