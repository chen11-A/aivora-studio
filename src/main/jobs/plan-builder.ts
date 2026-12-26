import { quotePaidAction } from "./budget-pricing";
import { evaluateFirstLastFeasibility } from "../../shared/first-last-feasibility";
import { performanceContractConflict } from "../../shared/performance-contract";
import { checkTailInput } from "./tail-input-check";
import { visualFocusConflict } from "../../shared/shot-focus";
import { currentStoryFactBinding } from "../storage/story-fact-bindings";
import { hasRejectedMedia } from "../../shared/rejected-media";
import { captureVisualSpecSnapshot, visualSpecPrompt } from "../skills/visual-spec-snapshot";
import { firstFrameCriticalBlock } from "./first-frame-critical-review";
import { staleSpatialReferenceReason } from "./spatial-reference-guard";
import { preparedVideoPreflight, videoInputBlockingReason } from "./video-input-preflight";
import { speechTurnBlockingReason } from "./speech-turn-guard";
import { prepareSpeechTurns } from "./speech-turn-plan";
import { lockedModelAvailability } from "./locked-model-availability";
import { hasDialogueAdaptationApproval } from "../storage/dialogue-adaptation-approval";
import { createHash, randomUUID } from "node:crypto";
import { hashConfinedFile } from "./locked-media-integrity";
import { resolveUpstreamAdoptedTakeForShot } from "../../shared/continuity-validator";
import { compileSpatialBlockingPromptLine } from "../../shared/spatial-camera-axis";
import { resolveConfirmedFirstFrameTake, resolveShotSpeechVoiceId } from "../../shared/media-selection";
import { evaluatePerformanceSheetState } from "../../shared/performance-sheet";
import { buildCompactPerformanceBlock, buildShotEndFramePrompt, compileEffectiveNegativePrompt, resolveAntiDriftTrack } from "../../shared/prompt-compiler";
import type { ProjectWorkspace, Shot, VideoGenMode } from "../../shared/types/domain";
import type { GenerationPlan, ImageTargetRole, LockedGenerationInput, LockedReferenceMediaItem } from "../../shared/types/jobs";
import type { CapabilityKey } from "../../shared/types/provider";
import { isOmniVideo, videoQuality } from "../../shared/video-quality";
import { GROK_API } from "../auth/grok-oauth";
import { buildVideoDirectionSuffix, compileShotContinuityDirectivesSection } from "../providers/cinematic-prompt-builder";
import { checkModelPolicy } from "../providers/model-registry";
import { buildAssetPortraitPrompt, injectLockedReferences } from "../providers/ref-image-injector";
import { resolveShotContinuityPlan } from "../../shared/shot-seam-helpers";
import { resolveVideoQualityTierSpec, type VideoQualityTier } from "./animatic-timing";
import { applyMotionOnlyDistillation, applyMultiRefSlotHeader, resolveSpatialGuideImagePath, planSpeechStyle } from "./plan-prompt-shared";
import { buildPlanDurationNote } from "./plan-duration-note";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { hasPendingJobForInputInDb, type LockedProviderSnapshot } from "./job-persistence";
import { checkRequiredReferenceUploadSupport, evaluateLivePreprodForShot } from "./live-preprod-gate";
import { buildPreprodChecks } from "./preprod-check-summary";
import { evaluateEpisodeScriptSyncStatus } from "../../shared/script-sync";

