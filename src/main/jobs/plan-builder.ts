import { quotePaidAction } from "./budget-pricing";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolveUpstreamAdoptedTakeForShot } from "../../shared/continuity-validator";
import { resolveConfirmedFirstFrameTake, resolveShotSpeechVoiceId } from "../../shared/media-selection";
import { supportsSpeechStyle } from "../../shared/speech-style";
import { evaluatePerformanceSheetState } from "../../shared/performance-sheet";
import {
  buildCompactPerformanceBlock,
  buildShotEndFramePrompt,
  compileEffectiveNegativePrompt,
  resolveAntiDriftTrack,
} from "../../shared/prompt-compiler";
import type { VideoGenMode } from "../../shared/types/domain";
import type {
  GenerationPlan,
  ImageTargetRole,
  LockedGenerationInput,
  LockedReferenceMediaItem,
} from "../../shared/types/jobs";
import type { CapabilityKey } from "../../shared/types/provider";
import { GROK_API } from "../auth/grok-oauth";
import { resolveConfinedMediaPath } from "../media/media-protocol";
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
  resolveSpatialGuideImagePath,
} from "./plan-prompt-shared";
import { clampSeedanceDurationSec } from "../providers/seedance-adapter";
import { sha256FileSyncChunked } from "../storage/cas-file";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { hasPendingJobForInputInDb, type LockedProviderSnapshot } from "./job-persistence";
import {
  checkRequiredReferenceUploadSupport,
  evaluateLivePreprodForShot,
  runLiveVideoProviderPreflight,
} from "./live-preprod-gate";

function hashConfinedFile(projectDir: string, mediaPath: string | null | undefined): string | null {
  if (!mediaPath) return null;
  const abs = resolveConfinedMediaPath(projectDir, mediaPath);
  if (!abs || !existsSync(abs)) return null;
  return sha256FileSyncChunked(abs);
}

