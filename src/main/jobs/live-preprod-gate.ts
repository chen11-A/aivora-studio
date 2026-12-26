import { relationTailPolicy } from "../../shared/relation-tail-policy";
import { isKlingV3OrLater } from "../providers/kling-adapter";
import { clampSeedanceDurationSec } from "../providers/seedance-adapter";
import { suppressFaceDirection } from "../../shared/prompt-compiler-focus";
import { resolveShotEffectiveZone } from "../../shared/continuity-validator";
import { resolveShotSceneAsset } from "../../shared/prompt-compiler";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
import type { LockedReferenceMediaItem } from "../../shared/types/jobs";
import { MINIMAX_CAPABILITY_GATE } from "../providers/minimax-video-adapter";
import {
  validateGeminiOmniContract,
  validateKlingContract,
  validateSeedanceContract,
} from "../providers/provider-preflight";
import {
  evaluateShotContinuityChain,
  loadSceneContinuityState,
  type ContinuityShotInput,
} from "../skills/continuity-supervisor";
import { evaluateEpisodeStageCoordinator, readShotSpecLipsync } from "../skills/stage-coordinator";
import type { ProjectStore } from "../storage/project-store";

export type LivePreprodEnrichment = {
  blockingReason: string | null;
  continuityPromptSuffix: string;
  suppressLipSync: boolean;
  inheritTailFromShotId: string | null;
  audit?: {
    hasV2PreprodState: boolean;
    hasSceneContinuity: boolean;
    stageGatePassed: boolean | null;
    stageGateBlocker: string | null;
  };
};

/**
 * Computes the exact subset of `orderedReferenceItems` that `job-dispatcher.ts` actually uploads
 * for a given `(kind, protocol, videoGenMode)` and blocks submission whenever any explicitly
 * required reference asset would be silently dropped.
 */
