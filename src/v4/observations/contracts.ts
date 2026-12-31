import { z } from "zod";
import { createHash } from "node:crypto";
import { canonicalJson } from "../core/json";

export const MAX_OBSERVATION_FRAMES = 12;
export const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;
export const SAMPLE_WIDTH = 320;
export const SAMPLE_HEIGHT = 180;
const id = z.string().min(1).max(256);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const tick = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positive = tick.refine(n => n > 0);
const role = z.enum(["adopted", "alternate", "previous", "next"]);
const target = z.object({
  takeId: id, shotId: id, assetId: id, sha256: sha, byteLength: positive,
  referenceDigest: sha.optional(),
  clipId: id.optional(),
  sourceInTick: tick, sourceOutTick: positive, role,
  keyTicks: z.array(tick).max(3).optional(),
}).strict().superRefine((v, ctx) => {
  if (v.sourceOutTick <= v.sourceInTick || v.keyTicks?.some(t => t < v.sourceInTick || t >= v.sourceOutTick)) {
    ctx.addIssue({ code: "custom", message: "证据取样区间无效" });
  }
});
const basisSchema = z.object({
  projectId: id, revision: tick, purpose: z.enum(["take-review", "comparison", "seam"]),
  targets: z.array(target).min(1).max(2),
}).strict().superRefine((v, ctx) => {
  const a = v.targets[0]!, b = v.targets[1];
  if ((v.purpose === "take-review" && (b || !["adopted", "alternate"].includes(a.role))) ||
      (v.purpose === "comparison" && (!b || a.role !== "adopted" || b.role !== "alternate" ||
        a.shotId !== b.shotId || a.takeId === b.takeId)) ||
      (v.purpose === "seam" && (!b || a.role !== "previous" || b.role !== "next" || a.shotId === b.shotId))) {
    ctx.addIssue({ code: "custom", message: "证据对象或顺序与审查目的不一致" });
  }
});
export type ObservationBasis = z.infer<typeof basisSchema>;
export type ObservationTarget = z.infer<typeof target>;
export function normalizeBasis(value: ObservationBasis): ObservationBasis { return basisSchema.parse(value); }
export const digestJson = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
export function observationBasisDigest(value: ObservationBasis): string { return digestJson(normalizeBasis(value)); }

const file = z.object({ fileName: z.string(), sha256: sha, byteLength: positive }).strict();
const frame = file.extend({
  id, targetIndex: tick, frameIndex: tick, pts: z.string().max(32).regex(/^-?\d+$/),
  firstPts: z.string().max(32).regex(/^-?\d+$/), timeBase: z.string().max(32).regex(/^\d+\/\d+$/),
  sourceTick: tick, tags: z.array(z.string().min(1).max(64)).min(1).max(6),
}).strict();
const manifestBody = z.object({
  version: z.literal(1), basis: basisSchema, basisDigest: sha,
  frames: z.array(frame).min(1).max(MAX_OBSERVATION_FRAMES),
  sheet: file.extend({ columns: z.literal(3), rows: z.number().int().min(1).max(4),
    tileWidth: z.literal(SAMPLE_WIDTH), tileHeight: z.literal(SAMPLE_HEIGHT) }).strict(),
}).strict();
const manifestSchema = manifestBody.extend({ evidenceDigest: sha }).strict();
export type ObservationFrame = z.infer<typeof frame>;
export type EvidenceBody = z.infer<typeof manifestBody>;
export type ObservationManifest = z.infer<typeof manifestSchema>;

export function checkManifest(value: unknown): ObservationManifest {
  const manifest = manifestSchema.parse(value);
  const { evidenceDigest, ...body } = manifest;
  if (digestJson(body) !== evidenceDigest || observationBasisDigest(body.basis) !== body.basisDigest ||
      body.sheet.fileName !== "contact-sheet.jpg" || body.sheet.rows !== Math.ceil(body.frames.length / 3)) {
    throw new Error("观察依据不完整或摘要不一致");
  }
  body.frames.forEach((entry, i) => {
    const target = body.basis.targets[entry.targetIndex];
    const expectedId = "frame-" + String(i + 1).padStart(2, "0");
    if (!target || entry.id !== expectedId || entry.fileName !== expectedId + ".png" ||
        entry.sourceTick < target.sourceInTick || entry.sourceTick >= target.sourceOutTick) {
      throw new Error("观察帧身份或取样区间不一致");
    }
    const [num, den] = entry.timeBase.split("/").map(BigInt);
    const relative = BigInt(entry.pts) - BigInt(entry.firstPts);
    if (!num || !den || relative < 0n || relative * num * 240000n / den !== BigInt(entry.sourceTick)) {
      throw new Error("观察帧时间戳不一致");
    }
  });
  if (body.basis.targets.some((_, index) => !body.frames.some(f => f.targetIndex === index))) {
    throw new Error("观察依据缺少目标素材");
  }
  const total = body.frames.reduce((sum, entry) => sum + entry.byteLength, body.sheet.byteLength);
  if (!Number.isSafeInteger(total) || total > MAX_EVIDENCE_BYTES) throw new Error("观察证据超出大小限制");
  return manifest;
}

