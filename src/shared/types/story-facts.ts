import { z } from "zod";

const Id = z.string().trim().min(1).max(120);
export const StoryFactInputSchema = z.object({
  projectId: Id, episodeId: Id, shotId: Id,
  branch: z.string().trim().min(1).max(80), storyOrder: z.number().int().min(0).max(1000000000),
  evidence: z.string().trim().min(1).max(500),
  kind: z.enum(["observe_prop", "transfer_prop", "unknown_prop", "world_fact", "character_belief", "character_emotion", "character_relation"]),
  propId: Id.nullable(), fromCharacterId: Id.nullable(), toCharacterId: Id.nullable(),
  fromHand: z.enum(["left", "right", "both", "unknown"]).nullable(),
  toHand: z.enum(["left", "right", "both", "unknown"]).nullable(),
  subjectCharacterId: Id.nullable(), factKey: z.string().trim().max(120),
  factValue: z.enum(["true", "false", "unknown"]).nullable(),
  stateLabel: z.string().trim().max(120).nullable().optional(),
  supersedesId: Id.optional(),
});
export type StoryFactInput = z.infer<typeof StoryFactInputSchema>;
export type StoryFactSelection = { branch: string; events: Array<{ id: string; sourceDigest: string }> };
export type StoryFactBinding = { branch: string; beforeOrder: number; digest: string; status: "unknown" | "conflict" | "observed"; message: string; summary: string[] };
export type StoryFactEvent = StoryFactInput & { id: string; sourceDigest: string; stale: boolean; createdAt: string };
export type StoryFactProjection = {
  events: StoryFactEvent[];
  history: Array<StoryFactEvent & { supersededBy: string }>;
  props: Array<{ propId: string; holderId: string | null; hand: string; sourceId: string; status: "known" | "unknown" | "conflict" }>;
  beliefs: Array<{ subjectCharacterId: string | null; factKey: string; value: "true" | "false" | "unknown"; sourceId: string }>;
  emotions?: Array<{ subjectCharacterId: string; emotionKey: string; stateLabel: string; sourceId: string; stale: boolean }>;
  relations?: Array<{ fromCharacterId: string; toCharacterId: string; relationKey: string; stateLabel: string; sourceId: string; stale: boolean }>;
  warnings: string[];
};