export function checkRequiredReferenceUploadSupport(input: {
  kind: "image" | "video";
  protocol: string;
  providerLabel: string;
  modelId: string;
  videoGenMode?: "first_frame" | "first_last" | "multimodal_ref";
  orderedReferenceItems: ReadonlyArray<LockedReferenceMediaItem>;
  requiredRefAssetIds: ReadonlyArray<string>;
  explicitZoneSceneAssetId?: string | null;
  hasConfirmedFirstFrame: boolean;
  assetNameById: ReadonlyMap<string, string>;
}):
  | { ok: true; uploadedItems: LockedReferenceMediaItem[] }
  | { ok: false; reason: string; droppedLabels: string[]; uploadedItems: LockedReferenceMediaItem[] } {
  const mode = input.videoGenMode ?? "first_frame";
  let uploadedItems: LockedReferenceMediaItem[];

  if (input.kind === "image") {
    if (input.protocol === "comfy-worker") {
      // comfy-worker only uploads primaryRef (`orderedReferenceItems[0]`)
      uploadedItems = input.orderedReferenceItems.slice(0, 1);
    } else {
      // gemini-official and openai-image upload the full referenceImages array
      uploadedItems = [...input.orderedReferenceItems];
    }
  } else if (mode === "multimodal_ref") {
    if (input.protocol === "seedance-video") {
      uploadedItems = input.orderedReferenceItems.slice(0, 9);
    } else if (input.protocol === "gemini-official" || input.protocol === "comfy-worker") {
      uploadedItems = input.orderedReferenceItems.slice(0, 6);
    } else if (input.protocol === "kling-video" && isKlingV3OrLater(input.modelId)) {
      uploadedItems = input.orderedReferenceItems.slice(0, 4);
    } else {
      uploadedItems = [];
    }
  } else if (mode === "first_last") {
    const first = input.orderedReferenceItems[0];
    const last = input.orderedReferenceItems.find((r) => r.role === "last_frame");
    uploadedItems = [
      ...(first ? [first] : []),
      ...(last && last !== first ? [last] : []),
    ];
  } else {
    // first_frame video mode only sends `orderedReferenceItems[0]`
    uploadedItems = input.orderedReferenceItems.slice(0, 1);
  }

  const requiredIds = new Set<string>(input.requiredRefAssetIds);
  if (
    input.explicitZoneSceneAssetId &&
    (input.kind === "image" || !input.hasConfirmedFirstFrame || mode === "multimodal_ref")
  ) {
    // Only enforce explicit zone scene asset when it is locked & present in orderedReferenceItems
    if (input.orderedReferenceItems.some((item) => item.assetId === input.explicitZoneSceneAssetId)) {
      requiredIds.add(input.explicitZoneSceneAssetId);
    }
  }

  if (requiredIds.size === 0) {
    return { ok: true, uploadedItems };
  }

  const uploadedAssetIds = new Set(
    uploadedItems.map((it) => it.assetId).filter((id): id is string => Boolean(id)),
  );
  const droppedLabels: string[] = [];
  for (const reqId of requiredIds) {
    if (!uploadedAssetIds.has(reqId)) {
      const fromItems = input.orderedReferenceItems.find((it) => it.assetId === reqId)?.label;
      droppedLabels.push(fromItems || input.assetNameById.get(reqId) || reqId);
    }
  }

  if (droppedLabels.length === 0) {
    return { ok: true, uploadedItems };
  }

  const modelTitle = `${input.providerLabel}${input.modelId ? ` / ${input.modelId}` : ""}`;
  if (input.kind === "image") {
    return {
      ok: false,
      droppedLabels,
      uploadedItems,
      reason: `当前生图模型「${modelTitle}」（协议 ${input.protocol}）仅支持上传 ${uploadedItems.length} 张主参考图，无法同时发送本镜所需参考（将被丢弃：${droppedLabels.join("、")}），为防静默丢图已拦截提交；请切换支持多图参考的生图协议（OpenAI 兼容或 Google Gemini）。`,
    };
  }

  const supportsMultiRef = input.protocol === "seedance-video" || input.protocol === "gemini-official" ||
    (input.protocol === "kling-video" && isKlingV3OrLater(input.modelId));
  const modeLabel = mode === "first_last" ? "首尾帧桥接" : mode === "multimodal_ref" ? "多参考图+视频" : "首帧图生";
  if (supportsMultiRef && mode !== "multimodal_ref") {
    return {
      ok: false,
      droppedLabels,
      uploadedItems,
      reason: `当前视频模型「${modelTitle}」在「${modeLabel}」模式下仅上传 ${uploadedItems.length} 张主图，无法同时发送本镜所需参考（将被丢弃：${droppedLabels.join("、")}），为防静默丢图已拦截提交；请将本镜切换为「多参考图+视频（multimodal_ref）」模式后再提交。`,
    };
  }
  return {
    ok: false,
    droppedLabels,
    uploadedItems,
    reason: `当前视频模型「${modelTitle}」（协议 ${input.protocol}，模式：${modeLabel}）不支持上传本镜所需参考图（将被丢弃：${droppedLabels.join("、")}），为防静默丢图已拦截提交；请改用支持多图参考的视频模型（即梦 Seedance 或 Google Gemini 多参考模式），或调整必需参考设置。`,
  };
}

/**
 * Audit #3 / M01–M04 Live Video Preflight wired directly into `buildGenerationPlan` (0 network calls).
 */
