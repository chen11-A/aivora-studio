import { approvalEditBasis } from "../jobs/approval-edit-basis";
import { checkSeamFrameReview, resolveSeamAssetTarget } from "./seam-frame-review";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolveShotEffectiveZone } from "../../shared/continuity-validator";
import { isVideoMediaPath, resolveActiveVisualTake } from "../../shared/media-selection";
import { compileEffectiveNegativePrompt } from "../../shared/prompt-compiler";
import {
  compileSeamContinuationPrompt,
  detectPromptContradictions,
  resolveSeamHandoffCompatibility,
} from "../../shared/seam-continuation-planner";
import type { GenerationPlan, LockedGenerationInput, LockedReferenceMediaItem } from "../../shared/types/jobs";
import type { SeamContinuationCandidate, SubmitSeamApiInput, SubmitSeamApiResult } from "../../shared/types/seam-continuation";
import { GROK_API } from "../auth/grok-oauth";
import type { LockedProviderSnapshot } from "../jobs/job-persistence";
import type { GenerationJobQueue } from "../jobs/job-queue";
import { captureSeamSource, seamSourceError } from "../jobs/seam-source";
import { checkRequiredReferenceUploadSupport, runLiveVideoProviderPreflight } from "../jobs/live-preprod-gate";
import { checkModelPolicy, detectRasterImageMime } from "../providers/model-registry";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { resolveConfinedMediaPath } from "./media-protocol";
import { extractSeamReferenceMedia } from "./seam-reference-media";
import {
  analyzeSeamContinuationTask,
  resolveGroundedSeamReferences,
  upsertSeamCandidateOnNextShot,
} from "./seam-continuation-analysis";

