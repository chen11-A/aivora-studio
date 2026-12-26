import { z } from "zod";

// A journal captures the edit decision as rendered, before mastering. No prompt, media path or dialogue.
const source = z.object({
  delaySec: z.number().nonnegative().optional(), playbackRate: z.number().positive().optional(),
  id: z.string().nullable(), hash: z.string().nullable(), from: z.number(), to: z.number().nullable(),
});
export const RenderAudioSchema = z.object({
  // Source spans are planned before J/L cuts and mixing, never a final audible-use measurement.
  basis: z.literal("segment_plan").optional(), crossShotReviewRequired: z.literal(true).optional(),
  native: source.nullable(), speech: source.nullable(), preserved: z.boolean(),
});
export type RenderAudio = z.infer<typeof RenderAudioSchema>;
export const DeliveryUsageSchema = z.array(z.object({
  shotId: z.string(), takeId: z.string(), hash: z.string().nullable(),
  from: z.number(), to: z.number(), rate: z.number(), freeze: z.number(),
  start: z.number(), end: z.number(), audio: RenderAudioSchema.nullable(),
  evidence: z.object({
    clearStart: z.number().finite(), clearEnd: z.number().finite(),
    reviews: z.array(z.object({ takeId:z.string(), hash:z.string(), revision:z.number().int().positive() })).max(3),
  }).optional(),
}));
export type DeliveryUsage = z.infer<typeof DeliveryUsageSchema>;
export function readDeliveryUsage(input: unknown) {
  const usage = DeliveryUsageSchema.safeParse(input);
  return usage.success ? usage.data : undefined;
}
