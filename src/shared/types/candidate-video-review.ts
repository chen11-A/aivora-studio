import { z } from "zod";

const identity = {
  projectId: z.string().min(1), episodeId: z.string().min(1), shotId: z.string().min(1),
  takeId: z.string().min(1), mediaSha256: z.string().regex(/^[a-f0-9]{64}$/i),
};
const decisions = {
  stamp: z.string().min(1).max(256 * 1024),
  marks: z.array(z.enum(["pass", "fail"])).min(1).max(256),
  note: z.string().max(1200), screening: z.string().max(32000),
};
export const CandidateVerdictSchema = z.object({ ...decisions, checkedAt: z.string().datetime() });
export type CandidateVerdict = z.infer<typeof CandidateVerdictSchema>;

export const SaveCandidateReviewSchema = z.object({
  ...identity, ...decisions,
  expectedRevision: z.number().int().nonnegative(),
  legacyFailedAt: z.string().datetime().optional(),
}).strict();
export type SaveCandidateReview = z.infer<typeof SaveCandidateReviewSchema>;

export const CandidateVideoReviewSchema = z.object({
  ...identity, revision: z.number().int().positive(),
  blocked: z.boolean(), verdict: CandidateVerdictSchema.optional(),
});
export type CandidateVideoReview = z.infer<typeof CandidateVideoReviewSchema>;