export async function submitSeamContinuationViaApi(
  deps: { projects: ProjectStore; globalConfig: GlobalConfigStore; jobQueue: GenerationJobQueue; approve?: (plan: GenerationPlan) => Promise<boolean> },
  input: SubmitSeamApiInput,
): Promise<SubmitSeamApiResult> {
  const ws = deps.projects.openProject(input.projectId);
  let seamSource;
  try {
    seamSource = captureSeamSource(ws, input);
  } catch (error) {
    return { ok: false, message: seamSourceError(error) };
  }
  const analysis = await analyzeSeamContinuationTask(deps, input);
  if (!analysis.apiProviderConfigured) {
    return { ok: false, message: "尚未在「模型中心」配置已连接/已启用凭据的视频模型，无法直接提交 API。" };
  }
  const prevShot = ws.shots.find((s) => s.id === input.prevShotId);
  const nextShot = ws.shots.find((s) => s.id === input.nextShotId);
  if (!prevShot || !nextShot) return { ok: false, message: "接缝对应的前后镜头不存在" };
  const targetShot = input.placement === "replace_prev" ? prevShot : nextShot;

  const snap = deps.globalConfig.getSnapshot();
  const binding = snap.routing.video;
  if (!binding) return { ok: false, message: "请先指定默认视频模型" };

  let lockedSnap: LockedProviderSnapshot;
  if (binding.source === "oauth") {
    const acc = snap.oauthAccounts.find((a) => a.providerId === binding.sourceId && a.status === "connected");
    if (!acc) return { ok: false, message: "所选官方账号尚未登录或已过期" };
    lockedSnap = {
      source: "oauth",
      sourceId: acc.providerId,
      providerLabel: acc.displayName,
      protocol: acc.providerId === "grok-web" ? "oauth-grok" : "oauth-chatgpt",
      baseUrl: acc.providerId === "grok-web" ? GROK_API : "https://api.openai.com/v1",
      modelId: binding.modelId,
    };
  } else {
    const provider = snap.providers.find((p) => p.id === binding.sourceId && p.enabled && p.hasSecret);
    if (!provider) return { ok: false, message: "所选视频厂家未启用或未保存 API 密钥" };
    lockedSnap = {
      source: "provider",
      sourceId: provider.id,
      providerLabel: provider.name,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      modelId: binding.modelId,
    };
  }

  const prevTake = resolveActiveVisualTake(prevShot, ws.takes);
  const nextTake = resolveActiveVisualTake(nextShot, ws.takes);
  const { groundedRefs, absPathByAssetId, targetZoneLabel, excludedZoneLabels } =
    resolveGroundedSeamReferences(ws, ws.dirPath, prevShot, nextShot, input.placement);
  const prevZone = resolveShotEffectiveZone(ws, prevShot, "out");
  const excludedPrevFromNext = Boolean(prevZone.zoneLabel && excludedZoneLabels.includes(prevZone.zoneLabel));
  const compat = resolveSeamHandoffCompatibility({
    strategy: input.strategy,
    handoffTarget: "api",
    sameZone: analysis.sameZone,
    excludedPrevFromNext,
    hasPrevVideo: Boolean(prevTake && isVideoMediaPath(prevTake.mediaPath)),
    hasNextVideo: Boolean(nextTake && isVideoMediaPath(nextTake.mediaPath)),
    hasGroundedRefs: groundedRefs.length > 0,
    missingSceneLabel: targetZoneLabel && !groundedRefs.some((r) => r.kind === "scene") ? targetZoneLabel : undefined,
    protocol: lockedSnap.protocol,
    modelId: lockedSnap.modelId,
    durationSec: targetShot.durationSec,
  });
  if (compat.blockingReason) return { ok: false, message: compat.blockingReason };

  const policy = checkModelPolicy(lockedSnap.modelId);
  if (!policy.allowed) return { ok: false, message: policy.reason };

  const prompt =
    input.promptOverride?.trim() ||
    compileSeamContinuationPrompt({
      workspace: ws,
      prevShot,
      nextShot,
      strategy: input.strategy,
      actionBeat: input.actionBeat?.trim() || analysis.defaultActionBeat,
      targetZoneLabel,
      excludedZoneLabels,
      groundedRefs,
    });
  const contradictions = detectPromptContradictions({ prompt, excludedZoneLabels, prevShot, nextShot });
  if (contradictions.length > 0 && !input.allowContradictionOverride) {
    return { ok: false, message: `提示词存在连戏自相矛盾：${contradictions.join("；")}` };
  }

  if (compat.includePrevTailFrame && !input.frameReview) {
    return { ok: false, message: "请先提取并确认起帧和目标选择。" };
  }
  const { prevTail, nextHead: extractedNextHead, tailClip } = await extractSeamReferenceMedia({
    workspace: ws,
    previous: prevTake && isVideoMediaPath(prevTake.mediaPath) ? { shot: prevShot, take: prevTake } : undefined,
    next: nextTake && isVideoMediaPath(nextTake.mediaPath) ? { shot: nextShot, take: nextTake } : undefined,
    ...compat,
    includeNextHeadFrame: compat.includePrevTailFrame ? input.frameReview?.targetChoice === "next" : compat.includeNextHeadFrame,
    maxClipSec: 2.5,
  });
  let nextHead = extractedNextHead;
  if (compat.includePrevTailFrame) {
    const reviewed = checkSeamFrameReview({
      first: prevTail, next: extractedNextHead,
      assetTarget: resolveSeamAssetTarget(deps.projects.openProject(input.projectId), input.frameReview?.targetChoice),
      review: input.frameReview, prompt, strategy: input.strategy, placement: input.placement,
    });
    if (!reviewed.ok) return { ok: false, message: reviewed.message };
    nextHead = reviewed.target ?? undefined;
    compat.effectiveVideoGenMode = nextHead ? "first_last" : "first_frame";
    compat.includeNextHeadFrame = Boolean(nextHead);
  }
  const firstFramePath = prevTail?.mediaPath ?? null;
  const lastFramePath = nextHead?.mediaPath ?? null;
  const lastFrameSha = nextHead?.mediaSha256 ?? null;
  const refVideoPath = tailClip?.mediaPath ?? null;
  const refVideoSha = tailClip?.mediaSha256 ?? null;

  const orderedItems: LockedReferenceMediaItem[] = [];
  if (firstFramePath && compat.effectiveVideoGenMode !== "multimodal_ref") {
    const bytes = readFileSync(resolveConfinedMediaPath(ws.dirPath, firstFramePath)!);
    if (!prevTail || createHash("sha256").update(bytes).digest("hex") !== prevTail.mediaSha256) {
      return { ok: false, message: "起帧内容已变化，请重新核对。" };
    }
    orderedItems.push({
      assetId: null, role: "first_frame", label: "前镜采用出点帧", mediaPath: firstFramePath,
      mediaSha256: prevTail.mediaSha256, mime: detectRasterImageMime(bytes)?.mime ?? "image/png",
    });
  }
  if (lastFramePath && lastFrameSha && compat.effectiveVideoGenMode === "first_last") {
    const file = resolveConfinedMediaPath(ws.dirPath, lastFramePath);
    const bytes = file && readFileSync(file);
    const image = bytes && detectRasterImageMime(bytes);
    if (!bytes || !image || createHash("sha256").update(bytes).digest("hex") !== lastFrameSha) {
      return { ok: false, message: "目标画面已变化，请重新核对。" };
    }
    orderedItems.push({
      assetId: null, role: "last_frame", label: input.frameReview?.targetChoice.startsWith("asset:") ? "已确认目标资产" : "后镜采用入点帧", mediaPath: lastFramePath,
      mediaSha256: lastFrameSha, mime: image.mime,
    });
  }
  if (compat.includeLockedRefs) {
    for (const ref of groundedRefs) {
      const abs = absPathByAssetId.get(ref.assetId);
      if (!abs) continue;
      const bytes = readFileSync(abs);
      const det = detectRasterImageMime(bytes);
      if (!det) continue;
      orderedItems.push({
        assetId: ref.assetId, role: ref.kind, label: ref.name, mediaPath: ref.mediaPath,
        mediaSha256: createHash("sha256").update(bytes).digest("hex"), mime: det.mime,
      });
    }
  }

  const preflight = runLiveVideoProviderPreflight({
    protocol: lockedSnap.protocol,
    modelId: lockedSnap.modelId,
    aspectRatio: ws.project.aspectRatio,
    durationSec: targetShot.durationSec,
    videoGenMode: compat.effectiveVideoGenMode,
    hasFirstFrame: Boolean(firstFramePath),
    hasLastFrame: Boolean(lastFramePath),
    hasReferenceVideo: Boolean(refVideoPath),
    subjectImageCount: orderedItems.filter((it) => it.role !== "first_frame" && it.role !== "last_frame").length,
  });
  if (!preflight.ok) return { ok: false, message: preflight.reason };

  const refSupport = checkRequiredReferenceUploadSupport({
    kind: "video",
    protocol: lockedSnap.protocol,
    providerLabel: lockedSnap.providerLabel,
    modelId: lockedSnap.modelId,
    videoGenMode: compat.effectiveVideoGenMode,
    orderedReferenceItems: orderedItems,
    requiredRefAssetIds: compat.includeLockedRefs ? groundedRefs.map((r) => r.assetId) : [],
    hasConfirmedFirstFrame: Boolean(firstFramePath),
    assetNameById: new Map(ws.assets.map((a) => [a.id, a.name])),
  });
  if (!refSupport.ok) return { ok: false, message: refSupport.reason };

  lockedSnap.requestSnapshot = {
    referenceItems: orderedItems,
    sentReferenceItems: refSupport.uploadedItems,
    upstreamAdoptedTake: null,
    continuityDirectives: [prompt],
  };

  const primaryRef = orderedItems[0] ?? null;
  const lockedInput: LockedGenerationInput = {
    finalPrompt: prompt,
    negativePrompt: compileEffectiveNegativePrompt(ws, targetShot, lockedSnap.protocol),
    durationSec: targetShot.durationSec,
    aspectRatio: ws.project.aspectRatio,
    videoGenMode: compat.effectiveVideoGenMode,
    firstFrameMediaPath: firstFramePath,
    firstFrameMediaSha256: prevTail?.mediaSha256 ?? null,
    lastFrameMediaPath: lastFramePath,
    lastFrameMediaSha256: lastFrameSha,
    referenceVideoMediaPath: refVideoPath,
    referenceVideoMediaSha256: refVideoSha,
    nativeAudioEnabled: targetShot.nativeAudioEnabled ?? true,
    referenceMediaPath: primaryRef?.mediaPath ?? null,
    referenceMediaSha256: primaryRef?.mediaSha256 ?? null,
    referenceItems: refSupport.uploadedItems,
    seamContinuationOverride: true,
    seamSource,
    speechVoice: "",
  };
  const inputSha256 = createHash("sha256")
    .update(JSON.stringify({ seamPrev: prevShot.id, seamNext: nextShot.id, strategy: input.strategy, modelId: lockedSnap.modelId, ...lockedInput }))
    .digest("hex");

  const plan: GenerationPlan = {
    editBasis: approvalEditBasis(targetShot),
    planId: `pln_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
    projectId: input.projectId, shotId: targetShot.id, assetId: null,
    shotTitle: `接缝补拍（镜 ${analysis.prevShotIndex}→${analysis.nextShotIndex}）`,
    kind: "video", capability: "video", providerLabel: lockedSnap.providerLabel,
    protocol: lockedSnap.protocol, modelId: lockedSnap.modelId, estimatedSec: 60,
    promptPreview: prompt, injectedRefs: [], missingRequiredRefs: [],
    videoGenMode: compat.effectiveVideoGenMode, firstFramePath, lastFramePath, referenceVideoPath: refVideoPath,
    idempotencyKey: `idem_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    inputSha256, providerSnapshotJson: JSON.stringify(lockedSnap), lockedInput, canRun: true, blockingReason: null,
  };

  if (!deps.approve) return { ok: false, message: "缺少接缝补拍确认窗口，未发送。" };
  const execRes = await deps.jobQueue.confirmAndRunSeamPlan(plan, deps.approve);
  const wsAfter = deps.projects.openProject(input.projectId);
  const newTake = wsAfter.takes.find((t) =>
    t.id === execRes.takeId && t.shotId === targetShot.id && t.kind === "video",
  );

  if (!execRes.ok && execRes.job.status !== "unknown") {
    return { ok: false, message: execRes.message || "接缝 API 生成失败" };
  }

  const now = new Date().toISOString();
  const cand: SeamContinuationCandidate = {
    id: `scand_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
    prevShotId: prevShot.id, nextShotId: nextShot.id,
    strategy: input.strategy, placement: input.placement, handoffTarget: "api",
    status: execRes.ok && newTake ? "returned_candidate" : "api_submitted",
    prompt, actionBeat: input.actionBeat?.trim() || analysis.defaultActionBeat,
    referenceLabels: compat.includeLockedRefs ? groundedRefs.map((r) => r.name) : [],
    excludedZoneLabels, sourcePrevTakeId: analysis.prevAdoptedTakeId,
    sourcePrevTrimInSec: analysis.prevTrimInSec, sourcePrevTrimOutSec: analysis.prevTrimOutSec,
    packDir: null, dropDir: null, flowUrl: null,
    candidateTakeId: newTake?.id ?? null, mediaPath: newTake?.mediaPath ?? null,
    mediaSha256: newTake?.mediaSha256 ?? null, durationSec: newTake?.durationSec ?? null,
    jobId: execRes.job.id, createdAt: now, updatedAt: now,
  };
  const nextWs = upsertSeamCandidateOnNextShot(deps.projects, input.projectId, nextShot.id, cand);
  return {
    ok: true, candidate: cand, workspace: nextWs, jobId: execRes.job.id,
    message: cand.status === "returned_candidate"
      ? "接缝候选片段已生成并存为候选版本（未覆盖原定稿），请在「对比并采用」中检视效果。"
      : execRes.message,
  };
}
