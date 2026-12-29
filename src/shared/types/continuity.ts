import { z } from "zod";

/**
 * Structured continuity state attached to existing Scene Production Sheets and Shot Performance Sheets
 * (never creates a parallel project-state system; all fields are optional so legacy projects open cleanly).
 * Rule: unknown values stay explicitly `"unknown"` or omitted — never fabricated by heuristics.
 */

export const ContinuityHandSchema = z.enum(["left", "right", "both", "none", "unknown"]);
export type ContinuityHand = z.infer<typeof ContinuityHandSchema>;

export const LightStateSchema = z.enum(["lit", "unlit", "dim", "natural", "unknown"]);
export type LightState = z.infer<typeof LightStateSchema>;

export const CharacterBlockingSchema = z.object({
  characterName: z.string().trim().min(1).max(60),
  position: z.string().trim().max(120).default("unknown"),
  facing: z.string().trim().max(80).optional(),
  posture: z.string().trim().max(80).optional(),
});
export type CharacterBlocking = z.infer<typeof CharacterBlockingSchema>;

export const PropOwnershipSchema = z.object({
  propAssetId: z.string().trim().min(1).max(140).optional(),
  holderAssetId: z.string().trim().min(1).max(140).optional(),
  propName: z.string().trim().min(1).max(60),
  holder: z.string().trim().min(1).max(80).default("unknown"),
  hand: ContinuityHandSchema.optional(),
  state: z.string().trim().max(120).optional(),
});
export type PropOwnership = z.infer<typeof PropOwnershipSchema>;

export const LightFixtureStateSchema = z.object({
  fixture: z.string().trim().min(1).max(60),
  state: LightStateSchema.default("unknown"),
  note: z.string().trim().max(120).optional(),
});
export type LightFixtureState = z.infer<typeof LightFixtureStateSchema>;

export const ShotContinuitySnapshotSchema = z.object({
  locationZoneId: z.string().trim().max(80).nullable().optional(),
  locationZoneLabel: z.string().trim().max(80).optional(),
  sceneAssetId: z.string().trim().max(80).nullable().optional(),
  excludedZoneLabels: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
  characters: z.array(CharacterBlockingSchema).max(16).optional(),
  propHolders: z.array(PropOwnershipSchema).max(16).optional(),
  lights: z.array(LightFixtureStateSchema).max(12).optional(),
  unknownFields: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
});
export type ShotContinuitySnapshot = z.infer<typeof ShotContinuitySnapshotSchema>;

export const AllowedContinuityChangeKindSchema = z.enum([
  "zone_change",
  "light_change",
  "prop_transfer",
  "position_change",
  "other",
]);
export type AllowedContinuityChangeKind = z.infer<typeof AllowedContinuityChangeKindSchema>;

export const AllowedContinuityChangeSchema = z.object({
  propAssetId: z.string().trim().min(1).max(140).optional(),
  fromHolderAssetId: z.string().trim().min(1).max(140).optional(),
  toHolderAssetId: z.string().trim().min(1).max(140).optional(),
  kind: AllowedContinuityChangeKindSchema,
  summary: z.string().trim().min(1).max(200),
  storyJustification: z.string().trim().max(240).optional(),
  fromValue: z.string().trim().max(80).optional(),
  toValue: z.string().trim().max(80).optional(),
  propName: z.string().trim().max(60).optional(),
  fromHolder: z.string().trim().max(80).optional(),
  toHolder: z.string().trim().max(80).optional(),
  fromHand: ContinuityHandSchema.optional(),
  toHand: ContinuityHandSchema.optional(),
  fixture: z.string().trim().max(60).optional(),
});
export type AllowedContinuityChange = z.infer<typeof AllowedContinuityChangeSchema>;

export const UpstreamSeamRefSchema = z.object({
  targetFrameTakeId: z.string().min(1).optional(),
  sourceShotId: z.string().min(1),
  sourceTakeId: z.string().nullable().default(null),
  sourceTakeVersion: z.number().int().min(1).nullable().optional(),
  sourceTakeSha256: z.string().nullable().optional(),
  sourceTrimInSec: z.number().min(0).optional(),
  sourceTrimOutSec: z.number().min(0).optional(),
  status: z.enum(["aligned", "needs_review"]).default("aligned"),
  reason: z.string().max(240).optional(),
  updatedAt: z.string().optional(),
});
export type UpstreamSeamRef = z.infer<typeof UpstreamSeamRefSchema>;

export type ContinuityValidationError = {
  code:
    | "UNJUSTIFIED_ZONE_CHANGE"
    | "UNJUSTIFIED_LIGHT_CHANGE"
    | "UNJUSTIFIED_PROP_HOLDER_JUMP"
    | "UNJUSTIFIED_PROP_HAND_CHANGE"
    | "UNDECLARED_PROP_TRANSFER";
  shotTitle: string;
  sceneTitle: string;
  message: string;
};

export type UpstreamAdoptedTakeSnapshot = {
  relationBasis?: string;
  relationForbidsTail?: boolean;
  shotId: string;
  shotTitle: string;
  takeId: string | null;
  takeVersion: number | null;
  mediaPath: string | null;
  mediaSha256: string | null;
  trimInSec: number;
  trimOutSec: number;
  sameZone: boolean;
  usedTailAnchor: boolean;
  seamStatus: "aligned" | "needs_review" | "not_applicable";
  seamNote?: string;
};

export const SeamVisualReviewStatusSchema = z.enum(["pending_watch", "verified", "issue"]);
export type SeamVisualReviewStatus = z.infer<typeof SeamVisualReviewStatusSchema>;

export const SeamVisualReviewSchema = z.object({
  status: SeamVisualReviewStatusSchema.default("pending_watch"),
  prevShotId: z.string().min(1),
  prevTakeId: z.string().nullable().default(null),
  nextTakeId: z.string().nullable().default(null),
  prevTrimSig: z.string().max(64).optional(),
  nextTrimSig: z.string().max(64).optional(),
  visualDigest: z.string().max(64).optional(),
  checkedBoth: z.boolean().optional(),
  note: z.string().max(240).optional(),
  updatedAt: z.string().optional(),
});
export type SeamVisualReview = z.infer<typeof SeamVisualReviewSchema>;