export function runLiveVideoProviderPreflight(input: {
  protocol: string;
  modelId: string;
  aspectRatio: "16:9" | "9:16";
  durationSec: number;
  videoGenMode?: "first_frame" | "first_last" | "multimodal_ref";
  hasFirstFrame: boolean;
  hasLastFrame?: boolean;
  hasReferenceVideo?: boolean;
  subjectImageCount: number;
  workerCapability?: { referenceImages: boolean; referenceVideo: boolean } | null;
}): { ok: true; notice?: string } | { ok: false; reason: string } {
  const m = input.modelId.toLowerCase();
  const mode = input.videoGenMode ?? (input.hasLastFrame ? "first_last" : "first_frame");
  if (input.protocol === "comfy-worker" && mode === "multimodal_ref") {
    if (!input.workerCapability || (input.subjectImageCount > 0 && !input.workerCapability.referenceImages) || (input.hasReferenceVideo && !input.workerCapability.referenceVideo)) {
      return { ok: false, reason: "当前 Worker 未声明支持所需多参考图或运镜参考视频。请先测试连接以读取能力，或在镜头设置中明确改选「首帧图生」并重新确认。" };
    }
    return { ok: true, notice: "Worker 已声明接受所选参考输入；实际画面遵循仍需人工复核。" };
  }
  if (input.protocol === "seedance-video" || m.includes("seedance")) {
    const content: Parameters<typeof validateSeedanceContract>[0]["content"] = [
      { type: "text", text: "preflight" },
    ];
    if (mode === "multimodal_ref") {
      for (let i = 0; i < Math.min(input.subjectImageCount, 9); i += 1) {
        content.push({ type: "image_url", role: "reference_image", url: "data:image/png;base64,AA==" });
      }
      if (input.hasReferenceVideo) {
        content.push({ type: "video_url", role: "reference_video", url: "data:video/mp4;base64,AA==" });
      }
    } else {
      if (input.hasFirstFrame) {
        content.push({ type: "image_url", role: "first_frame", url: "data:image/png;base64,AA==" });
      }
      if (mode === "first_last" && input.hasLastFrame) {
        content.push({ type: "image_url", role: "last_frame", url: "data:image/png;base64,AA==" });
      }
    }
    const v = validateSeedanceContract({
      modelId: input.modelId,
      ratio: mode !== "multimodal_ref" && input.hasFirstFrame ? "adaptive" : input.aspectRatio,
      durationSec: clampSeedanceDurationSec(input.modelId, input.durationSec),
      content,
    });
    return v.ok ? { ok: true, notice: v.notice } : { ok: false, reason: v.reason };
  }

  const isSeedance = input.protocol === "seedance-video" || m.includes("seedance");
  const supportsRefVideo = isSeedance || input.protocol === "comfy-worker";
  const klingElements = input.protocol === "kling-video" && isKlingV3OrLater(input.modelId);
  if (input.protocol === "kling-video" && /lip[-_ ]?sync/i.test(m)) {
    return { ok: false, reason: "对口型模型不可用作视频生成模型。" };
  }
  if (klingElements && mode === "multimodal_ref" && input.subjectImageCount > 4) {
    return { ok: false, reason: "可灵多主体参考图最多 4 张，请减少参考图后重新确认。" };
  }
  const supportsMultimodalRef = supportsRefVideo || input.protocol === "gemini-official" || klingElements;
  const supportsFirstLast =
    isSeedance ||
    input.protocol === "gemini-official" ||
    input.protocol === "kling-video" ||
    m.includes("kling");

  if (mode === "multimodal_ref" && input.hasReferenceVideo && !supportsRefVideo) {
    return {
      ok: false,
      reason:
        "当前视频厂家/协议暂不支持上传「运镜/特效参考视频」（目前仅即梦 Seedance 与 ComfyUI Worker 支持），已拦截发送以防静默丢弃参考视频并扣费；请改用即梦 Seedance / ComfyUI 或清除参考视频后再试。",
    };
  }
  if (mode === "multimodal_ref" && !supportsMultimodalRef) {
    return {
      ok: false,
      reason:
        "当前视频厂家/协议暂不支持「多参考图+视频」模式（请使用支持此模式且已校验参考能力的模型），已拦截发送以防静默丢弃参考图；请切换支持模型或改选「首帧图生」。",
    };
  }
  if (mode === "first_last" && input.hasLastFrame && !supportsFirstLast) {
    return {
      ok: false,
      reason:
        "当前视频厂家/协议暂不支持「首尾帧桥接」（目前仅即梦 Seedance、可灵 Kling、Google Gemini 支持），已拦截发送以防静默丢弃尾帧图并扣费；请切换支持模型或改选「首帧图生」。",
    };
  }

  if (input.protocol === "gemini-official" && m.includes("gemini-omni")) {
    const v = validateGeminiOmniContract({
      modelId: input.modelId,
      durationSec: input.durationSec,
      hasFirstFrame: input.hasFirstFrame,
      hasLastFrame: mode === "first_last" && Boolean(input.hasLastFrame),
      subjectImageCount: input.subjectImageCount,
    });
    return v.ok ? { ok: true, notice: v.notice } : { ok: false, reason: v.reason };
  }

  if (input.protocol === "kling-video" || m.includes("kling")) {
    const kMode = input.hasFirstFrame ? "image2video" : "text2video";
    const v = validateKlingContract({
      modelId: input.modelId,
      mode: kMode,
      durationSec: input.durationSec,
      hasFirstFrame: input.hasFirstFrame,
    });
    return v.ok ? { ok: true, notice: v.notice } : { ok: false, reason: v.reason };
  }

  if (m.includes("minimax") || m.includes("hailuo")) {
    if (!MINIMAX_CAPABILITY_GATE.liveAccountVerified) {
      return {
        ok: false,
        reason:
          "MiniMax / 海螺视频能力尚未完成真实付费账号实测，按诚实发布原则保持默认关闭（零网络请求）。",
      };
    }
  }

  return { ok: true };
}

