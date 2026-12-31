import { randomUUID } from "node:crypto";
import { z } from "zod";
import { canonicalJson } from "../core/json";
import { currentObservationTargets, type StoredObservation } from "../core/observation-state";
import type { DirectorRevisionCard } from "../film";
import {
  coversObservationTargets,
  MAX_OBSERVATION_FRAMES,
  OBSERVATION_OUTCOMES,
  outcomeMatchesFindings,
  readApprovedObservationEvidence,
  type EvidenceApproval,
  type ObservationManifest,
  type ObservationOutcome,
  type ObservationRecord,
} from "../observations";
import { classifyGenerationFailure } from "../production/continuation";
import {
  executeOpenAiText,
  prepareOpenAiRequest,
  type ProviderScope,
  type Target,
} from "../providers";
import { resolveActiveCapability, routeSeal, guardedTransport, type CloudGatewayContext } from "./cloud-gateway";
import type { Snapshot } from "./contracts";
import type { StagedReceiptPayload } from "./receipt-ingestor";

const visionOutputSchema = z.object({
  outcome: z.enum(OBSERVATION_OUTCOMES),
  findings: z.array(z.object({
    kind: z.enum(["fact", "suggestion"]),
    text: z.string().trim().min(1).max(2000),
    frameIds: z.array(z.string()).min(1).max(MAX_OBSERVATION_FRAMES),
    confidence: z.number().finite().min(0).max(1),
  }).strict()).max(24),
}).strict();

function buildVisionJsonSchema(frameIds: readonly string[], outcomes: readonly ObservationOutcome[]): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["outcome", "findings"],
    properties: {
      outcome: { type: "string", enum: outcomes },
      findings: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["kind", "text", "frameIds", "confidence"],
          properties: {
            kind: { type: "string", enum: ["fact", "suggestion"] },
            text: { type: "string" },
            frameIds: { type: "array", items: { type: "string", enum: frameIds } },
            confidence: { type: "number" },
          },
        },
      },
    },
  };
}

/**
 * Checks whether an existing VLM observation record already covers the exact `(mediaSha256, range, purpose)`
 * content digest (`manifest.evidenceDigest`) and approved frame set, avoiding duplicate VLM spend!
 */
export function findCachedVisionObservation(
  existing: readonly StoredObservation[],
  manifest: ObservationManifest,
  approvedFrameIds: readonly string[],
): StoredObservation | undefined {
  const key = [...approvedFrameIds].sort().join(",");
  return existing.find((entry) => {
    if (entry.manifest.evidenceDigest !== manifest.evidenceDigest) return false;
    if (entry.record.observer.kind !== "vlm") return false;
    const prevFrames = [...(entry.record.observer.approvedFrameIds ?? [])].sort().join(",");
    return prevFrames === key;
  });
}

/**
 * Dispatches a post-adoption (or comparison/seam) OpenAI VLM observation request under R3 3-tier
 * Grant-Only budget reservation, reusing cached evidence when identical `(mediaSha256, range, purpose)` was already observed,
 * and staging `vision-observation` into `runtime.v4.sqlite`.
 */
