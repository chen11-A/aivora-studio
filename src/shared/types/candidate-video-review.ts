import { z } from "zod";

const identity = {
  projectId: z.string().min(1), episodeId: z.string().min(1), shotId: z.string().min(1),
  takeId: z.string().min(1), mediaSha256: z.string().regex(/^[a-f0-9]{64}$/i),
};
export const ObservationSchema = z.object({
  dimension: z.enum(["身份", "视觉", "空间", "动作", "摄影", "节奏", "声音"]),
  at: z.number().finite().nonnegative(),
  finding: z.enum(["相符", "偏差", "未知"]),
  voice: z.enum(["未判定", "画内发声", "画外音", "反应镜", "无对白"]),
  detail: z.string().trim().min(1).max(180),
}).strict();
export type ReviewObservation = z.infer<typeof ObservationSchema>;

const second = z.number().finite().nonnegative();
export const ActionAttemptSchema = z.object({
  id: z.string().min(1).max(64), action: z.string().trim().min(1).max(60),
  start: second, contact: second, motion: second, end: second,
  outcome: z.enum(["完成", "滑脱", "未完成", "未知"]),
  pauseFrom: second.optional(), pauseChoice: z.enum(["保留", "可精简", "待比较"]),
  note: z.string().trim().max(160),
  localUse: z.object({ from: second, to: second }).strict().optional(),
}).strict();
export type ActionAttempt = z.infer<typeof ActionAttemptSchema>;
export const viewingReasons = ["仅审看", "主动比选", "唯一可用", "系统默认", "临时占位", "预算妥协", "本次表演例外"] as const;
const viewingSchema = z.object({
  reason: z.enum(viewingReasons),
  // The author confirms this order. Slot positions alone say nothing about viewing.
  order: z.array(z.object({ takeId: z.string().min(1), hash: identity.mediaSha256 }).strict()).max(2),
}).strict();
export type Viewing = z.infer<typeof viewingSchema>;

const decisions = {
  attempts: z.array(ActionAttemptSchema).max(16).optional(),
  viewing: viewingSchema.optional(),
  observations: z.array(ObservationSchema).max(24).optional(),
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