export function buildGenerationPlan(params: {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  activeInputHashes: ReadonlySet<string>;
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
  const ws = projects.openProject(input.projectId);
  const isPortrait = Boolean(input.assetId && input.kind === "image");
  const targetRole: ImageTargetRole | undefined =
    !isPortrait && input.kind === "image" ? (input.targetRole ?? "first_frame") : undefined;
  const isEndFrameImage = targetRole === "end_frame";
  const shot = isPortrait ? null : ws.shots.find((s) => s.id === input.shotId);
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
  const snapshot = globalConfig.getSnapshot();
  const shotOverride = shot?.modelOverride?.[capability] ?? null;
  const binding = shotOverride ?? snapshot.routing[capability];
  const qualityTier: VideoQualityTier | undefined =
    input.kind === "video"
      ? (input.qualityTier ?? (shot?.modelOverride?.draftQuality ? "draft" : "final"))
      : undefined;

  let providerLabel = "未配置模型";
  let protocol = "none";
  let modelId = "";
  let lockedSnap: LockedProviderSnapshot | null = null;
  let blockingReason: string | null = null;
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

  if (!blockingReason && modelId) {
    const policy = checkModelPolicy(modelId);
    if (!policy.allowed) blockingReason = policy.reason;
    else if (policy.notice) modelPolicyNotice = policy.notice;
  }

  // Validate first_last / reference_video integrity before paid dispatch
  if (!blockingReason && shot && input.kind === "video") {
    if (videoGenMode === "first_last") {
      if (!confirmedFirstFrame && !prepared.primaryReferenceMediaPath) {
        blockingReason = "首尾帧桥接模式需要先确认本镜首帧（可先 AI 生首帧或抽取上镜尾帧）。";
      } else if (!endFramePath || !lastFrameSha256) {
        blockingReason = "首尾帧桥接模式缺少有效尾帧图，请先在分镜属性中导入或 AI 生成目标尾帧，或切回「首帧图生」。";
      }
    } else if (videoGenMode === "multimodal_ref" && refVideoPath && !refVideoSha256) {
      blockingReason = "当前镜头绑定的参考视频文件已丢失，请重新导入或清除参考视频。";
    }
  }

  // Audit #3 / M01-M04: Run official provider preflight contract checks (0 network calls on violation)
  if (!blockingReason && shot && input.kind === "video" && modelId) {
    const subjectRefCount = prepared.orderedReferenceItems.filter(
      (it) => it.role !== "first_frame" && it.role !== "last_frame",
    ).length;
    const preflight = runLiveVideoProviderPreflight({
      protocol,
      modelId,
      aspectRatio: ws.project.aspectRatio,
      durationSec: shot.durationSec,
      videoGenMode,
      hasFirstFrame: Boolean(confirmedFirstFrame || prepared.primaryReferenceMediaPath),
      hasLastFrame: Boolean(endFramePath && lastFrameSha256),
      hasReferenceVideo: Boolean(refVideoPath && refVideoSha256),
      subjectImageCount:
        videoGenMode === "multimodal_ref"
          ? prepared.orderedReferenceItems.length
          : subjectRefCount,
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

  if (shot && input.kind === "speech") {
    const speechText = shot.dialogue.trim();
    if (!speechText) {
      blockingReason = "当前镜头没有台词文本，请先填写台词。";
    } else if (shot.speakerStatus === "unconfirmed") {
      blockingReason =
        "当前镜头说话人为「待确认」，为防错配声线扣费已拦截配音；请先在分镜右侧确认说话人角色。";
    } else if (!shot.speaker.trim()) {
      blockingReason =
        "当前镜头尚未指定说话人，为防错配默认声线扣费已拦截配音；请先指定说话人角色或「旁白」。";
    }
  }

  // Assemble concrete continuity state & upstream adopted take provenance before prompt compilation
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
  if (upstreamAdoptedTake?.seamStatus === "needs_review" && !modelPolicyNotice) {
    modelPolicyNotice =
      upstreamAdoptedTake.seamNote ??
      "上一镜已更换采用版本或裁切区间，当前接缝待复核（未覆盖任何已选镜头）。";
  }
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
    prompt: applyMotionOnlyDistillation(prepared.finalPrompt, shot, input.kind, Boolean(confirmedFirstFrame)),
    kind: input.kind,
    protocol,
    videoGenMode,
    orderedReferenceItems: prepared.orderedReferenceItems,
  });
  const promptPreview =
    shot && input.kind === "speech"
      ? shot.dialogue.trim()
      : shot && isEndFrameImage
        ? `${buildShotEndFramePrompt(ws, shot)}${compiledContinuity.block}`
        : `${baseVisualPrompt}${compiledContinuity.block}${performanceBlock}${preprod.continuityPromptSuffix}${videoDirectionSuffix}${geminiOpeningRole}`;
  const speechVoice =
    shot && input.kind === "speech" ? resolveShotSpeechVoiceId(shot, ws.assets) : "";
  const requestedStyle = input.kind === "speech" ? shot?.speechStyle?.trim() : "";
  const speechStyle = requestedStyle && lockedSnap && supportsSpeechStyle(lockedSnap) ? requestedStyle : undefined;
  const tierSpec = qualityTier ? resolveVideoQualityTierSpec({ protocol, modelId, tier: qualityTier }) : null;
  const lockedInput: LockedGenerationInput = {
    finalPrompt: promptPreview,
    negativePrompt: compiledNegativePrompt,
    durationSec: shot ? shot.durationSec : 0,
    aspectRatio: ws.project.aspectRatio,
    targetRole,
    videoGenMode: input.kind === "video" ? videoGenMode : undefined,
    qualityTier,
    firstFrameMediaPath: confirmedFirstFrame?.mediaPath ?? null,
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

  if (!blockingReason && activeInputHashes.has(inputSha256)) {
    blockingReason = "相同参数的生成任务正在运行中，为防重复扣费已拦截重复提交。";
  }
  if (!blockingReason) {
    const dbPending = hasPendingJobForInputInDb(projects, input.projectId, inputSha256);
    if (dbPending.pending) {
      blockingReason =
        dbPending.status === "unknown"
          ? "存在相同参数的待核实（UNKNOWN）任务，为防重复扣费已拦截；请先在任务抽屉查单找回。"
          : "相同参数的生成任务正在数据库中运行，请勿重复提交。";
    }
  }

  let upstreamDurationNote: string | null = null;
  if (shot && input.kind === "video" && protocol === "kling-video") {
    upstreamDurationNote = `可灵接口按 ${shot.durationSec > 5.05 ? "10" : "5"}s 档计费生成${endFramePath ? "（含首尾帧闭环）" : ""}，成片将按本镜 ${shot.durationSec}s 区间裁切采用`;
  } else if (shot && input.kind === "video" && protocol === "seedance-video") {
    const sec = clampSeedanceDurationSec(modelId, shot.durationSec);
    const modeLabel =
      videoGenMode === "first_last"
        ? "首尾帧桥接"
        : videoGenMode === "multimodal_ref"
          ? "多模态参考"
          : "首帧图生";
    upstreamDurationNote = `即梦 Seedance（${modeLabel}）按 ${sec}s 整数档生成${nativeAudioEnabled ? "并请求原生音画同出" : ""}，成片将按本镜 ${shot.durationSec}s 区间裁切采用`;
  } else if (shot && input.kind === "video" && protocol === "gemini-official") {
    const quote = quotePaidAction({ kind: "video", durationSec: Math.ceil(shot.durationSec), modelId });
    upstreamDurationNote = `Gemini 请求 ${Math.ceil(shot.durationSec)} 秒 · 剪辑计划 ${shot.durationSec} 秒 · 本地预估 $${(quote.quotedCents / 100).toFixed(2)}；不代表实际扣费或赠金额度资格`;
  } else if (shot && input.kind === "video" && protocol === "comfy-worker") {
    upstreamDurationNote = `将发送至已配置的 ComfyUI 算力 Worker（按 ${shot.durationSec}s 渲染）`;
  } else if (shot && isEndFrameImage) {
    upstreamDurationNote = confirmedFirstFrame
      ? "将以当前确认首帧 + 锁定形象为参考生成目标尾帧，完成后自动绑定并切换「首尾帧桥接」"
      : "当前尚未确认首帧，将按锁定形象与收镜状态生成目标尾帧并自动绑定「首尾帧桥接」";
  }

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
    speechStyleSkipped: requestedStyle && !speechStyle ? true : undefined,
    injectedRefs: input.kind === "speech" ? [] : prepared.injectedRefs,
    missingRequiredRefs,
    modelPolicyNotice: [modelPolicyNotice, tierSpec?.notice].filter(Boolean).join(" ") || null,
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
