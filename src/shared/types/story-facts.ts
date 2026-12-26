import { z } from "zod";

const ShortId = z.string().trim().min(1).max(120);
const OptionalShortText = z.string().trim().max(200).default("");

export const StoryFactKindSchema = z.enum([
  "truth",
  "possession",
  "handover",
  "return",
  "character_emotion", "character_relation",
  "knowledge",
  "lie",
  "flashback",
]);
export type StoryFactKind = z.infer<typeof StoryFactKindSchema>;

export const StoryFactHandSchema = z.enum(["left", "right", "both", "unknown"]);
export type StoryFactHand = z.infer<typeof StoryFactHandSchema>;

export const StoryFactEventPayloadSchema = z.object({
  kind: StoryFactKindSchema,
  // Legacy records have no classification. Keep their original text-only digest.
  basis: z.enum(["confirmed", "adopted", "inference"]).optional(),
  sourceTakeId: ShortId.optional(),
  sourceTakeSha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  sourceWindow: z.string().max(160).optional(),
  // Presentation order is optional metadata. Only storyOrder drives the state projection.
  narrativeOrder: z.number().int().min(0).max(1_000_000_000).optional(),
  subject: OptionalShortText,
  object: OptionalShortText,
  holder: OptionalShortText,
  fromHolder: OptionalShortText,
  knowers: z.array(z.string().trim().min(1).max(120)).max(32).default([]),
  hand: StoryFactHandSchema.default("unknown"),
  sourceEpisodeId: ShortId,
  sourceSceneId: z.string().trim().max(120).nullable().default(null),
  sourceShotId: z.string().trim().max(120).nullable().default(null),
  evidence: z.string().trim().min(1).max(600),
});
export type StoryFactEventPayload = z.infer<typeof StoryFactEventPayloadSchema>;
export type StoryFactEventPayloadInput = z.input<typeof StoryFactEventPayloadSchema>;

export const StoryFactInputSchema = z.object({
  projectId: ShortId,
  branch: z.string().trim().min(1).max(80),
  storyOrder: z.number().int().min(0).max(1_000_000_000),
  event: StoryFactEventPayloadSchema,
  supersedesId: ShortId.optional(),
});
export type StoryFactInput = z.infer<typeof StoryFactInputSchema>;
export type StoryFactRawInput = z.input<typeof StoryFactInputSchema>;

export type StoryFactEvent = {
  id: string;
  projectId: string;
  branch: string;
  storyOrder: number;
  event: StoryFactEventPayload;
  sourceDigest: string;
  stale: boolean;
  createdAt: string;
  supersededBy: string | null;
};

export type StoryFactProvenance = {
  eventId: string;
  branch: string;
  storyOrder: number;
  kind: StoryFactKind;
  basis?: StoryFactEventPayload["basis"];
  sourceTakeId?: string;
  sourceEpisodeId: string;
  sourceSceneId: string | null;
  sourceShotId: string | null;
  evidence: string;
  stale: boolean;
};

export type ProjectedPropState = {
  object: string;
  holder: string | null;
  hand: StoryFactHand;
  status: "known" | "unknown" | "conflict";
  returned: boolean;
  provenance: StoryFactProvenance;
  trail: StoryFactProvenance[];
  conflictNote?: string;
};

export type ProjectedKnowledgeState = {
  character: string;
  subject: string;
  /** Lies NEVER set knowsTruth to true. */
  knowsTruth: boolean;
  status: "knows" | "deceived" | "unknown";
  liedBy?: string | null;
  provenance: StoryFactProvenance;
  trail: StoryFactProvenance[];
};

export type ProjectedFlashbackEntry = {
  subject: string;
  object: string;
  holder: string;
  fromHolder: string;
  knowers: string[];
  provenance: StoryFactProvenance;
};

export type StoryFactProjection = {
  projectId: string;
  branch: string;
  beforeOrder: number | null;
  events: StoryFactEvent[];
  allActiveEvents: StoryFactEvent[];
  history: StoryFactEvent[];
  truths?: Array<{ subject: string; provenance: StoryFactProvenance }>;
  props: ProjectedPropState[];
  knowledge: ProjectedKnowledgeState[];
  emotions?: Array<{ subjectCharacterId: string; emotionKey: string; stateLabel: string; sourceId: string; stale: boolean }>;
  relations?: Array<{ fromCharacterId: string; toCharacterId: string; relationKey: string; stateLabel: string; sourceId: string; stale: boolean }>;
  flashbacks: ProjectedFlashbackEntry[];
  warnings: string[];
};

export type StoryFactExceptionAck = {
  conflictKey: string;
  reason: string;
  acknowledgedAt: string;
};

export type StoryFactConflict = {
  key: string;
  kind: "prop_holder" | "character_knowledge" | "projection_conflict" | "source_stale";
  summary: string;
  expected: string;
  actual: string;
  provenance: StoryFactProvenance | null;
  acknowledged: boolean;
  acknowledgedReason?: string;
};

export type StoryFactBinding = {
  projectId: string;
  shotId: string;
  branch: string;
  beforeOrder: number;
  snapshotDigest: string;
  updatedAt: string;
  status: "clear" | "notice" | "acknowledged";
  conflicts: StoryFactConflict[];
  unacknowledgedCount: number;
  acknowledgedExceptions: StoryFactExceptionAck[];
  summary: string[];
  message: string;
};

export type StoryFactSelection = {
  branch: string;
  shotId?: string;
  beforeOrder?: number;
  events: Array<{ id: string; sourceDigest: string }>;
};
