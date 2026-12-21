import { z } from "zod";
import { RouteBindingSchema } from "./provider";

/**
 * v3 Production Schemas covering ALL analyzed Phase 1–3 workflows:
 * - Multi-turn dialogue per shot (`DialogueTurn`)
 * - Base-Look-derived costume/injury asset variants (`AssetVariant`)
 * - Character custom voice profile & cloning reference (`AssetVoiceProfile`)
 * - Per-shot model routing override & 480p draft flag (`ShotModelOverride`)
 * - Scene camera perspective calibration (`ScenePerspectiveCalibration`)
 * - Multi-keyframe & procedural handheld camera settings
 */

export const DialogueTurnSchema = z.object({
  id: z.string().min(1),
  speaker: z.string().max(80).default(""),
  speakerAssetId: z.string().nullable().optional(),
  text: z.string().max(1000).default(""),
  /** Inline stage emotion tag, e.g. `[sighs]`, `[whispers]`, `[sneering]`. */
  emotionTag: z.string().max(80).optional(),
  /** Optional relative start offset inside the shot (sec). */
  offsetSec: z.number().min(0).max(60).optional(),
  /** Optional explicit trim end (sec). */
  trimEndSec: z.number().min(0).max(60).nullable().optional(),
  /** Optional bound speech take id for this turn. */
  speechTakeId: z.string().nullable().optional(),
  /** Off-screen / OS lines force mouth-closed constraints in prompts. */
  isOffScreen: z.boolean().optional(),
});
export type DialogueTurn = z.infer<typeof DialogueTurnSchema>;

export const AssetVariantSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(60),
  description: z.string().max(600).default(""),
  mediaPath: z.string().nullable().default(null),
  mediaSha256: z.string().nullable().default(null),
  /** Must be true for secondary costumes/injuries so UI enforces Base-Look I2I derivation ("换衣不换脸"). */
  baseLookDerived: z.boolean().default(true),
  startSceneId: z.string().nullable().optional(),
  startShotOrderIndex: z.number().int().min(0).nullable().optional(),
});
export type AssetVariant = z.infer<typeof AssetVariantSchema>;

export const AssetVoiceProfileSchema = z.object({
  voiceId: z.string().max(160).nullable().optional(),
  providerProtocol: z.string().max(60).nullable().optional(),
  /** Project-confined relative WAV/MP3 path for zero-shot voice cloning (`Seed-VC` / `Fish` / `CosyVoice`). */
  refAudioPath: z.string().nullable().optional(),
  speed: z.number().min(0.5).max(2.0).default(1.0),
  styleNotes: z.string().max(240).default(""),
  /** Proper-noun / polyphone pronunciation glossary (`陆照 -> 陆 zhào`). */
  pronunciationDict: z.record(z.string(), z.string()).default({}),
});
export type AssetVoiceProfile = z.infer<typeof AssetVoiceProfileSchema>;

export const ShotModelOverrideSchema = z.object({
  image: RouteBindingSchema.nullable().optional(),
  video: RouteBindingSchema.nullable().optional(),
  tts: RouteBindingSchema.nullable().optional(),
  /** When true, prefers lower-cost 480p draft tier before upgrading approved shots to 1080p/4K. */
  draftQuality: z.boolean().optional(),
});
export type ShotModelOverride = z.infer<typeof ShotModelOverrideSchema>;

export const ScenePerspectiveCalibrationSchema = z.object({
  vFovDeg: z.number().min(12).max(120),
  pitchDeg: z.number().min(-70).max(70),
  rollDeg: z.number().min(-45).max(45),
  cameraHeightM: z.number().min(0.2).max(20),
  horizonNormY: z.number().min(-0.5).max(1.5),
  updatedAt: z.string(),
});
export type ScenePerspectiveCalibration = z.infer<typeof ScenePerspectiveCalibrationSchema>;

export const HandheldPresetSchema = z.enum([
  "fluid_head",
  "breathing",
  "handheld_cinema",
  "action_shake",
]);
export type HandheldPreset = z.infer<typeof HandheldPresetSchema>;

export const SpatialEasingSchema = z.enum(["linear", "ease_in_out", "ease_out"]);
export type SpatialEasing = z.infer<typeof SpatialEasingSchema>;

export { V3_IPC_CHANNELS } from "./v3-ipc";

