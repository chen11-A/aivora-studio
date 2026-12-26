import { z } from "zod";
import {
  AllowedContinuityChangeSchema,
  SeamVisualReviewSchema,
  ShotContinuitySnapshotSchema,
  UpstreamSeamRefSchema,
} from "./continuity";
import { SeamContinuationCandidateSchema } from "./seam-continuation";

export const PerformanceProfileSchema = z.enum([
  "standard",
  "micro_closeup",
  "action_sequence",
  "hand_object_contact",
]);
export type PerformanceProfile = z.infer<typeof PerformanceProfileSchema>;

export const MotionAmplitudeSchema = z.enum(["restrained", "moderate", "expressive"]);
export type MotionAmplitude = z.infer<typeof MotionAmplitudeSchema>;

export const PERFORMANCE_PROFILE_META: Record<
  PerformanceProfile,
  { label: string; shortLabel: string; hint: string; defaultAmplitude: MotionAmplitude }
> = {
  standard: {
    label: "标准叙事",
    shortLabel: "标准",
    hint: "常规 2–3 拍推进事件，清晰交代起势与收势",
    defaultAmplitude: "moderate",
  },
  micro_closeup: {
    label: "特写微表演",
    shortLabel: "微表演",
    hint: "克制幅度 · 先眼神/呼吸 → 再头部 → 发丝滞后，留足静止留白",
    defaultAmplitude: "restrained",
  },
  action_sequence: {
    label: "动作连拍",
    shortLabel: "动作连拍",
    hint: "锁死多阶段道具/走位先后因果、接触落点与反作用力",
    defaultAmplitude: "moderate",
  },
  hand_object_contact: {
    label: "手物精细接触",
    shortLabel: "手物接触",
    hint: "4 阶段物理接触：来源静止 → 触碰建立 → 随手联动位移 → 定格留白（防悬空穿模）",
    defaultAmplitude: "restrained",
  },
};

export const MOTION_AMPLITUDE_LABELS: Record<MotionAmplitude, string> = {
  restrained: "克制微幅",
  moderate: "自然适中",
  expressive: "鲜明有力",
};

/**
 * Recommends the most suitable performance profile from shot scale, duration, and action verbs.
 */
export function recommendPerformanceProfile(shot: {
  scale?: string;
  durationSec?: number;
  visualPrompt?: string;
  title?: string;
}): PerformanceProfile {
  const text = `${shot.visualPrompt ?? ""} ${shot.title ?? ""}`;
  const isCloseFrame = shot.scale === "特写" || shot.scale === "近景";
  const isFineHandContact =
    /(?:信纸|信角|信封|书页|揭开|抽出|夹在|捏住|指尖|手指|拇指|食指|翻开|拆开|拧开)/.test(text);
  const isClosePropContact =
    isCloseFrame && /(?:钥匙|门把|茶杯|水杯|递给|递出|推给|掏出|握紧|攥紧)/.test(text);
  if (isFineHandContact || isClosePropContact) return "hand_object_contact";
  const isPropOrAction =
    /(?:放在|放下|放钥匙|摆在|递给|递出|推给|掏出|拿起|捡起|合上|推开|关上|握紧|攥紧|收手|拔剑|挥|奔跑|追逐|打斗|倒茶|摔|撞|推门|起身走)/.test(
      text,
    );
  if (isPropOrAction) return "action_sequence";
  const dur = Number(shot.durationSec ?? 4);
  if (shot.scale === "特写" || (shot.scale === "近景" && dur >= 5)) {
    return "micro_closeup";
  }
  return "standard";
}

export const ShotPerformanceBeatSchema = z.object({
  order: z.number().int().min(1),
  timeRange: z.string().max(40).default(""),
  action: z.string().min(1).max(600),
});
export type ShotPerformanceBeat = z.infer<typeof ShotPerformanceBeatSchema>;

export const ShotPerformanceSuggestionsSchema = z.object({
  scale: z.enum(["远景", "全景", "中景", "近景", "特写"]).optional(),
  cameraMove: z.enum(["固定", "缓推", "缓拉", "横摇", "跟拍", "微摇"]).optional(),
  durationSec: z.number().min(0.5).max(30).optional(),
  note: z.string().max(300).optional(),
});
export type ShotPerformanceSuggestions = z.infer<typeof ShotPerformanceSuggestionsSchema>;

/**
 * Single-shot structured performance sheet stored independently on `shots.performance_sheet_json`.
 * Never flattens into `visualPrompt`, never silently alters shot scale/camera/duration/refs.
 */
export const ShotPerformanceSheetSchema = z.object({
  technique: z.object({
    cardId: z.string().uuid(),
    eventId: z.string().uuid().optional(),
    purpose: z.enum(["prop", "reaction", "glance", "animation", "sound"]),
    instruction: z.string().trim().min(1).max(360),
    spatialCheck: z.string().trim().min(1).max(160),
    shotId: z.string().min(1),
    projectId: z.string().min(1),
  }).strict().optional(),
  profile: PerformanceProfileSchema.optional(),
  amplitude: MotionAmplitudeSchema.optional(),
  intent: z.string().default(""),
  openingState: z.string().default(""),
  beats: z.array(ShotPerformanceBeatSchema).min(1),
  keepConstraints: z.array(z.string().min(1)).default([]),
  endingState: z.string().default(""),
  continuityIn: ShotContinuitySnapshotSchema.optional(),
  continuityOut: ShotContinuitySnapshotSchema.optional(),
  allowedChanges: z.array(AllowedContinuityChangeSchema).optional(),
  upstreamSeam: UpstreamSeamRefSchema.nullable().optional(),
  seamVisualReview: SeamVisualReviewSchema.nullable().optional(),
  seamContinuations: z.array(SeamContinuationCandidateSchema).max(12).optional(),
  suggestions: ShotPerformanceSuggestionsSchema.optional(),
  sourceMode: z.enum(["ai", "offline_draft"]).default("offline_draft"),
  providerSummary: z.string().default(""),
  dependencyDigest: z.string().default(""),
  updatedAt: z.string().default(""),
});
export type ShotPerformanceSheet = z.infer<typeof ShotPerformanceSheetSchema>;
