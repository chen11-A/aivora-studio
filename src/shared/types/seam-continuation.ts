import { z } from "zod";
import type { SeamContinuationCandidate } from "./seam-continuation-ipc";

export * from "./seam-continuation-ipc";

export const SeamRepairStrategySchema = z.enum([
  "trim_only",
  "extend_tail",
  "new_angle",
  "insert_bridge",
]);

export const SeamRepairPlacementSchema = z.enum([
  "replace_next",
  "replace_prev",
  "insert_between",
]);

export const SeamHandoffTargetSchema = z.enum([
  "api",
  "flow_extend",
  "flow_frames",
  "flow_ingredients",
]);

export const SeamCandidateStatusSchema = z.enum([
  "packed_awaiting_manual_flow",
  "api_submitted",
  "returned_candidate",
  "adopted",
  "discarded",
]);

export const SeamContinuationCandidateSchema = z.object({
  id: z.string().min(1),
  prevShotId: z.string().min(1),
  nextShotId: z.string().min(1),
  strategy: SeamRepairStrategySchema,
  placement: SeamRepairPlacementSchema,
  handoffTarget: SeamHandoffTargetSchema,
  status: SeamCandidateStatusSchema,
  prompt: z.string().default(""),
  actionBeat: z.string().default(""),
  referenceLabels: z.array(z.string()).default([]),
  excludedZoneLabels: z.array(z.string()).default([]),
  sourcePrevTakeId: z.string().nullable().default(null),
  sourcePrevTrimInSec: z.number().min(0).default(0),
  sourcePrevTrimOutSec: z.number().min(0).default(0),
  packDir: z.string().nullable().default(null),
  dropDir: z.string().nullable().default(null),
  flowUrl: z.string().nullable().default(null),
  candidateTakeId: z.string().nullable().default(null),
  mediaPath: z.string().nullable().default(null),
  mediaSha256: z.string().nullable().default(null),
  durationSec: z.number().positive().nullable().default(null),
  jobId: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});

type _AssertParsedMatchesCandidate =
  z.infer<typeof SeamContinuationCandidateSchema> extends SeamContinuationCandidate
    ? SeamContinuationCandidate extends z.infer<typeof SeamContinuationCandidateSchema>
      ? true
      : never
    : never;
const _assertCandidateTypeMatches: _AssertParsedMatchesCandidate = true;
void _assertCandidateTypeMatches;
