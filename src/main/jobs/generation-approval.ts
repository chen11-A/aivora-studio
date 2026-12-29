import { gptCatalogEvidence } from "./gpt-catalog-gate";
import { isOpenAiProject } from "../../shared/openai-catalog";
import { requestedSeconds } from "./plan-duration-note";
import { repeatedRepair } from "../../shared/repair-triage";
import { isEpisodeFrozen } from "../../shared/rework-impact";
import { readSampleCoverage } from "../storage/creative-decisions";
import { sampleDependencies, batchSampleProblem, shotDecisionBasis } from "./sample-approval";
import { estimateXaiMedia, xaiMediaProblem } from "../../shared/xai-api";
import { bindVideoControls } from "./video-control-proof";
import { speechReuse } from "./speech-partial";
import { textOutboundScope } from "./outbound-check";
import { GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";
import { getProjectBudgetSummary } from "./budget-policy";
import type { SqliteDriver } from "../storage/sqlite-driver";
import type { GenerationPlan } from "../../shared/types/jobs";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { assertOutboundRights } from "../storage/outbound-rights";
import { resolveVideoQualityTierSpec } from "./animatic-timing";
import { quotePaidAction } from "./budget-pricing";
import type { LockedProviderSnapshot } from "./job-persistence";
import { speechCatalogProblem } from "../../shared/speech-catalog";
import { lockedModelAvailability } from "./locked-model-availability";

export function generationQuote(plan: GenerationPlan, snap: LockedProviderSnapshot) {
  const durationSec = plan.kind === "video"
    ? requestedSeconds(snap.protocol, snap.modelId, plan.lockedInput.durationSec) : plan.lockedInput.durationSec;
  if (snap.protocol === "xai-official") {
    const l = plan.lockedInput;
    const problem = xaiMediaProblem(plan.kind, snap.modelId, l);
    if (problem) throw new Error(problem);
    return estimateXaiMedia(snap.modelId, durationSec, l.qualityTier === "draft", !!l.referenceMediaPath);
  }
  const resolution = plan.kind === "video" ? resolveVideoQualityTierSpec({
    protocol: snap.protocol, modelId: snap.modelId, tier: plan.lockedInput.qualityTier ?? "final",
  }).pricingResolution : undefined;
  return quotePaidAction({ kind: plan.kind, durationSec, modelId: snap.modelId, resolution })
    .quotedCents * ((plan.lockedInput.speechTurns?.length || 1) - (snap.speechRetry?.reuse.length ?? 0));
}

// Match the dispatcher branches. Speech sends text and voice identifiers, not a local audio file.
function outboundScope(plan: GenerationPlan, snap: LockedProviderSnapshot) {
  const input = plan.lockedInput;
  const kinds: ("text" | "image" | "video")[] = ["text"];
  const paths = new Set<string>(), digests = new Set<string>(), assetIds = new Set<string>();
  const add = (path?: string | null, digest?: string | null, asset?: string | null) => {
    if (!path) return;
    paths.add(path);
    if (digest) digests.add(digest);
    if (asset) assetIds.add(asset);
  };
  if (plan.assetId) assetIds.add(plan.assetId);
  for (const ref of plan.injectedRefs) assetIds.add(ref.assetId);
  if (input.speechOwner?.speakerAssetId) assetIds.add(input.speechOwner.speakerAssetId);
  for (const turn of snap.multiSpeechTurns ?? []) if (turn.speakerAssetId) assetIds.add(turn.speakerAssetId);
  if (!plan.assetId && plan.kind !== "speech") {
    for (const ref of snap.requestSnapshot?.sentReferenceItems ?? [])
      add(ref.mediaPath, ref.mediaSha256, ref.assetId);
    const multi = plan.kind === "image" || (input.videoGenMode === "multimodal_ref" && plan.protocol !== "oauth-grok");
    const refs = multi ? input.referenceItems ?? [] : [];
    for (const ref of refs) add(ref.mediaPath, ref.mediaSha256, ref.assetId);
    if (!refs.length || plan.protocol === "comfy-worker") add(input.referenceMediaPath, input.referenceMediaSha256);
    if (plan.kind === "video" && input.videoGenMode === "first_last" &&
        plan.protocol !== "comfy-worker" && plan.protocol !== "oauth-grok")
      add(input.lastFrameMediaPath, input.lastFrameMediaSha256);
    if (paths.size) kinds.push("image");
    if (plan.kind === "video" && multi && input.referenceVideoMediaPath &&
        (plan.protocol === "seedance-video" || plan.protocol === "comfy-worker")) {
      kinds.push("video");
      add(input.referenceVideoMediaPath, input.referenceVideoMediaSha256);
    }
  }
  const files = [...paths];
  const prompts = [input.finalPrompt, input.negativePrompt, input.speechStyle, ...(input.speechTurns ?? []).map(t => t.text)]
    .filter((p): p is string => !!p);
  return { ...textOutboundScope(prompts, { kinds, paths: files, digests: [...digests], assetIds: [...assetIds] }), paths: files };
}

function checkQuoteCoverage(db: SqliteDriver, plan: GenerationPlan) {
  if (getProjectBudgetSummary(db, plan.projectId).creditsOnly)
    throw new Error("仅用赠金，当前渠道无法证明与实付隔离，未放行。");
  if (plan.protocol === "xai-official") {
    const budget = getProjectBudgetSummary(db, plan.projectId);
    if (budget.maxBudgetCents > 0 || budget.hardFreeze)
      throw new Error("xAI 仅有公开参考价，无法确认最终计价。预算有上限或已冻结，未发送。");
    return;
  }
  if (plan.modelId !== GEMINI_OMNI_VIDEO_MODEL || plan.kind !== "video") return;
  const budget = getProjectBudgetSummary(db, plan.projectId);
  if (budget.maxBudgetCents > 0 || budget.hardFreeze)
    throw new Error("Omni 仅能预估输出，输入费用和赠金无法核实。在预算上限或冻结状态下不能发送。");
}

export function bindGeneration(plan: GenerationPlan, projects: ProjectStore, config: GlobalConfigStore) {
  if (!plan.canRun || !plan.providerSnapshotJson || plan.flowExportOnly) return;
  const snap = JSON.parse(plan.providerSnapshotJson) as LockedProviderSnapshot;
  const scope = outboundScope(plan, snap);
  if (plan.kind === "image") snap.gptCatalogEvidence = gptCatalogEvidence(config.getSnapshot(), snap, "image") ?? undefined;
  if (snap.source === "provider") {
    const revision = config.providerCatalogRevision(snap.sourceId);
    if (!revision) throw new Error("缺少服务目录依据，请刷新后重新确认。");
    snap.providerCatalogRevision = revision;
  }
  snap.credentialGeneration = config.identity.generation(snap.source, snap.sourceId);
  snap.billingProject = plan.projectId;
  if (snap.multiSpeechTurns?.length) {
    snap.speechRetry = projects.withProjectDb(plan.projectId, (db, dir) => speechReuse(db, dir, plan, snap));
    snap.speechQuoteCents = generationQuote(plan, snap);
    const finished = new Set(snap.speechRetry?.reuse.map(r => r.turn_id));
    const pending = snap.multiSpeechTurns.flatMap((t, i) => finished.has(t.id) ? [] : [i + 1]);
    plan.modelPolicyNotice = [plan.modelPolicyNotice, finished.size
      ? `已完成 ${finished.size} 句。本次仅发送第 ${pending.join("、")} 句，结果保存为候选。`
      : `本次逐句配音共 ${pending.length} 次请求，结果保存为候选。`].filter(Boolean).join(" ");
  }
  snap.approvedCents = generationQuote(plan, snap);
  snap.rightsRevision = projects.withProjectDb(plan.projectId, db => {
    checkQuoteCoverage(db, plan);
    return assertOutboundRights(db, plan.projectId, scope);
  });
  bindVideoControls(plan, snap);
  plan.providerSnapshotJson = JSON.stringify(snap);
  plan.outbound = { kinds: scope.kinds, files: scope.paths, quotedCents: snap.approvedCents,
    reusedTurns: snap.speechRetry?.reuse.map(r => r.turn_id),
    notice: isOpenAiProject(snap.protocol, snap.baseUrl)
      ? "OpenAI API 单独收费，实际费用可能超过本机预估。限时权益、余额及有效期未核实，可能使用实付。仅限赠金请取消。"
      : snap.protocol === "xai-official"
      ? "xAI API 独立计费。参考价含输入图，按美分向上预估，请以官方回执为准。"
      : plan.modelId === GEMINI_OMNI_VIDEO_MODEL ? "仅预估视频输出，输入等费用另计，无法核实可用赠金。" : undefined,
    recipient: new URL(snap.baseUrl).origin, generation: snap.credentialGeneration.slice(0, 8) };
}

export function assertBillingIdentity(config: GlobalConfigStore, snap: LockedProviderSnapshot, projectId: string) {
  if (!snap.credentialGeneration || snap.billingProject !== projectId ||
      config.identity.generation(snap.source, snap.sourceId) !== snap.credentialGeneration)
    throw new Error("原付费身份无法核实或已变更。新任务请重新确认，历史订单请在原账号查单。");
}

export function assertGenerationCurrent(plan: GenerationPlan, snap: LockedProviderSnapshot, projects: ProjectStore,
  config: GlobalConfigStore, expiresAt: number, paused?: () => boolean, batch = false) {
  if (paused?.() || Date.now() >= expiresAt) throw new Error("任务已暂停或批准已过期，请重新确认。");
  assertBillingIdentity(config, snap, plan.projectId);
  const capability = plan.kind === "speech" ? "tts" : plan.kind;
  const ws = plan.assetId ? null : projects.openProject(plan.projectId);
  const shot = ws?.shots.find(s => s.id === plan.shotId);
  if (ws && (!shot || shot.locked || isEpisodeFrozen(ws, shot.episodeId)))
    throw new Error("本镜缺失、已锁定或分集已冻结，未提交生成请求。");
  if (ws && shot && plan.kind === "video" && !plan.lockedInput.seamContinuationOverride) {
    const reason = repeatedRepair(plan.projectId, shot, ws.takes);
    if (reason) throw new Error(reason);
  }
  if (batch && ws && shot) {
    const ids = [...sampleDependencies(ws, shot)];
    const samples = projects.withProjectDb(plan.projectId, db => readSampleCoverage(db, ws, shot.episodeId, ids));
    const problem = batchSampleProblem(ws, shot, samples);
    if (problem) throw new Error(problem);
  }
  if (plan.creativeBasis && (!ws || !shot || plan.creativeBasis !== shotDecisionBasis(projects, ws, shot).creativeBasis))
    throw new Error("本镜的创作决定或样片依据已变化，请重新核对订单。");
  const binding = (plan.lockedInput.seamContinuationOverride ? undefined : shot?.modelOverride?.[capability]) ?? config.getSnapshot().routing[capability];
  if (!binding || binding.source !== snap.source || binding.sourceId !== snap.sourceId ||
      binding.modelId !== snap.modelId || generationQuote(plan, snap) !== snap.approvedCents)
    throw new Error("模型、路由或报价已变化，请重新确认。");
  if (plan.kind === "image" && (snap.gptCatalogEvidence ?? null) !== gptCatalogEvidence(config.getSnapshot(), snap, "image"))
    throw Error("生图目录依据已变化，请重新确认。");
  const problem = lockedModelAvailability(config, snap, plan.kind) ??
    (plan.kind === "speech" ? speechCatalogProblem(config.getSnapshot(), snap, plan.lockedInput) : null);
  if (problem) throw new Error(problem);
  // A failed refresh followed by the same model returning must not revive a pending approval.
  if (snap.source === "provider" && (!snap.providerCatalogRevision ||
      config.providerCatalogRevision(snap.sourceId) !== snap.providerCatalogRevision))
    throw new Error("服务目录依据已变化，请重新预览并确认。");
  projects.withProjectDb(plan.projectId, db => {
    checkQuoteCoverage(db, plan);
    assertOutboundRights(db, plan.projectId, outboundScope(plan, snap), snap.rightsRevision);
  });
  if (Date.now() >= expiresAt) throw new Error("批准已过期，请重新确认。");
}
