import type {
  ColorGradePreset,
  EpisodeSubtitleCue,
  ProjectWorkspace,
  SeamSfxKind,
  ShotActionSfx,
  ShotOverlayCard,
  ShotSeamType,
  ShotTimedCue,
  SpeakerStatus,
  SubtitleAlignmentStatus,
} from "./domain";

export type ShotSplitRestoreSnapshot = {
  episodeBgmJson?: string | null;
  postSplitDigest?: string;
  episodeId: string;
  title: string;
  durationSec: number;
  trimInSec: number;
  trimOutSec: number;
  speechOffsetSec: number;
  speechTrimEndSec: number | null;
  dialogue: string;
  subtitle: string;
  dialogueCues?: ShotTimedCue[];
  subtitleAlignmentStatus?: SubtitleAlignmentStatus;
  speaker: string;
  speakerAssetId: string | null;
  speakerStatus: SpeakerStatus;
  freezeTailSec: number;
  seamTransitionType: ShotSeamType;
  seamTransitionSec: number;
  audioJcutSec: number;
  seamSfxType: SeamSfxKind;
  seamSfxVolumeDb: number;
  actionSfxCues: ShotActionSfx[];
  overlayCard: ShotOverlayCard | null;
  speechPromptSnapshot?: string | null;
  dialogueTurnsJson?: string | null;
};

export type ManualSplitUndo = {
  kind: "shot_split";
  projectId: string;
  episodeId: string;
  firstShotId: string;
  secondShotId: string;
  splitOffsetSec: number;
  label: string;
  timestampMs: number;
  snapshot: ShotSplitRestoreSnapshot | { episodeId: string; postSplitDigest: string };
};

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
  unavailableReasons?: Partial<Record<HardwareEncoderId, string>>;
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
  SHOT_UNSPLIT: "aivora:v24:shot-unsplit",
  SHOT_DUPLICATE: "aivora:v24:shot-duplicate",
  SHOT_AUTO_ALIGN_SUBTITLES: "aivora:v25:shot-auto-align-subtitles",
  EPISODE_IMPORT_SRT_SUBTITLES: "aivora:v25:episode-import-srt-subtitles",
  EPISODE_SET_SUBTITLE_CUES: "aivora:v25:episode-set-subtitle-cues",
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
    snapshot?: ShotSplitRestoreSnapshot;
    subtitleAlignment?: SubtitleAlignmentStatus;
    message: string;
  }>;
  unsplitShot(input: {
    projectId: string;
    firstShotId: string;
    secondShotId: string;
    snapshot: ManualSplitUndo["snapshot"];
  }): Promise<{ ok: boolean; workspace?: ProjectWorkspace; message: string }>;
  duplicateShot(input: {
    projectId: string;
    shotId: string;
  }): Promise<{
    ok: boolean;
    workspace?: ProjectWorkspace;
    newShotId?: string;
    message: string;
  }>;
  autoAlignShotSubtitles(input: {
    projectId: string;
    shotId: string;
  }): Promise<{
    ok: boolean;
    workspace?: ProjectWorkspace;
    cues?: ShotTimedCue[];
    message: string;
  }>;
  importEpisodeSrtSubtitles(input: {
    projectId: string;
    episodeId: string;
    srtFilePath?: string;
  }): Promise<{
    ok: boolean;
    workspace?: ProjectWorkspace;
    matchedShotCount?: number;
    cueCount?: number;
    crossShotCount?: number;
    clippedCount?: number;
    droppedCount?: number;
    message: string;
  }>;
  setEpisodeSubtitleCues(input: {
    projectId: string;
    episodeId: string;
    subtitleCues?: EpisodeSubtitleCue[];
    subtitleCutDigest?: string | null;
  }): Promise<{
    ok: boolean;
    workspace?: ProjectWorkspace;
    message: string;
  }>;
  probeHardwareEncoder(): Promise<HardwareEncoderProbeResult>;
  exportFinishingPack(input: ExportFinishingPackInput): Promise<ExportFinishingPackResponse>;
}
