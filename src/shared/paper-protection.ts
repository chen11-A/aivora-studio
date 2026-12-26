import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().min(1).max(256);

// Frame numbers are zero-based, endExclusive is the first editable source frame.
// Do not derive protection from presentation labels or from a browser's duration.
export const InkProtectionSchema = z.object({
  sourceTakeId: id,
  sourceSha: digest,
  candidateSha: digest,
  fps: z.literal(24),
  count: z.number().int().positive(),
  start: z.literal(0),
  endExclusive: z.number().int().positive(),
  origin: z.enum(["locked-tail", "decoded-match", "paper-ink"]),
  reading: z.object({
    openFrames: z.number().int().nonnegative(),
    clearFrames: z.number().int().nonnegative().nullable(),
    targetSec: z.number().positive(),
    clearTicks: z.string().regex(/^[01]{1,240}$/).optional(),
  }).optional(),
}).strict().refine(p => p.endExclusive < p.count && p.sourceSha !== p.candidateSha);
export type InkProtection = z.infer<typeof InkProtectionSchema>;

export const InkComparisonSchema = z.object({
  episodeId: id, takeId: id, sha: digest,
  sourceTakeId: id, sourceSha: digest,
  confirm: InkProtectionSchema.optional(),
}).strict();
export type InkComparison = z.infer<typeof InkComparisonSchema>;

export function firstInkFrame(lock: InkProtection | null | undefined, sha: string) {
  const parsed = InkProtectionSchema.safeParse(lock);
  if (!parsed.success || parsed.data.candidateSha !== sha)
    throw Error("缺少与候选一致的帧保护依据，无法修改。");
  return parsed.data.endExclusive;
}

export function matchedPrefix(source: string[], candidate: string[], minimum: number) {
  if (source.length !== candidate.length || !Number.isInteger(minimum) || minimum < 1)
    throw Error("旧版与候选帧数或保护时间不一致。");
  const end = candidate.findIndex((hash, i) => hash !== source[i]);
  if (end < 0 || candidate.length - end < 2)
    throw Error("两条视频画面相同或剩余可修改部分不足两帧。");
  if (end < minimum) throw Error("对应原片在保护区间内已有不同画面，请重新核对来源。");
  return end;
}
