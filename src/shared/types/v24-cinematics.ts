import { z } from "zod";
import type { ProjectWorkspace } from "./domain";

export const PLAYBACK_RATE_OPTIONS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
export type ShotPlaybackRate = (typeof PLAYBACK_RATE_OPTIONS)[number];

export const ShotPlaybackRateSchema = z
  .number()
  .min(0.5)
  .max(2)
  .default(1);

export const ShotImpactFxSchema = z.enum([
  "none",
  "shake_light",
  "shake_heavy",
  "impact_flash",
]);
export type ShotImpactFx = z.infer<typeof ShotImpactFxSchema>;

export const ColorGradePresetSchema = z.enum([
  "none",
  "noir_suspense",
  "warm_ancient",
  "cyber_neon",
  "vintage_film",
  "bw_flashback",
]);
export type ColorGradePreset = z.infer<typeof ColorGradePresetSchema>;

export const ShotColorGradeOverrideSchema = z.enum([
  "inherit",
  "none",
  "noir_suspense",
  "warm_ancient",
  "cyber_neon",
  "vintage_film",
  "bw_flashback",
]);
export type ShotColorGradeOverride = z.infer<typeof ShotColorGradeOverrideSchema>;

export const ShotReframeSchema = z.object({
  zoom: z.number().min(1).max(2.5).default(1),
  panX: z.number().min(-1).max(1).default(0),
  panY: z.number().min(-1).max(1).default(0),
});
export type ShotReframe = z.infer<typeof ShotReframeSchema>;

export type ImpactFxMeta = {
  id: ShotImpactFx;
  label: string;
  shortLabel: string;
  hint: string;
};

export const IMPACT_FX_OPTIONS: ReadonlyArray<ImpactFxMeta> = [
  { id: "none", label: "无特效", shortLabel: "", hint: "正常稳定画面" },
  { id: "shake_light", label: "微震屏", shortLabel: "微震", hint: "轻度手持冲击晃动（对峙/惊愕）" },
  { id: "shake_heavy", label: "强震屏", shortLabel: "强震", hint: "高强度冲击震屏（打斗/爆破/重击）" },
  { id: "impact_flash", label: "闪白冲击", shortLabel: "闪白", hint: "入镜 0.25s 强光闪白（拔剑/反转/觉醒）" },
];

export type ColorGradeMeta = {
  id: ColorGradePreset;
  label: string;
  shortLabel: string;
  hint: string;
  previewCssFilter: string;
  swatchColor: string;
};

export const COLOR_GRADE_OPTIONS: ReadonlyArray<ColorGradeMeta> = [
  {
    id: "none",
    label: "原片直出",
    shortLabel: "",
    hint: "保持素材原始色彩",
    previewCssFilter: "none",
    swatchColor: "#94a3b8",
  },
  {
    id: "noir_suspense",
    label: "暗黑悬疑",
    shortLabel: "悬疑",
    hint: "冷青高反差、压低亮部，适合悬疑/都市反转",
    previewCssFilter: "contrast(1.18) brightness(0.93) saturate(0.78) hue-rotate(-8deg)",
    swatchColor: "#38bdf8",
  },
  {
    id: "warm_ancient",
    label: "暖金古风",
    shortLabel: "古风",
    hint: "暖琥珀高光与柔润饱和度，适合古风/仙侠/情感",
    previewCssFilter: "contrast(1.06) brightness(1.03) saturate(1.16) sepia(0.22)",
    swatchColor: "#f59e0b",
  },
  {
    id: "cyber_neon",
    label: "赛博霓虹",
    shortLabel: "赛博",
    hint: "高饱和青紫反差，适合都市异能/科幻系统流",
    previewCssFilter: "contrast(1.22) saturate(1.38) hue-rotate(8deg)",
    swatchColor: "#c084fc",
  },
  {
    id: "vintage_film",
    label: "怀旧胶片",
    shortLabel: "胶片",
    hint: "微褪色暖黄影调，适合年代剧/温馨回忆",
    previewCssFilter: "contrast(0.95) brightness(1.02) saturate(0.84) sepia(0.32)",
    swatchColor: "#d97706",
  },
  {
    id: "bw_flashback",
    label: "黑白回忆",
    shortLabel: "回忆",
    hint: "高反差黑白影调，常用于单镜闪回/前世记忆",
    previewCssFilter: "grayscale(1) contrast(1.22) brightness(0.98)",
    swatchColor: "#e2e8f0",
  },
];

export function resolveEffectiveColorGrade(
  episodePreset: ColorGradePreset | undefined,
  shotOverride: ShotColorGradeOverride | undefined,
): ColorGradePreset {
  if (shotOverride && shotOverride !== "inherit") return shotOverride;
  return episodePreset ?? "none";
}

export function hasActiveReframe(reframe: ShotReframe | null | undefined): boolean {
  if (!reframe) return false;
  return (
    reframe.zoom > 1.001 ||
    Math.abs(reframe.panX) > 0.001 ||
    Math.abs(reframe.panY) > 0.001
  );
}

export function getColorGradePreviewCss(preset: ColorGradePreset): string {
  return COLOR_GRADE_OPTIONS.find((g) => g.id === preset)?.previewCssFilter ?? "none";
}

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