export function buildGenerationPlan(params: {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  activeInputHashes: ReadonlySet<string>;
  workspaceSnapshot?: { workspace: ProjectWorkspace; shotsById: ReadonlyMap<string, Shot>; pendingByHash: ReadonlyMap<string, string> };
  input: {
    projectId: string;
    shotId: string;
    assetId?: string;
    kind: "image" | "video" | "speech";
    targetRole?: ImageTargetRole;
    qualityTier?: VideoQualityTier;
  };
}): GenerationPlan {
  const { projects, globalConfig, activeInputHashes, input } = params;
  const ws = params.workspaceSnapshot?.workspace ?? projects.openProject(input.projectId);
  if (ws.project.id !== input.projectId) throw new Error("生成计划作品快照不匹配");
  const isPortrait = Boolean(input.assetId && input.kind === "image");
  const targetRole: ImageTargetRole | undefined =
    !isPortrait && input.kind === "image" ? (input.targetRole ?? "first_frame") : undefined;
  const isEndFrameImage = targetRole === "end_frame";
  const shot = isPortrait ? null : params.workspaceSnapshot?.shotsById.get(input.shotId) ?? ws.shots.find((s) => s.id === input.shotId);
  if (!isPortrait && !shot) throw new Error("镜头不存在");
  const storyFactBinding = shot && input.kind !== "speech" ? currentStoryFactBinding(projects, input.projectId, shot.id, ws) : null;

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
  const snapshot = globalConfig.getSnapshot();
  const shotOverride = shot?.modelOverride?.[capability] ?? null;
  const binding = shotOverride ?? snapshot.routing[capability];

  let providerLabel = "未配置模型";
  let protocol = "none";
  let modelId = "";
  let lockedSnap: LockedProviderSnapshot | null = null;
  let blockingReason: string | null = storyFactBinding?.status === "conflict" ? storyFactBinding.message : null;
  let modelPolicyNotice: string | null = null;

  if (!binding) {
    blockingReason = `请先在「模型中心」为「${capability === "image" ? "生图定妆" : capability === "video" ? "生成视频" : "人物配音"}」指定默认模型。`;
  } else if (binding.source === "oauth") {
    const acc = snapshot.oauthAccounts.find((a) => a.providerId === binding.sourceId);
    if (!acc || acc.status !== "connected") {
      blockingReason = "所选官方账号尚未登录或登录已过期，请前往「模型中心」重新授权。";
    } else {
      providerLabel = acc.displayName;
      protocol = acc.providerId === "grok-web" ? "oauth-grok" : "oauth-chatgpt";
      modelId = binding.modelId;
      lockedSnap = {
        source: "oauth",
        sourceId: acc.providerId,
        providerLabel: acc.displayName,
        protocol: acc.providerId === "grok-web" ? "oauth-grok" : "oauth-chatgpt",
        baseUrl: acc.providerId === "grok-web" ? GROK_API : "https://api.openai.com/v1",
        modelId,
      };
    }
  } else {
    const provider = snapshot.providers.find((p) => p.id === binding.sourceId);
    if (!provider || !provider.enabled || !provider.hasSecret) {
      if (provider) {
        providerLabel = provider.name;
        protocol = provider.protocol;
        modelId = binding.modelId;
      }
      blockingReason = "所选厂家未启用或尚未保存 API 密钥/令牌，请前往「模型中心」检查。";
    } else {
      providerLabel = provider.name;
      protocol = provider.protocol;
      modelId = binding.modelId;
      lockedSnap = {
        source: "provider",
        sourceId: provider.id,
        providerLabel: provider.name,
        protocol: provider.protocol,
        baseUrl: provider.baseUrl,
        modelId,
        klingMode: prepared.primaryReferenceMediaPath ? "image2video" : "text2video",
      };
    }
  }

  const qualityTier = input.kind === "video"
    ? videoQuality(isOmniVideo(protocol, modelId), shot?.modelOverride?.draftQuality, input.qualityTier)
    : undefined;
  if (!blockingReason && lockedSnap) blockingReason = lockedModelAvailability(globalConfig, lockedSnap, input.kind);
  if (!blockingReason && modelId) {
    const policy = checkModelPolicy(modelId);
    if (!policy.allowed) blockingReason = policy.reason;
    else if (policy.notice) modelPolicyNotice = policy.notice;
  }
  if (!blockingReason) blockingReason = staleSpatialReferenceReason({ workspace: ws, shot, kind: input.kind, isEndFrameImage, firstFrame: confirmedFirstFrame, projectDir: ws.dirPath });

  // Validate first_last / reference_video integrity before paid dispatch
  if (!blockingReason && shot && (input.kind === "video" || input.kind === "image")) blockingReason = visualFocusConflict(shot.visualPrompt);
  if (!blockingReason && shot && input.kind === "video") blockingReason = firstFrameCriticalBlock(ws, shot);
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
      assetNameById: new Map(ws.assets.map((a) => [a.id, a.name])),
    });
    sentReferenceItems = refSupport.uploadedItems;
    if (!blockingReason && !refSupport.ok) {
      blockingReason = refSupport.reason;
    }
  }
  const visualSpec = input.kind === "speech" ? undefined : captureVisualSpecSnapshot(ws, shot);
  if (!blockingReason && visualSpec) for (const ref of visualSpec.references) {
    if (!ref.mediaPath || !ref.fileSha256 || (ref.mediaSha256 && ref.mediaSha256 !== ref.fileSha256)) {
      blockingReason = `视觉规范参考「${ref.name || ref.assetId}」缺失或内容已变化，请重新确认素材。`;
      break;
    }
    if (!sentReferenceItems.some((item) => item.mediaPath === ref.mediaPath && item.mediaSha256 === ref.fileSha256)) {
      blockingReason = `当前生成方案不会发送视觉规范参考「${ref.name || ref.assetId}」，请调整参考或模型后重新确认。`;
      break;
    }
  }

  let speechTurns: LockedGenerationInput["speechTurns"];
  if (shot && input.kind === "speech" && (shot.dialogueTurns?.length ?? 0) > 1) {
    try { speechTurns = prepareSpeechTurns(shot, ws.assets); }
    catch (error) { if (!blockingReason) blockingReason = error instanceof Error ? error.message : String(error); }
    if (speechTurns && !["openai-tts", "gemini-official", "fish-tts", "elevenlabs-tts"].includes(protocol)) blockingReason = "当前配音协议不支持逐句生成，请选择已接通的配音服务。";
  }
  if (shot && input.kind === "speech") {
    if (protocol === "cosyvoice-worker") blockingReason = "该 CosyVoice 部署协议尚未验证，请选择已接通的配音服务。";
    if ((protocol === "fish-tts" || protocol === "elevenlabs-tts") && !speechTurns && !ws.assets.find((asset) => asset.id === shot.speakerAssetId && asset.kind === "character")?.voiceId?.trim()) blockingReason = "请为说话人明确选择该供应商的音色 ID。";
    const speechText = shot.dialogue.trim();
    const turnBlock = speechTurnBlockingReason(shot, ws.episodes.find((ep) => ep.id === shot.episodeId)?.scriptText ?? "", ws.assets.filter((asset) => asset.kind === "character").map((asset) => asset.name), hasDialogueAdaptationApproval(ws, shot), Boolean(speechTurns));
    if (!speechText) {
      blockingReason = "当前镜头没有台词文本，请先填写台词。";
    } else if (turnBlock) {
      blockingReason = turnBlock;
    } else if (shot.speakerStatus === "unconfirmed") {
      blockingReason =
        "当前镜头说话人为「待确认」，为防错配声线扣费已拦截配音；请先在分镜右侧确认说话人角色。";
    } else if (!shot.speaker.trim()) {
      blockingReason =
        "当前镜头尚未指定说话人，为防错配默认声线扣费已拦截配音；请先指定说话人角色或「旁白」。";
    }
  }

  const epShots = shot
    ? ws.shots.filter((s) => s.episodeId === shot.episodeId).sort((a, b) => a.orderIndex - b.orderIndex)
    : [];
  const shotIdx = shot ? epShots.findIndex((s) => s.id === shot.id) : -1;
  const prevShot = shotIdx > 0 ? epShots[shotIdx - 1]! : null;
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
  if (!blockingReason && input.kind === "video" && prevShot?.seamTransitionType === "tail_match" && upstreamAdoptedTake?.sameZone && !confirmedFirstFrame)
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

  const perfState = shot && input.kind === "video" ? evaluatePerformanceSheetState(ws, shot) : null;
  const usedPerformanceSheet = Boolean(
    shot && input.kind === "video" && shot.performanceSheet && perfState?.status === "ready",
  );
  const skippedStalePerformanceSheet = Boolean(
    shot && input.kind === "video" && shot.performanceSheet && perfState?.status === "needs_review",
  );
  const performanceBlock =
    usedPerformanceSheet && shot?.performanceSheet
      ? `\n${buildCompactPerformanceBlock(shot.performanceSheet)}`
      : "";
  const antiDriftTrack = shot && input.kind !== "speech" ? resolveAntiDriftTrack(protocol) : undefined;
  const compiledNegativePrompt =
    shot && input.kind !== "speech"
      ? compileEffectiveNegativePrompt(ws, shot, protocol)
      : "";

  const videoDirectionSuffix =
    shot && input.kind === "video"
      ? buildVideoDirectionSuffix({
          workspace: ws,
          shot,
          mode: videoGenMode,
          hasLastFrame: Boolean(endFramePath && lastFrameSha256),
          hasReferenceVideo: Boolean(refVideoPath && refVideoSha256),
          nativeAudioEnabled,
          suppressLipSync: preprod.suppressLipSync,
          protocol,
          existingConstraints: usedPerformanceSheet ? shot.performanceSheet!.keepConstraints : [],
        })
      : "";
  const geminiOpeningRole =
    protocol === "gemini-official" && input.kind === "video" && videoGenMode === "first_frame" &&
    confirmedFirstFrame?.mediaPath && confirmedFirstFrame.mediaPath === prepared.primaryReferenceMediaPath
      ? "\n唯一输入图是本镜起始构图，而不是通用人物参考；首个动作从图中状态自然延续。"
      : "";
  const baseVisualPrompt = applyMultiRefSlotHeader({
    prompt: applyMotionOnlyDistillation(prepared.finalPrompt, shot, input.kind, Boolean(confirmedFirstFrame), videoGenMode, Boolean(endFramePath)),
    kind: input.kind, protocol, modelId, videoGenMode, orderedReferenceItems: prepared.orderedReferenceItems,
  });
  const basePromptPreview =
    shot && input.kind === "speech"
      ? shot.dialogue.trim()
      : shot && isEndFrameImage
        ? `${buildShotEndFramePrompt(ws, shot)}${compiledContinuity.block}`
        : `${baseVisualPrompt}${compiledContinuity.block}${performanceBlock}${preprod.continuityPromptSuffix}${videoDirectionSuffix}${geminiOpeningRole}`;
  const promptPreview = `${basePromptPreview}${visualSpec ? visualSpecPrompt(visualSpec) : ""}`;
  if (!blockingReason && shot && (input.kind === "video" || input.kind === "image")) blockingReason = performanceContractConflict(shot.visualPrompt, usedPerformanceSheet ? shot.performanceSheet ?? null : null, shot.negativePrompt, promptPreview);
  const spatial = shot?.spatialBlocking;
  const spatialLine = compileSpatialBlockingPromptLine(spatial);
  const usesMotionVideo = Boolean(refVideoPath && refVideoSha256 &&
    (protocol === "seedance-video" || protocol === "comfy-worker"));
  const speechVoice =
    shot && input.kind === "speech" ? resolveShotSpeechVoiceId(shot, ws.assets) : "";
  const { style: speechStyle, skipped: speechStyleSkipped } = planSpeechStyle(input.kind, shot, lockedSnap);
  const tierSpec = qualityTier ? resolveVideoQualityTierSpec({ protocol, modelId, tier: qualityTier }) : null;
  const lockedInput: LockedGenerationInput = {
    storyFactBinding,
    ...(visualSpec ? { visualSpecSnapshot: visualSpec } : {}),
    ...(speechTurns ? { speechTurns, speechQuotedCents: speechTurns.length * quotePaidAction({ kind: "speech", modelId }).quotedCents } : {}),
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
    performanceSheetDigest:
      input.kind === "video"
        ? usedPerformanceSheet
          ? `${perfState!.currentDigest}:${createHash("sha256").update(performanceBlock).digest("hex").slice(0, 16)}`
          : null
        : undefined,
    referenceMediaPath:
      input.kind === "speech" || isPortrait ? null : prepared.primaryReferenceMediaPath,
    referenceMediaSha256:
      input.kind === "speech" || isPortrait ? null : prepared.primaryReferenceMediaSha256,
    referenceItems: input.kind === "speech" || isPortrait ? [] : prepared.orderedReferenceItems,
    upstreamAdoptedTake: input.kind === "speech" || isPortrait ? null : upstreamAdoptedTake,
    continuityDirectives:
      input.kind === "speech" || isPortrait ? undefined : compiledContinuity.directives,
    speechVoice,
    speechStyle,
  };
  if (lockedSnap && shot && !isPortrait && input.kind !== "speech") {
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
    .update(JSON.stringify({ targetKey, kind: input.kind, targetRole: targetRole ?? "", modelId, ...lockedInput }))
    .digest("hex");

  if (!blockingReason && shot?.locked) blockingReason = "当前镜头已单镜锁定，为防误改动已拦截生成；请先在分镜页解锁后再生成新候选。";
  if (hasRejectedMedia(ws, [lockedInput.firstFrameMediaSha256, lockedInput.lastFrameMediaSha256, lockedInput.referenceVideoMediaSha256, lockedInput.referenceMediaSha256, ...(lockedInput.referenceItems ?? []).map((item) => item.mediaSha256)])) blockingReason = "参考素材包含已拒绝的内容，请选择其他参考后重新确认。";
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

  const preprodChecks = buildPreprodChecks({
    kind: input.kind, isPortrait, scriptStale: Boolean(shot && evaluateEpisodeScriptSyncStatus(ws, shot.episodeId).isStale),
    injectedRefs: input.kind === "speech" ? [] : prepared.injectedRefs, missingRequiredRefs,
    continuityDirectives: input.kind === "speech" || isPortrait ? [] : compiledContinuity.directives,
    preprod, hasVisualSpec: Boolean(visualSpec), storyFactBound: Boolean(storyFactBinding && storyFactBinding.status === "observed"),
    storyFactMessage: storyFactBinding?.message, firstLastFeasibility: shot && input.kind === "video" ? evaluateFirstLastFeasibility(ws, shot) : null,
    modelId, modelPolicyNotice, blockingReason,
  });

  return {
    planId: `pln_${randomUUID().replaceAll("-", "").slice(0, 10)}`,
    projectId: input.projectId,
    shotId: input.shotId,
    assetId: input.assetId ?? null,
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
      images: sentReferenceItems,
      verifiedTailFrame: tail?.reason === null && sentReferenceItems.some((r) => r.mediaPath === confirmedFirstFrame?.mediaPath) || undefined,
      video: usesMotionVideo,
      spatial: spatial ? {
        text: Boolean(spatialLine && compiledContinuity.directives.includes(spatialLine) && promptPreview.includes(spatialLine)),
        image: sentReferenceItems.some((item) => item.mediaPath === spatial.bakedFirstFramePath ||
          item.mediaPath === spatial.bakedLastFramePath || Boolean(confirmedFirstFrame && item.mediaPath === confirmedFirstFrame.mediaPath && (confirmedFirstFrame.providerInfo.includes("[3D预演垫图]") || (confirmedFirstFrame.mediaSha256 && confirmedFirstFrame.mediaSha256 === hashConfinedFile(ws.dirPath, spatial.bakedFirstFramePath))))),
        motion: usesMotionVideo && refVideoPath === spatial.bakedRefVideoPath,
      } : undefined,
    } : undefined,
    speechStyleSkipped: speechStyleSkipped || undefined,
    injectedRefs: input.kind === "speech" ? [] : prepared.injectedRefs,
    missingRequiredRefs,
    modelPolicyNotice: [modelPolicyNotice, tierSpec?.notice].filter(Boolean).join(" ") || null,
    storyFactNotice: input.kind === "speech" || isPortrait ? undefined : `${storyFactBinding?.message ?? "未绑定故事分支和时序，作品事实、角色知情与实际画面均待核。"} 此处只做本地检查，未将作品事实发送给模型。`,
    preprodChecks,
    videoGenMode: input.kind === "video" ? videoGenMode : undefined,
    firstFramePath: confirmedFirstFrame?.mediaPath ?? null,
    lastFramePath: endFramePath,
    referenceVideoPath: refVideoPath,
    nativeAudioEnabled: input.kind === "video" ? nativeAudioEnabled : undefined,
    usedPerformanceSheet: input.kind === "video" ? usedPerformanceSheet : undefined,
    performanceProfile:
      usedPerformanceSheet && shot?.performanceSheet ? shot.performanceSheet.profile : undefined,
    skippedStalePerformanceSheet:
      input.kind === "video" ? skippedStalePerformanceSheet : undefined,
    antiDriftTrack,
    compiledNegativePrompt: compiledNegativePrompt || undefined,
    upstreamAdoptedTake: input.kind === "speech" || isPortrait ? null : upstreamAdoptedTake,
    continuityDirectives:
      input.kind === "speech" || isPortrait ? undefined : compiledContinuity.directives,
    upstreamDurationNote,
    idempotencyKey: `idem_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    inputSha256,
    providerSnapshotJson: lockedSnap ? JSON.stringify(lockedSnap) : "",
    lockedInput,
    canRun: blockingReason === null,
    blockingReason,
  };
}