/**
 * Audit #3 / F07–F10 + F15 Live Pre-Production Gate & Continuity Enrichment:
 * - Reads persisted `scene_continuity_states` and `shot_spec_json` from SQLite.
 * - Evaluates `evaluateShotContinuityChain` to produce scene location, screen placement,
 *   physical anatomical side (preserved on reverse cuts), and continuous-tail handoff cues
 *   injected directly into the provider prompt.
 * - When an episode has active v2 pre-production state (`scene_continuity_states`, `production_sheets`,
 *   `stage_coordinator_states`, or `shot_spec_json`), enforces `evaluateEpisodeStageCoordinator` gates
 *   BEFORE allowing paid video dispatch!
 */
export function evaluateLivePreprodForShot(params: {
  projects: ProjectStore;
  workspace: ProjectWorkspace;
  shot: Shot;
  kind: "image" | "video" | "speech";
}): LivePreprodEnrichment {
  const { projects, workspace, shot, kind } = params;
  if (kind === "speech") {
    return {
      blockingReason: null,
      continuityPromptSuffix: "",
      suppressLipSync: false,
      inheritTailFromShotId: null,
    };
  }

  const epScenes = workspace.scenes
    .filter((s) => s.episodeId === shot.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const epShots = workspace.shots
    .filter((s) => s.episodeId === shot.episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const sceneById = new Map(epScenes.map((s) => [s.id, s]));
  const assetById = new Map(workspace.assets.map((a) => [a.id, a]));

  const dbState = projects.withProjectDb(workspace.project.id, (db) => {
    const continuityState = loadSceneContinuityState(db, shot.sceneId);
    const specRows = db.all<{ id: string; shot_spec_json: string | null }>(
      `SELECT id, shot_spec_json FROM shots WHERE episode_id = ?`,
      shot.episodeId,
    );
    const shotSpecById = new Map(specRows.map((r) => [r.id, r.shot_spec_json]));
    const hasProductionSheets = Boolean(
      db.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM production_sheets WHERE project_id = ?`,
        workspace.project.id,
      )?.c,
    );
    const hasCoordinatorRow = Boolean(
      db.get<{ c: number }>(
        `SELECT COUNT(*) AS c FROM stage_coordinator_states WHERE project_id = ? AND episode_id = ?`,
        workspace.project.id,
        shot.episodeId,
      )?.c,
    );
    const hasAnyShotSpec = specRows.some((r) => Boolean(r.shot_spec_json));
    return {
      continuityState,
      shotSpecById,
      hasV2PreprodState: Boolean(continuityState || hasProductionSheets || hasCoordinatorRow || hasAnyShotSpec),
    };
  });

  // 1. Evaluate deterministic episode continuity chain (anatomical side vs screen side + continuous_tail)
  const chainInput: ContinuityShotInput[] = epShots.map((s, index) => {
    const sc = sceneById.get(s.sceneId);
    const zone = resolveShotEffectiveZone(workspace, s, "in");
    const resolvedScene = resolveShotSceneAsset(workspace, s);
    const locName = zone.zoneLabel || resolvedScene?.name || sc?.title || "";
    const visibleCharacters = suppressFaceDirection(s.visualPrompt) ? [] : s.characterAssetIds
      .filter((id) => assetById.get(id)?.kind === "character")
      .map((id) => assetById.get(id)?.name)
      .filter((n): n is string => Boolean(n));
    return {
      shotId: s.id,
      sceneId: s.sceneId,
      sceneOrderIndex: sc?.orderIndex ?? 0,
      shotOrderIndex: s.orderIndex,
      text: `${s.title} ${s.visualPrompt} ${s.dialogue}`.trim(),
      locationName: locName,
      visibleCharacters,
      cameraMove: s.cameraMove,
      explicitTransition: relationTailPolicy(workspace, s, epShots[index - 1])?.transition,
    };
  });
  const decisions = evaluateShotContinuityChain(chainInput);
  const myIdx = epShots.findIndex((s) => s.id === shot.id);
  const myDecision = decisions[myIdx];
  const prevShot = myIdx > 0 ? epShots[myIdx - 1] : null;

  // 2. Enforce Stage Coordinator pre-production gate on live video dispatch when v2 preprod state is active
  let blockingReason: string | null = null;
  let stageGatePassed: boolean | null = null;
  if (kind === "video" && dbState.hasV2PreprodState) {
    const coord = evaluateEpisodeStageCoordinator(workspace, shot.episodeId, dbState.shotSpecById);
    const animaticGate = coord.gates.find((g) => g.gate === "animatic_timing");
    const artGate = coord.gates.find((g) => g.gate === "art_locked");
    if (artGate && animaticGate) stageGatePassed = artGate.passed && animaticGate.passed;
    if (animaticGate && !animaticGate.passed && animaticGate.blockers[0]) {
      blockingReason = `前期分镜门禁拦截（动态故事板未审完）：${animaticGate.blockers[0].message}`;
    } else if (artGate && !artGate.passed && artGate.blockers[0]) {
      blockingReason = `前期美术门禁拦截（核心定妆未锁定）：${artGate.blockers[0].message}`;
    }
  }

  // 3. Build structured continuity & staging context injected into the actual model prompt
  const suffixParts: string[] = [];
  const curScene = sceneById.get(shot.sceneId);
  const locAsset = resolveShotSceneAsset(workspace, shot);
  const curZone = resolveShotEffectiveZone(workspace, shot, "in");
  const cont = dbState.continuityState;
  if (cont) {
    const envBits = [
      locAsset
        ? `场景地点:${locAsset.name}`
        : curZone.zoneLabel
          ? `场景地点:${curZone.zoneLabel}`
          : curScene?.title
            ? `场次:${curScene.title}`
            : "",
      cont.timeOfDay ? `时段:${cont.timeOfDay}` : "",
      cont.lightingState ? `光影:${cont.lightingState}` : "",
      cont.weatherState ? `天气:${cont.weatherState}` : "",
    ].filter(Boolean);
    if (envBits.length > 0) suffixParts.push(`场记环境（${envBits.join("，")}）`);
    const bound = new Set(shot.characterAssetIds);
    const visible = new Set<string>();
    if (!suppressFaceDirection(shot.visualPrompt)) {
      for (const id of bound) {
        const a = assetById.get(id);
        if (a?.kind === "character" && workspace.assets.filter(x => x.kind === "character" && x.name === a.name).length === 1)
          visible.add(a.name);
      }
    }
    if (cont.screenLayout.length > 0) {
      const layoutStr = cont.screenLayout.filter(l => visible.has(l.characterName))
        .map((l) => `${l.characterName}@${l.screenSide}(朝向:${l.facingDirection})`)
        .join("、");
      if (layoutStr) suffixParts.push(`站位布局（${layoutStr}）`);
    }
    if (cont.bodyPositions.length > 0) {
      const bodyStr = cont.bodyPositions.filter(b => visible.has(b.characterName))
        .map((b) => `${b.characterName}:${b.anatomicalSide}/${b.action}`)
        .join("、");
      if (bodyStr) suffixParts.push(`身体左右与动作约束（${bodyStr}）`);
    }
  } else {
    // Derive live staging context directly from existing 4-stage tables (scenes + shots + cast)
    const visibleNames = suppressFaceDirection(shot.visualPrompt) ? [] : shot.characterAssetIds
      .filter((id) => assetById.get(id)?.kind === "character")
      .map((id) => assetById.get(id)?.name)
      .filter((n): n is string => Boolean(n));
    const liveBits = [
      locAsset
        ? `场景地点:${locAsset.name}`
        : curZone.zoneLabel
          ? `场景地点:${curZone.zoneLabel}`
          : curScene?.title
            ? `场次:${curScene.title}`
            : "",
      visibleNames.length > 0 ? `在场人物:${visibleNames.join("、")}` : "",
    ].filter(Boolean);
    if (liveBits.length > 0) suffixParts.push(`场记环境（${liveBits.join("，")}）`);
  }

  const hasZoneChangeInShot = Boolean(
    shot.performanceSheet?.allowedChanges?.some((c) => c.kind === "zone_change"),
  );
  const prevZone = prevShot ? resolveShotEffectiveZone(workspace, prevShot, "out") : null;
  const crossZoneConflict = Boolean(
    hasZoneChangeInShot ||
      (prevZone?.zoneId && curZone.zoneId && prevZone.zoneId !== curZone.zoneId) ||
      (prevZone?.zoneLabel && curZone.zoneLabel && prevZone.zoneLabel !== curZone.zoneLabel) ||
      (prevZone?.zoneLabel && curZone.excludedZoneLabels.includes(prevZone.zoneLabel)),
  );
  const relation = relationTailPolicy(workspace, shot, prevShot);
  if (relation) suffixParts.push(relation.message);
  const effectiveInheritTailFromShotId =
    myDecision?.inheritTailFromShotId && !crossZoneConflict && relation?.allowTail !== false ? myDecision.inheritTailFromShotId : null;

  if (myDecision) {
    if (myDecision.anatomicalSide !== "unspecified") {
      suffixParts.push(
        `身体物理侧锁定:${myDecision.anatomicalSide}（银幕位置:${myDecision.screenSide}，反打严禁左右手镜像翻转）`,
      );
    }
    if (effectiveInheritTailFromShotId && prevShot && !relation && !suppressFaceDirection(shot.visualPrompt)) {
      suffixParts.push(
        `承接前镜动作末态（前镜「${prevShot.title}」：${prevShot.visualPrompt.slice(0, 60)}）`,
      );
    }
  }

  return {
    blockingReason,
    continuityPromptSuffix:
      suffixParts.length > 0 ? `\n[场记与连戏约束] ${suffixParts.join("；")}` : "",
    // An authored back-facing/off-screen direction can veto lip-sync. Legacy missing IDs are not a veto.
    suppressLipSync: kind === "video" && readShotSpecLipsync(dbState.shotSpecById.get(shot.id)) === false,
    inheritTailFromShotId: effectiveInheritTailFromShotId,
    audit: {
      hasV2PreprodState: dbState.hasV2PreprodState,
      hasSceneContinuity: Boolean(dbState.continuityState),
      stageGatePassed,
      stageGateBlocker: blockingReason,
    },
  };
}
