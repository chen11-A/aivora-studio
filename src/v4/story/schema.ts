import { z } from "zod/v4";

/** One schema defines transport shape and the authoritative local parser. */
const text = z.string().min(1);
const tick = z.number().int().nonnegative();
const refs = z.array(text);
const quote = z.strictObject({ start: tick, end: tick, quote: text });
const entity = z.strictObject({ id: text, kind: z.enum(["character", "location", "prop"]), name: text, evidence: quote });
const scene = z.strictObject({ id: text, episodeId: text, title: text, locationId: text.nullable() });
const beat = z.strictObject({
  id: text, sceneId: text, kind: z.enum(["action", "dialogue"]), text, evidence: quote,
  speakerId: text.nullable(), speakerEvidence: quote.nullable(), characterIds: refs, props: refs,
});
const expansion = z.strictObject({ beatId: text, kind: z.enum(["establish-space", "reaction", "camera", "performance"]), description: text });
export const outlineResponseSchema = z.strictObject({
  requestId: text, scriptRevision: text, sourceHash: text, chunkId: text,
  entities: z.array(entity), scenes: z.array(scene), beats: z.array(beat),
  proposedExpansions: z.array(expansion),
});

const line = z.strictObject({ beatId: text, speakerId: text, text });
const shot = z.strictObject({ id: text, sceneId: text, title: text, beatIds: refs, lines: z.array(line),
  durationTick: tick, referenceEntityIds: refs, referenceCandidateIds: refs });
export const directorResponseSchema = z.strictObject({
  requestId: text, scriptRevision: text, outlineId: text, planId: text,
  shots: z.array(shot).min(1), proposedExpansions: z.array(expansion),
});

export type OutlineResponse = z.infer<typeof outlineResponseSchema>;
export type DirectorResponse = z.infer<typeof directorResponseSchema>;
export type SourceQuote = z.infer<typeof quote>;
export type Expansion = z.infer<typeof expansion>;
export function transportSchema(schema: typeof outlineResponseSchema | typeof directorResponseSchema): Record<string, unknown> {
  const json = z.toJSONSchema(schema);
  delete json.$schema;
  return json;
}