export async function dispatchCloudVisionObservation(
  ctx: CloudGatewayContext,
  snapshot: Snapshot,
  observationDir: string,
  manifest: ObservationManifest,
  approval: EvidenceApproval,
  existingObservations: readonly StoredObservation[],
  options: { maxOutputTokens?: number; singleRequestOverrideId?: string } = {},
): Promise<{ cached: true; record: ObservationRecord } | { cached: false; requestId: string; receiptId: string }> {
  const now = () => (ctx.now ?? Date.now)();
  const frameIds = approval.selection.kind === "sheet"
    ? manifest.frames.map((f) => f.id)
    : approval.selection.frameIds.slice();

  const hit = findCachedVisionObservation(existingObservations, manifest, frameIds);
  if (hit) {
    return { cached: true, record: hit.record };
  }

  const { scope, capability } = resolveActiveCapability(ctx, "vision");
  const seal = routeSeal(ctx,"vision");
  if (scope.provider !== "openai") {
    throw new Error("当前已验证的 VLM 画面观察适配器为 OpenAI Vision（Responses API）。");
  }

  const verifiedEvidence = await readApprovedObservationEvidence(
    observationDir,
    approval,
    () => manifest.basis,
  );
  const orderedFrames = frameIds.map((id) => {
    const frame = manifest.frames.find((f) => f.id === id)!;
    return { id, role: manifest.basis.targets[frame.targetIndex]!.role, sourceTick: frame.sourceTick };
  });
  const allTargets = coversObservationTargets(manifest, frameIds);
  const outcomes = allTargets ? OBSERVATION_OUTCOMES : (["findings", "insufficient-evidence"] as const);
  const prompt =
    "仅根据附带的实际静态画面提供中文观察候选。输出 outcome 与 findings。outcome 为 findings 时列出确有依据的发现，每项含 kind（fact 或 suggestion）、text、frameIds（须为已给出的实际帧）、confidence（0 到 1）。没有值得报告的发现时用 no-reportable-findings，证据不足时用 insufficient-evidence；不得编造未见动作或发出自动剪辑指令。\n" +
    canonicalJson({
      purpose: manifest.basis.purpose,
      layout: approval.selection.kind === "sheet" ? "单张接触表九宫格" : "逐张独立原帧",
      frames: orderedFrames,
    });

  const target: Target = {
    projectId: manifest.basis.projectId,
    targetId: manifest.evidenceDigest,
    revision: manifest.basisDigest,
  };
  const maxOutputTokens = options.maxOutputTokens ?? 1024;
  const prepared = prepareOpenAiRequest(capability, target, randomUUID(), {
    task: "vision",
    prompt,
    schema: buildVisionJsonSchema(frameIds, outcomes),
    maxOutputTokens,
    images: verifiedEvidence.images,
  }, now());

  const auth = ctx.runtimeStore.authorizeRequest(
    prepared,
    "vision",
    {
      maxInputChars: prompt.length,
      maxOutputTokens,
      referenceImageCount: verifiedEvidence.images.length,
    },
    { now: now(), ...(options.singleRequestOverrideId ? { singleRequestOverrideId: options.singleRequestOverrideId } : {}) },
  );

  const transport = guardedTransport(ctx,"vision",seal,auth.credit.expiresAt);
  const result = await executeOpenAiText<z.infer<typeof visionOutputSchema>>(
    prepared,
    {
      ledger: ctx.runtimeStore.ledger,
      approval: auth.approval,
      verifyCreditOnly: () => auth.credit,
      resolveCredential: (s: ProviderScope) => ctx.providerSettings.resolveCredentialForScope({
        provider: s.provider ?? "openai",
        accountId: s.accountId,
        credentialRevision: s.credentialRevision,
        billingScope: s.billingScope,
        remoteProjectId: s.remoteProjectId,
      }),
      currentCapability: () => capability,
      currentTarget: (id: string) => (id === target.targetId && currentObservationTargets(snapshot, manifest.basis) ? target : null),
      transport,
      timeoutMs: 45_000,
      now,
    },
    (raw) => {
      const parsed = visionOutputSchema.parse(raw);
      if (!outcomeMatchesFindings(parsed.outcome, parsed.findings.length) ||
          (parsed.outcome === "no-reportable-findings" && !coversObservationTargets(manifest, frameIds))) {
        throw new Error("VLM 观察结论与批准范围或发现数量不符。");
      }
      if (parsed.findings.some((f) => new Set(f.frameIds).size !== f.frameIds.length || f.frameIds.some((id) => !frameIds.includes(id)))) {
        throw new Error("VLM 观察引用了未批准的帧标识。");
      }
      return parsed;
    },
  );

  const ledgerRecord = ctx.runtimeStore.ledger.find(prepared.id);
  if (!ledgerRecord) throw new Error("VLM 观察缺少全局账本记录。");
  if (result.kind !== "candidate") {
    throw new Error("观察对象在 VLM 返回前已变更，迟到结果未污染当前采用版本。");
  }

  const payload: StagedReceiptPayload = {
    kind: "vision-observation",
    manifest,
    response: {
      evidenceDigest: manifest.evidenceDigest,
      basisDigest: manifest.basisDigest,
      observer: {
        kind: "vlm",
        modelId: prepared.scope.model,
        modelVersion: prepared.scope.modelVersion,
        responseId: result.responseId,
        requestId: prepared.id,
        approvedFrameIds: frameIds,
      },
      outcome: result.candidate.outcome,
      findings: result.candidate.findings,
    },
    current: { ...manifest.basis, revision: snapshot.revision },
    verification: {
      receipt: {
        request_id: ledgerRecord.request_id,
        target_revision: ledgerRecord.target_revision,
        response_id: ledgerRecord.response_id,
        state: ledgerRecord.state,
        model: ledgerRecord.model,
        model_version: ledgerRecord.model_version,
      },
      sourceStillVerified: true,
    },
  };

  const receipt = ctx.runtimeStore.stageCompletedReceipt({
    requestId: prepared.id,
    responseId: result.responseId,
    projectId: snapshot.project.id,
    task: "vision",
    targetId: manifest.evidenceDigest,
    basis: { evidenceDigest: manifest.evidenceDigest, basisDigest: manifest.basisDigest },
    payload,
    now: now(),
  });

  return { cached: false, requestId: prepared.id, receiptId: receipt.receiptId };
}

/**
 * Converts a specific finding from a VLM or human `ObservationRecord` into a versioned
 * `DirectorRevisionCard` (`templateVersion: "v1"`) so retakes explicitly incorporate the fix.
 */
export function revisionCardFromObservation(
  shotId: string,
  record: ObservationRecord,
  findingIndex = 0,
  actionInstructionOverride?: string,
): DirectorRevisionCard {
  const finding = record.findings[findingIndex];
  if (!finding) {
    throw new Error("所选观察记录中没有可转化为导演修订卡的发现项。");
  }
  const classified = classifyGenerationFailure(finding.text);
  return {
    id: randomUUID(),
    templateVersion: "v1",
    shotId,
    observationRecordId: record.recordId,
    category: classified.category,
    issueSummary: finding.text,
    actionInstruction: actionInstructionOverride?.trim() || classified.remediation,
    createdAt: new Date().toISOString(),
  };
}