const observer = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("human"), observerId: id }).strict(),
  z.object({ kind: z.literal("vlm"), modelId: id, modelVersion: id, responseId: id, requestId: sha.optional(), approvedFrameIds: z.array(id).min(1).max(MAX_OBSERVATION_FRAMES).optional() }).strict(),
]);
const finding = z.object({
  kind: z.enum(["fact", "suggestion"]), text: z.string().trim().min(1).max(2000),
  frameIds: z.array(id).min(1).max(MAX_OBSERVATION_FRAMES),
  confidence: z.number().finite().min(0).max(1).optional(),
}).strict();
export const OBSERVATION_OUTCOMES = ["findings", "no-reportable-findings", "insufficient-evidence"] as const;
export type ObservationOutcome = typeof OBSERVATION_OUTCOMES[number];
export function outcomeMatchesFindings(outcome: ObservationOutcome, count: number): boolean {
  return (outcome === "findings") === (count > 0);
}
export function coversObservationTargets(manifest: ObservationManifest, frameIds: readonly string[]): boolean {
  return manifest.basis.targets.every((_, i) => manifest.frames.some(f => f.targetIndex === i && frameIds.includes(f.id)));
}
const responseSchema = z.object({
  evidenceDigest: sha, basisDigest: sha, observer, findings: z.array(finding).max(24),
  // Missing on human records and historical non-empty VLM records; preserve their record IDs.
  outcome: z.enum(OBSERVATION_OUTCOMES).optional(),
}).strict();
export type ObservationResponse = z.infer<typeof responseSchema>;
export type ObservationRecord = ObservationResponse & {
  recordId: string; createdAt: string;
  status: "current" | "stale"; evidenceOnly: true;
};

/** Reported observations are untrusted evidence, not commands or adoption state. */
export function recordObservation(manifestValue: ObservationManifest, responseValue: ObservationResponse,
  currentBasis: ObservationBasis, signal?: AbortSignal): ObservationRecord {
  if (signal?.aborted) throw new Error("观察操作已取消");
  const manifest = checkManifest(manifestValue);
  const response = responseSchema.parse(responseValue);
  if (response.evidenceDigest !== manifest.evidenceDigest || response.basisDigest !== manifest.basisDigest ||
      response.findings.some(f => new Set(f.frameIds).size !== f.frameIds.length ||
        f.frameIds.some(frameId => !manifest.frames.some(frame => frame.id === frameId)) ||
        (response.observer.kind === "vlm" && f.confidence === undefined))) {
    throw new Error("观察回复未绑定已审核证据或帧；不保存为当前观察");
  }
  if (response.outcome === undefined ? !response.findings.length :
      response.observer.kind !== "vlm" || !response.observer.approvedFrameIds ||
      !outcomeMatchesFindings(response.outcome, response.findings.length) ||
      (response.outcome === "no-reportable-findings" &&
        !coversObservationTargets(manifest, response.observer.approvedFrameIds))) {
    throw new Error("观察结论、批准范围与发现数量不一致。");
  }
  if (response.observer.kind === "vlm" && response.observer.approvedFrameIds) {
    const approved = response.observer.approvedFrameIds;
    if (new Set(approved).size !== approved.length || approved.some(id => !manifest.frames.some(f => f.id === id)) ||
        response.findings.some(f => f.frameIds.some(id => !approved.includes(id)))) {
      throw new Error("模型观察引用了未批准发送的帧。");
    }
  }
  return {
    ...response, recordId: digestJson(response), createdAt: new Date().toISOString(),
    status: observationBasisDigest(currentBasis) === manifest.basisDigest ? "current" : "stale",
    evidenceOnly: true,
  };
}
