import { isFlareImage, projectImageSize } from "../../shared/openai-catalog";
import { directionTrace } from "../../shared/direction-trace";
import { shotDecisionBasis } from "./sample-approval";
import { xaiMediaProblem } from "../../shared/xai-api";
import { approvalEditBasis } from "../jobs/approval-edit-basis";
import { evaluateFirstLastFeasibility } from "../../shared/first-last-feasibility";
import { evaluateEpisodeScriptSyncStatus, STALE_SCRIPT_GENERATION_MESSAGE } from "../../shared/script-sync";
import { buildPreprodChecks } from "./preprod-check-summary";
import { firstFrameCriticalBlock } from "./first-frame-critical-review";
import { speechCatalogProblem } from "../../shared/speech-catalog";
import { finalDirectorReview } from "./final-director-review";
import { invalidShotSpeaker, prepareSpeechTurns, speechTurnBindings } from "./speech-turn-plan";
import { resolveSpeechOwner } from "../../shared/speech-selection";
import { quotePaidAction } from "./budget-pricing";
import { COMPOSITION_TRIAL_LABEL } from "../../shared/types/spatial-stage";
import { checkTailInput } from "./tail-input-check";
import { hasRejectedMedia } from "../../shared/rejected-media";
import { preparedVideoPreflight, videoInputBlockingReason } from "./video-input-preflight";
import { lockedModelAvailability } from "./locked-model-availability";
import { createHash, randomUUID } from "node:crypto";
import { hashConfinedFile } from "./locked-media-integrity";
import { resolveUpstreamAdoptedTakeForShot } from "../../shared/continuity-validator";
import { resolveConfirmedFirstFrameTake, resolveShotSpeechVoiceId } from "../../shared/media-selection";
import { preparePerformanceSheet } from "./plan-performance-sheet";
import { compileEffectiveNegativePrompt, resolveAntiDriftTrack } from "../../shared/prompt-compiler";
import type { BatchWorkspace } from "./batch-workspace";
import type { VideoGenMode } from "../../shared/types/domain";
import type { GenerationPlan, ImageTargetRole, LockedGenerationInput, LockedReferenceMediaItem } from "../../shared/types/jobs";
import type { CapabilityKey } from "../../shared/types/provider";
import { isOmniVideo, videoQuality } from "../../shared/video-quality";
import { selectPlanProvider } from "./plan-provider";
import {
  buildVideoDirectionSuffix,
  compileShotContinuityDirectivesSection,
} from "../providers/cinematic-prompt-builder";
import { checkModelPolicy } from "../providers/model-registry";
import { buildAssetPortraitPrompt, injectLockedReferences } from "../providers/ref-image-injector";
import { resolveShotContinuityPlan } from "../../shared/shot-seam-helpers";
import { resolveVideoQualityTierSpec, type VideoQualityTier } from "./animatic-timing";
import {
  applyMotionOnlyDistillation,
  applyMultiRefSlotHeader,
  buildEffectiveEndFramePrompt,
  resolveSpatialGuideImagePath, planSpeechStyle,
} from "./plan-prompt-shared";
import { buildPlanDurationNote } from "./plan-duration-note";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { hasPendingJobForInputInDb } from "./job-persistence";
import {
  checkRequiredReferenceUploadSupport,
  evaluateLivePreprodForShot,
} from "./live-preprod-gate";
import {
  runPlanExtensionsAfterBuild,
  runPlanExtensionsBeforeBuild,
  type PlanExtension,
} from "./plan-extension";
export function buildGenerationPlan(params: {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  activeInputHashes: ReadonlySet<string>;
  extensions?: ReadonlyArray<PlanExtension>;
  workspaceSnapshot?: BatchWorkspace;
  input: {
    projectId: string;
    shotId: string;
    assetId?: string;
    kind: "image" | "video" | "speech";
    targetRole?: ImageTargetRole;
    qualityTier?: VideoQualityTier;
    flowExportOnly?: boolean;
  };
}): GenerationPlan {
  const { projects, globalConfig, activeInputHashes, extensions, input } = params;
  const ws = params.workspaceSnapshot?.workspace ?? projects.openProject(input.projectId);
  if (ws.project.id !== input.projectId) throw new Error("生成计划作品快照不匹配");
  const isPortrait = Boolean(input.assetId && input.kind === "image");
  const targetRole: ImageTargetRole | undefined =
    !isPortrait && input.kind === "image" ? (input.targetRole ?? "first_frame") : undefined;
  const isEndFrameImage = targetRole === "end_frame";
  const shot = isPortrait ? null : params.workspaceSnapshot?.shotsById.get(input.shotId) ?? ws.shots.find((s) => s.id === input.shotId);
  if (!isPortrait && !shot) throw new Error("镜头不存在");
  const portraitInfo = isPortrait ? buildAssetPortraitPrompt(ws, input.assetId!) : null;
  const videoGenMode: VideoGenMode = shot?.videoGenMode ?? "first_frame";
  const nativeAudioEnabled = shot?.nativeAudioEnabled ?? true;
  const confirmedFirstFrame =
    shot && (input.kind === "video" || isEndFrameImage)
      ? resolveConfirmedFirstFrameTake(shot, ws.takes)
      : null;
  const endFramePath =
    shot && input.kind === "video" && videoGenMode === "first_last"
      ? (shot.endFrameMediaPath ?? null)
      : null;
  const refVideoPath =
    shot && input.kind === "video" && videoGenMode === "multimodal_ref"
      ? (shot.referenceVideoPath ?? null)
      : null;
  const lastFrameSha256 = hashConfinedFile(ws.dirPath, endFramePath);
  const refVideoSha256 = hashConfinedFile(ws.dirPath, refVideoPath);
  const spatialGuideImagePath = resolveSpatialGuideImagePath(shot, input.kind, isEndFrameImage);
  const prepared = shot
    ? injectLockedReferences(
        ws,
        ws.dirPath,
        shot,
        input.kind === "video" || isEndFrameImage ? (confirmedFirstFrame?.mediaPath ?? null) : null,
        endFramePath,
        isEndFrameImage ? "out" : "in",
        spatialGuideImagePath,
      )
    : {
        finalPrompt: portraitInfo!.prompt,
        injectedRefs: [],
        missingRequiredRefs: [],
        orderedReferenceItems: [],
        primaryReferenceImageBase64: null,
        primaryReferenceImagePath: null,
        primaryReferenceMediaPath: null,
        primaryReferenceMediaSha256: null,
      };
  const preprod = shot
    ? evaluateLivePreprodForShot({ projects, workspace: ws, shot, kind: input.kind })
    : { blockingReason: null, continuityPromptSuffix: "", suppressLipSync: false, inheritTailFromShotId: null };
  const capability: CapabilityKey =
    input.kind === "speech" ? "tts" : input.kind === "video" ? "video" : "image";
  const flowExportOnly = input.flowExportOnly === true;
  if (flowExportOnly && (input.assetId || input.targetRole)) throw new Error("请从分镜进入 Flow 视频导出");
  const route = selectPlanProvider(globalConfig, shot, capability, flowExportOnly, Boolean(prepared.primaryReferenceMediaPath), params.workspaceSnapshot?.catalog);
  const { binding, providerLabel, protocol, modelId, lockedSnap } = route;
  const scriptSync = shot ? params.workspaceSnapshot?.scriptSync ?? evaluateEpisodeScriptSyncStatus(ws, shot.episodeId) : null;
  let blockingReason = route.blockingReason;
  if (!blockingReason && scriptSync?.isStale) blockingReason = STALE_SCRIPT_GENERATION_MESSAGE;
  if (!blockingReason && shot && input.kind === "video") blockingReason = firstFrameCriticalBlock(ws, shot);
  let modelPolicyNotice: string | null = null;
  const qualityTier = input.kind === "video"
    ? videoQuality(isOmniVideo(protocol, modelId), shot?.modelOverride?.draftQuality, input.qualityTier)
    : undefined;
  const beforeExt = runPlanExtensionsBeforeBuild(extensions, {
    projects,
    workspace: ws,
    shot: shot ?? null,
    kind: input.kind,
    targetRole,
    isPortrait,
    isEndFrameImage,
    protocol,
    modelId,
    qualityTier,
  });
  if (!blockingReason && beforeExt.blockingReason) blockingReason = beforeExt.blockingReason;
  if (!blockingReason && lockedSnap) blockingReason = lockedModelAvailability(globalConfig, lockedSnap, input.kind, params.workspaceSnapshot?.catalog);
  if (!blockingReason && modelId) {
    const policy = checkModelPolicy(modelId);
    if (!policy.allowed) blockingReason = policy.reason;
    else if (policy.notice) modelPolicyNotice = policy.notice;
  }
  if (input.kind === "image" && protocol === "openai-image" && lockedSnap && modelId && isFlareImage(modelId)) {
    const size = projectImageSize(lockedSnap.baseUrl, modelId, ws.project.aspectRatio);
    modelPolicyNotice = [modelPolicyNotice, "请求 " + size + "，画质由服务商自动选择。金额为本地预算预留，实际用量可能更高，请核对服务商账单。"].filter(Boolean).join(" ");
  }
  // Validate first_last / reference_video integrity before paid dispatch
  if (!blockingReason && shot && input.kind === "video") blockingReason = videoInputBlockingReason({ mode: videoGenMode, hasFirst: Boolean(confirmedFirstFrame), hasReference: Boolean(prepared.primaryReferenceMediaPath), endPath: endFramePath, endHash: lastFrameSha256, referenceVideoPath: refVideoPath, referenceVideoHash: refVideoSha256 });
  // Audit #3 / M01-M04: Run official provider preflight contract checks (0 network calls on violation)
  if (!blockingReason && shot && input.kind === "video" && modelId) {
    const preflight = preparedVideoPreflight({
      protocol,
      modelId,
      aspectRatio: ws.project.aspectRatio,
      durationSec: shot.durationSec,
      videoGenMode,
      hasFirstFrame: Boolean(confirmedFirstFrame || prepared.primaryReferenceMediaPath),
      hasLastFrame: Boolean(endFramePath && lastFrameSha256),
      hasReferenceVideo: Boolean(refVideoPath && refVideoSha256),
      providerId: binding?.source === "provider" ? binding.sourceId : undefined, globalConfig,
      referenceRoles: prepared.orderedReferenceItems.map((item) => item.role),
    });
    if (!preflight.ok) blockingReason = preflight.reason;
    else if (preflight.notice && !modelPolicyNotice) modelPolicyNotice = preflight.notice;
  }

  // Audit #3: Enforce active v2 pre-production stage gate (animatic & art-lock) before live video dispatch
  if (!blockingReason && preprod.blockingReason) {
    blockingReason = preprod.blockingReason;
  }

  const missingRequiredRefs = input.kind === "speech" || isPortrait ? [] : prepared.missingRequiredRefs;
  if (!blockingReason && missingRequiredRefs.length > 0) {
    blockingReason = missingRequiredRefs[0]?.reason ?? "必需参考图缺失";
  }

  // Non-silent reference drop guard: compute exact uploaded refs and block if any required ref would be dropped
  let sentReferenceItems: LockedReferenceMediaItem[] =
    input.kind === "speech" || isPortrait ? [] : prepared.orderedReferenceItems;
  if (shot && !isPortrait && (input.kind === "image" || input.kind === "video") && modelId) {
    const refSupport = checkRequiredReferenceUploadSupport({
      kind: input.kind,
      protocol,
      providerLabel,
      modelId,
      videoGenMode: input.kind === "video" ? videoGenMode : undefined,
      orderedReferenceItems: prepared.orderedReferenceItems,
      requiredRefAssetIds: shot.requiredRefAssetIds ?? [],
      explicitZoneSceneAssetId: (isEndFrameImage ? resolveShotContinuityPlan(shot)?.continuityOut : resolveShotContinuityPlan(shot)?.continuityIn)?.sceneAssetId ?? null,
      hasConfirmedFirstFrame: Boolean(confirmedFirstFrame),
      assetNameById: params.workspaceSnapshot?.assetNames ?? new Map(ws.assets.map((a) => [a.id, a.name])),
    });
    sentReferenceItems = refSupport.uploadedItems;
    if (!blockingReason && !refSupport.ok) {
      blockingReason = refSupport.reason;
    }
  }

  if (shot && input.kind === "speech") {
    if (protocol === "cosyvoice-worker") blockingReason = "该 CosyVoice 部署协议尚未验证，请选择已接通的配音服务。";
    const speechText = shot.dialogue.trim();
    if (!speechText) {
      blockingReason = "当前镜头没有台词文本，请先填写台词。";
    } else if (invalidShotSpeaker(shot, ws.assets)) {
      blockingReason = "说话人绑定失效或与角色名称不符，请重新选择角色。";
    } else if (shot.speakerStatus !== "confirmed" && shot.speaker.trim()) {
      blockingReason =
        "当前镜头说话人为「待确认」，为防错配声线扣费已拦截配音；请先在分镜右侧确认说话人角色。";
    } else if (!shot.speaker.trim()) {
      blockingReason =
        "当前镜头尚未指定说话人，为防错配默认声线扣费已拦截配音；请先指定说话人角色或「旁白」。";
    }
  }

  const epShots = shot && !params.workspaceSnapshot?.previous
    ? ws.shots.filter((s) => s.episodeId === shot.episodeId).sort((a, b) => a.orderIndex - b.orderIndex)
    : [];
  const shotIdx = shot ? epShots.findIndex((s) => s.id === shot.id) : -1;
  const prevShot = shot && params.workspaceSnapshot?.previous ? params.workspaceSnapshot.previous.get(shot.id) ?? null
    : shotIdx > 0 ? epShots[shotIdx - 1]! : null;
  const upstreamAdoptedTake =
    shot && !isPortrait && input.kind !== "speech"
      ? resolveUpstreamAdoptedTakeForShot(
          ws,
          shot,
          Boolean(preprod.inheritTailFromShotId && preprod.inheritTailFromShotId === prevShot?.id),
        )
      : null;
  const tail = shot && input.kind === "video" ? checkTailInput(ws.dirPath, shot, confirmedFirstFrame, upstreamAdoptedTake) : null;
  if (tail?.reason && !blockingReason) blockingReason = tail.reason;
  if (!blockingReason && input.kind === "video" && prevShot?.seamTransitionType === "tail_match" && upstreamAdoptedTake?.sameZone && !upstreamAdoptedTake.relationForbidsTail && !confirmedFirstFrame)
    blockingReason = "已设置末帧接。请在上一镜采用视频，再抽取上一镜末帧，或另选本镜首帧。";
  if (upstreamAdoptedTake?.seamStatus === "needs_review" && !modelPolicyNotice)
    modelPolicyNotice = upstreamAdoptedTake.seamNote ?? "上一镜已更换采用版本或裁切区间，当前接缝待复核。";
  const compiledContinuity =
    shot && !isPortrait && input.kind !== "speech"
      ? compileShotContinuityDirectivesSection({
          workspace: ws,
          shot,
          prevShot,
          target: input.kind === "image" ? (isEndFrameImage ? "end_frame" : "first_frame") : "video",
          upstreamAdoptedTake,
          lockedRefs: prepared.injectedRefs,
        })
      : { directives: [], block: "" };

  const performance = preparePerformanceSheet(ws, shot, input.kind);
  if (performance.blockingReason && !blockingReason) {
    blockingReason = performance.blockingReason;
  }

  const antiDriftTrack = shot && input.kind !== "speech" ? resolveAntiDriftTrack(protocol) : undefined;
  const compiledNegativePrompt =
    shot && input.kind !== "speech"
      ? compileEffectiveNegativePrompt(ws, shot, protocol)
      : "";

  const usesMotionVideo = Boolean(refVideoPath && refVideoSha256 &&
    (protocol === "seedance-video" || protocol === "comfy-worker"));
  const videoDirectionSuffix =
    shot && input.kind === "video"
      ? buildVideoDirectionSuffix({
          workspace: ws,
          shot,
          compositionTrial: confirmedFirstFrame?.providerInfo === COMPOSITION_TRIAL_LABEL,
          mode: videoGenMode,
          hasLastFrame: Boolean(endFramePath && lastFrameSha256),
          hasReferenceVideo: usesMotionVideo,
          sentImageCount: sentReferenceItems.length,
          nativeAudioEnabled,
          suppressLipSync: preprod.suppressLipSync,
          protocol,
          existingConstraints: performance.constraints,
        })
      : "";
  const geminiOpeningRole =
    protocol === "gemini-official" && input.kind === "video" && sentReferenceItems.length === 1 &&
    confirmedFirstFrame?.mediaPath && confirmedFirstFrame.mediaPath === sentReferenceItems[0]?.mediaPath
      ? "\n唯一输入图是本镜起始构图，而不是通用人物参考；首个动作从图中状态自然延续。"
      : "";
  const baseVisualPrompt = applyMultiRefSlotHeader({
    prompt: applyMotionOnlyDistillation(prepared.finalPrompt, shot, input.kind, Boolean(confirmedFirstFrame),
        confirmedFirstFrame?.providerInfo === COMPOSITION_TRIAL_LABEL, performance.coversSource,
        videoGenMode, Boolean(endFramePath), Boolean(performance.digest)),
    kind: input.kind,
    protocol,
    modelId,
    videoGenMode,
    orderedReferenceItems: prepared.orderedReferenceItems,
  });
  const basePromptPreview =
    shot && input.kind === "speech"
      ? shot.dialogue.trim()
      : shot && isEndFrameImage
        ? `${buildEffectiveEndFramePrompt(ws, shot, spatialGuideImagePath)}${compiledContinuity.block}`
        : `${baseVisualPrompt}${compiledContinuity.block}${performance.block}${preprod.continuityPromptSuffix}${videoDirectionSuffix}${geminiOpeningRole}`;
  const afterExt = runPlanExtensionsAfterBuild(extensions, {
    visualSpecs: params.workspaceSnapshot?.visualSpecs,
    projects,
    workspace: ws,
    shot: shot ?? null,
    kind: input.kind,
    targetRole,
    isPortrait,
    isEndFrameImage,
    protocol,
    modelId,
    qualityTier,
    promptPreview: basePromptPreview,
    sentReferenceItems,
  });
  if (!blockingReason && afterExt.blockingReason) blockingReason = afterExt.blockingReason;
  const promptPreview = `${basePromptPreview}${afterExt.promptSuffix}`;
  if (shot && !isPortrait && !blockingReason) {
    const conflict = finalDirectorReview(shot, input.kind, promptPreview, sentReferenceItems,
      compiledNegativePrompt, performance.summary.editOnlyNotes, ws);
    if (conflict) blockingReason = conflict;
  }
  if (performance.summary.editOnlyNotes?.some(note => promptPreview.includes(note))) {
    blockingReason ??= "后期字幕说明仍混在视频指令中，请核对分镜原文和表演单后再试。";
  }
  const spatial = shot?.spatialBlocking;
  const owner = shot && input.kind === "speech" && !shot.dialogueTurns?.length ? resolveSpeechOwner(shot, ws.assets) : null;
  const speechVoice = owner?.voiceId ?? (shot && input.kind === "speech" ? resolveShotSpeechVoiceId(shot, ws.assets) : "");
  const { style: speechStyle, skipped: speechStyleSkipped } = planSpeechStyle(input.kind, shot, lockedSnap);
  const tierSpec = qualityTier ? resolveVideoQualityTierSpec({ protocol, modelId, tier: qualityTier }) : null;
  const speechTurns = input.kind === "speech" ? afterExt.extraInputHashParts.speechTurns : undefined;
  if (speechTurns?.length && lockedSnap && shot) {
    lockedSnap.multiSpeechTurns = prepareSpeechTurns(shot, ws.assets);
    lockedSnap.speechQuoteCents = speechTurns.length * quotePaidAction({ kind: "speech", modelId }).quotedCents;
  }
  const lockedInput: LockedGenerationInput = {
    finalPrompt: promptPreview,
    negativePrompt: compiledNegativePrompt,
    durationSec: shot ? shot.durationSec : 0,
    aspectRatio: ws.project.aspectRatio,
    targetRole,
    videoGenMode: input.kind === "video" ? videoGenMode : undefined,
    qualityTier,
    firstFrameMediaPath: confirmedFirstFrame?.mediaPath ?? null,
    firstFrameMediaSha256: hashConfinedFile(ws.dirPath, confirmedFirstFrame?.mediaPath),
    lastFrameMediaPath: endFramePath,
    lastFrameMediaSha256: lastFrameSha256,
    referenceVideoMediaPath: refVideoPath,
    referenceVideoMediaSha256: refVideoSha256,
    nativeAudioEnabled: input.kind === "video" ? nativeAudioEnabled : undefined,
    performanceSheetDigest: performance.digest,
    referenceMediaPath:
      input.kind === "speech" || isPortrait ? null : prepared.primaryReferenceMediaPath,
    referenceMediaSha256:
      input.kind === "speech" || isPortrait ? null : prepared.primaryReferenceMediaSha256,
    referenceItems: input.kind === "speech" || isPortrait ? [] : prepared.orderedReferenceItems,
    upstreamAdoptedTake: input.kind === "speech" || isPortrait ? null : upstreamAdoptedTake,
    continuityDirectives:
      input.kind === "speech" || isPortrait ? undefined : compiledContinuity.directives,
    ...(owner ? { speechOwner: { speaker: owner.speaker, speakerAssetId: owner.speakerAssetId } } : {}),
    ...(speechTurns?.length && shot ? { speechTurnBindings: speechTurnBindings(shot, ws.assets) } : {}),
    speechVoice,
    speechStyle,
    ...(speechTurns?.length ? { speechTurns } : {}),
  };
  if (!blockingReason && input.kind === "speech" && lockedSnap)
    blockingReason = speechCatalogProblem(params.workspaceSnapshot?.catalog ?? globalConfig.getSnapshot(), lockedSnap, lockedInput);
  if (!blockingReason && protocol === "xai-official")
    blockingReason = xaiMediaProblem(input.kind, modelId, lockedInput);
  if (lockedSnap && shot && !isPortrait && input.kind !== "speech") {
    if (tierSpec?.nativeDraftSupported) lockedSnap.requestedVideoTier = tierSpec.tier;
    lockedSnap.requestSnapshot = {
      referenceItems: prepared.orderedReferenceItems,
      sentReferenceItems,
      upstreamAdoptedTake,
      ...(compiledContinuity.directives.length > 0
        ? { continuityDirectives: compiledContinuity.directives }
        : {}),
    };
  }
  const targetKey = input.assetId || input.shotId;
  const inputSha256 = createHash("sha256")
    .update(JSON.stringify({
      targetKey,
      kind: input.kind,
      targetRole: targetRole ?? "",
      modelId,
      ...beforeExt.extraInputHashParts,
      ...afterExt.extraInputHashParts,
      ...lockedInput,
    }))
    .digest("hex");

  if (hasRejectedMedia(ws, [lockedInput.firstFrameMediaSha256, lockedInput.lastFrameMediaSha256, lockedInput.referenceVideoMediaSha256, lockedInput.referenceMediaSha256, ...(lockedInput.referenceItems ?? []).map((item) => item.mediaSha256)])) blockingReason = "参考素材包含已拒绝的内容，请选择其他参考后重新确认。";
  if (!blockingReason && shot?.locked) blockingReason = "当前镜头已单镜锁定，请解锁后再生成新候选。";
  if (!blockingReason && activeInputHashes.has(inputSha256)) {
    blockingReason = "相同参数的生成任务正在运行中，为防重复扣费已拦截重复提交。";
  }
  if (!blockingReason) {
    const status = params.workspaceSnapshot?.pendingByHash.get(inputSha256);
    const dbPending = params.workspaceSnapshot ? { pending: Boolean(status), status: status ?? null } : hasPendingJobForInputInDb(projects, input.projectId, inputSha256);
    if (dbPending.pending) {
      blockingReason =
        dbPending.status === "unknown"
          ? "存在相同参数的待核实（UNKNOWN）任务，为防重复扣费已拦截；请先在任务抽屉查单找回。"
          : "相同参数的生成任务正在数据库中运行，请勿重复提交。";
    }
  }

  const upstreamDurationNote = buildPlanDurationNote({ shot: shot ?? null, kind: input.kind, protocol, modelId, endFramePath, videoGenMode, nativeAudioEnabled, isEndFrameImage, hasFirstFrame: Boolean(confirmedFirstFrame), resolution: tierSpec?.pricingResolution });

  return {
    planId: `${flowExportOnly ? "flow" : "pln"}_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
    projectId: input.projectId,
    shotId: input.shotId,
    assetId: input.assetId ?? null,
    ...(shot && !flowExportOnly ? shotDecisionBasis(projects, ws, shot, params.workspaceSnapshot) : {}),
    visualSpec: afterExt.extraInputHashParts.visualSpec as GenerationPlan["visualSpec"],
    editBasis: shot ? approvalEditBasis(shot) : undefined,
    shotTitle: portraitInfo
      ? portraitInfo.title
      : isEndFrameImage
        ? `${shot!.title}（目标尾帧）`
        : shot!.title,
    kind: input.kind,
    targetRole,
    capability,
    providerLabel,
    protocol,
    modelId,
    qualityTier,
    estimatedSec: input.kind === "video" ? (qualityTier === "draft" && tierSpec?.nativeDraftSupported ? 35 : 60) : 12,
    promptPreview,
    visualInputs: shot && !isPortrait && input.kind !== "speech" ? {
      direction: input.kind === "video" ? directionTrace(ws, shot, performance.summary.usedPerformanceSheet) : undefined,
      images: sentReferenceItems,
      verifiedTailFrame: tail?.reason === null && sentReferenceItems.some((r) => r.mediaPath === confirmedFirstFrame?.mediaPath) || undefined,
      video: usesMotionVideo,
      spatial: spatial ? {
        text: Boolean(compiledContinuity.spatialLine && promptPreview.includes(compiledContinuity.spatialLine)),
        cameraOnly: compiledContinuity.cameraOnly || undefined,
        image: sentReferenceItems.some((item) => item.mediaPath === spatial.bakedFirstFramePath ||
          item.mediaPath === spatial.bakedLastFramePath || Boolean(confirmedFirstFrame && item.mediaPath === confirmedFirstFrame.mediaPath && (confirmedFirstFrame.providerInfo.includes("[3D预演垫图]") || (confirmedFirstFrame.mediaSha256 && confirmedFirstFrame.mediaSha256 === hashConfinedFile(ws.dirPath, spatial.bakedFirstFramePath))))),
        motion: usesMotionVideo && refVideoPath === spatial.bakedRefVideoPath,
      } : undefined,
    } : undefined,
    speechStyleSkipped: speechStyleSkipped || undefined,
    injectedRefs: input.kind === "speech" ? [] : prepared.injectedRefs,
    missingRequiredRefs,
    preprodChecks: buildPreprodChecks({
      kind: input.kind, isPortrait, scriptStale: Boolean(scriptSync?.isStale),
      hasScriptDigest: Boolean(scriptSync?.appliedScriptDigest),
      injectedRefs: prepared.injectedRefs, missingRequiredRefs, preprod,
      continuityDirectives: compiledContinuity.directives,
      hasVisualSpec: Boolean(afterExt.extraInputHashParts.visualSpecDigest),
      storyFactBound: Boolean(afterExt.extraInputHashParts.storyFactBindingDigest),
      firstLastFeasibility: shot && input.kind === "video" ? evaluateFirstLastFeasibility(ws, shot) : null,
      storyFactMessage: afterExt.notices.find(n => /故事事实|知情|事实分支/.test(n)),
      modelId, modelPolicyNotice, blockingReason, flowExportOnly,
    }),
    modelPolicyNotice: [modelPolicyNotice, flowExportOnly ? "仅在本机准备素材。实际模型、画质与点数以 Flow 提交前显示为准。" : tierSpec?.notice, ...beforeExt.notices, ...afterExt.notices].filter(Boolean).join(" ") || null,
    videoGenMode: input.kind === "video" ? videoGenMode : undefined,
    firstFramePath: confirmedFirstFrame?.mediaPath ?? null,
    lastFramePath: endFramePath,
    referenceVideoPath: refVideoPath,
    nativeAudioEnabled: input.kind === "video" ? nativeAudioEnabled : undefined,
    ...performance.summary,
    antiDriftTrack,
    compiledNegativePrompt: compiledNegativePrompt || undefined,
    upstreamAdoptedTake: input.kind === "speech" || isPortrait ? null : upstreamAdoptedTake,
    continuityDirectives:
      input.kind === "speech" || isPortrait ? undefined : compiledContinuity.directives,
    upstreamDurationNote,
    idempotencyKey: `idem_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    inputSha256,
    providerSnapshotJson: lockedSnap ? JSON.stringify({ ...lockedSnap, requestedVideoMode: lockedInput.videoGenMode, taskOrigin: {
      projectId: ws.project.id, episodeId: shot?.episodeId ?? null, shotId: shot?.id ?? null,
      kind: input.kind, assetId: isPortrait ? input.assetId : null,
    } }) : "",
    lockedInput,
    ...(flowExportOnly ? { flowExportOnly: true } : {}),
    canRun: !flowExportOnly && blockingReason === null,
    blockingReason,
  };
}
