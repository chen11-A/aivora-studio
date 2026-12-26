import { extractSeamReferenceMedia } from "./seam-reference-media";
import path from "node:path";
import { isSessionSeamDrop } from "./seam-session-bindings";
import { isKnownValue, resolveShotEffectiveZone } from "../../shared/continuity-validator";
import { isVideoMediaPath, resolveActiveVisualTake, resolveShotTrimWindow } from "../../shared/media-selection";
import { isDepartedLocationInText, isZoneAssetExcluded, resolveShotSceneAsset, zoneMatchesAssetName } from "../../shared/prompt-compiler";
import { auditEpisodeSeamsContinuity } from "../../shared/seam-continuity-audit";
import {
  compileSeamContinuationPrompt,
  computeInsertTimelineImpact,
  detectPromptContradictions,
  recommendSeamStrategy,
  resolveSeamHandoffCompatibility,
} from "../../shared/seam-continuation-planner";
import type { Asset, ProjectWorkspace, Shot } from "../../shared/types/domain";
import { ShotPerformanceSheetSchema } from "../../shared/types/performance-sheet";
import type {
  AnalyzeSeamContinuationInput,
  SeamAnalysisResult,
  SeamContinuationCandidate,
  SeamGroundedReferenceSummary,
  SeamHandoffTarget,
  SeamRepairPlacement,
  SeamRepairStrategy,
} from "../../shared/types/seam-continuation";
import { reviewedSeamPerformance } from "../jobs/seam-source";
import { detectRasterImageMimeFromFile } from "../providers/model-registry";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";
import { resolveConfinedMediaPath } from "./media-protocol";
import { probeFileDurationSec } from "./motion-filters";

function inferArrivedZoneLabelFromVisualText(visualText: string, excludedSet: ReadonlySet<string>): string {
  const re = /(?:来到|走到|迈向|迈入|进入|踏上|抵达|转入|前往|站在)([\u4e00-\u9fa5]{2,10}?)(?:上|边|里|内|下|前|旁|中|[，。；,\s]|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(visualText)) !== null) {
    const candidate = m[1]!.trim();
    if (candidate.length >= 2 && !excludedSet.has(candidate) && !isZoneAssetExcluded(candidate, Array.from(excludedSet))) {
      return candidate;
    }
  }
  return "";
}

export function upsertSeamCandidateOnNextShot(
  projects: ProjectStore,
  projectId: string,
  nextShotId: string,
  candidate: SeamContinuationCandidate,
): ProjectWorkspace {
  const ws = projects.openProject(projectId);
  const nextShot = ws.shots.find((s) => s.id === nextShotId);
  if (!nextShot) throw new Error("找不到接缝后镜");
  const prevList = nextShot.seamState?.seamContinuations ?? nextShot.performanceSheet?.seamContinuations ?? [];
  const nextList = [candidate, ...prevList.filter((c) => c.id !== candidate.id)].slice(0, 12);
  const dur = Math.max(0.5, Number(nextShot.durationSec || 3)).toFixed(1);
  const baseSheet = nextShot.performanceSheet ?? {
    intent: nextShot.visualPrompt.trim().slice(0, 160) || nextShot.title || "接缝修复",
    openingState: "",
    beats: [{ order: 1, timeRange: `0.0-${dur}s`, action: nextShot.visualPrompt.trim().slice(0, 120) || nextShot.title }],
    keepConstraints: [],
    endingState: "",
    sourceMode: "offline_draft" as const,
    providerSummary: "接缝续拍记录",
    dependencyDigest: "",
    updatedAt: candidate.updatedAt,
  };
  const updatedSheet = ShotPerformanceSheetSchema.parse({
    ...baseSheet,
    seamContinuations: nextList,
    updatedAt: candidate.updatedAt,
  });
  projects.updateShot({ projectId, shotId: nextShotId, performanceSheet: updatedSheet });
  return projects.openProject(projectId);
}

export function resolveGroundedSeamReferences(
  workspace: ProjectWorkspace,
  projectDir: string,
  prevShot: Shot,
  nextShot: Shot,
  placement: SeamRepairPlacement = "replace_next",
): {
  groundedRefs: SeamGroundedReferenceSummary[];
  absPathByAssetId: Map<string, string>;
  targetZoneLabel: string;
  excludedZoneLabels: string[];
} {
  const targetShot = placement === "replace_prev" ? prevShot : nextShot;
  const companionShot = placement === "replace_prev" ? nextShot : prevShot;
  const targetEdge = placement === "replace_prev" ? "out" : "in";
  const targetZone = resolveShotEffectiveZone(workspace, targetShot, targetEdge);
  const prevZone = resolveShotEffectiveZone(workspace, prevShot, "out");
  const resolvedTargetScene =
    resolveShotSceneAsset(workspace, targetShot, targetEdge) ??
    resolveShotSceneAsset(workspace, targetShot, targetEdge === "in" ? "out" : "in");
  const resolvedCompanionScene = resolveShotSceneAsset(workspace, companionShot, placement === "replace_prev" ? "in" : "out");
  const explicitSnapLabel =
    targetEdge === "out"
      ? (targetShot.performanceSheet?.continuityOut ?? targetShot.performanceSheet?.continuityIn)?.locationZoneLabel
      : targetShot.performanceSheet?.continuityIn?.locationZoneLabel;
  const hasExplicitTargetSnapZone = isKnownValue(explicitSnapLabel);
  const targetVisualText = [targetShot.title, targetShot.visualPrompt, targetShot.performanceSheet?.openingState ?? ""].join(" ");
  const excludedSet = new Set(targetZone.excludedZoneLabels);
  for (const scAsset of workspace.assets) {
    if (scAsset.kind === "scene" && isDepartedLocationInText(targetVisualText, scAsset.name)) {
      excludedSet.add(scAsset.name.trim());
    }
  }
  const effectiveTargetZoneLabel =
    hasExplicitTargetSnapZone
      ? targetZone.zoneLabel
      : resolvedTargetScene?.name.trim() ||
        (targetZone.zoneLabel && !excludedSet.has(targetZone.zoneLabel)
          ? targetZone.zoneLabel
          : excludedSet.size > 0
            ? inferArrivedZoneLabelFromVisualText(targetVisualText, excludedSet) || "当前目标场景"
            : "");
  const effectivePrevZoneLabel = (placement === "replace_prev" ? "" : resolvedCompanionScene?.name.trim() || prevZone.zoneLabel) || "";
  if (
    placement !== "replace_prev" &&
    effectivePrevZoneLabel &&
    effectiveTargetZoneLabel &&
    !zoneMatchesAssetName(effectivePrevZoneLabel, effectiveTargetZoneLabel) &&
    isKnownValue(effectivePrevZoneLabel)
  ) {
    excludedSet.add(effectivePrevZoneLabel);
  }
  const excludedZoneLabels = Array.from(excludedSet).filter((z) => z !== effectiveTargetZoneLabel);
  const assetById = new Map(workspace.assets.map((a) => [a.id, a]));
  const absPathByAssetId = new Map<string, string>();
  const groundedRefs: SeamGroundedReferenceSummary[] = [];
  const seen = new Set<string>();

  const pushVerified = (asset: Asset | null | undefined, expectedKind: "character" | "scene" | "prop") => {
    if (!asset || asset.kind !== expectedKind || !asset.lockedRef || seen.has(asset.id)) return;
    if (expectedKind === "scene") {
      if (isZoneAssetExcluded(asset.name, excludedZoneLabels)) return;
      if (effectiveTargetZoneLabel && asset.id !== targetZone.sceneAssetId &&
          !zoneMatchesAssetName(asset.name, effectiveTargetZoneLabel)) return;
    }
    if (!asset.mediaPath) return;
    const abs = resolveConfinedMediaPath(projectDir, asset.mediaPath);
    if (!abs) return;
    if (!detectRasterImageMimeFromFile(abs)) return;
    seen.add(asset.id);
    absPathByAssetId.set(asset.id, abs);
    groundedRefs.push({ assetId: asset.id, name: asset.name, kind: expectedKind, mediaPath: asset.mediaPath });
  };

  pushVerified(resolvedTargetScene, "scene");
  const sceneObj = workspace.scenes.find((s) => s.id === targetShot.sceneId);
  for (const refId of sceneObj?.sceneReferenceAssetIds ?? []) {
    const candidate = assetById.get(refId);
    if (!candidate || isZoneAssetExcluded(candidate.name, excludedZoneLabels)) continue;
    if (effectiveTargetZoneLabel && !zoneMatchesAssetName(candidate.name, effectiveTargetZoneLabel)) continue;
    pushVerified(candidate, "scene");
  }
  const sameEffectiveZone =
    placement !== "replace_prev" &&
    ((!prevZone.zoneId && !targetZone.zoneId && (!effectivePrevZoneLabel || !effectiveTargetZoneLabel || zoneMatchesAssetName(effectivePrevZoneLabel, effectiveTargetZoneLabel))) ||
      (Boolean(prevZone.zoneId) && prevZone.zoneId === targetZone.zoneId) ||
      (Boolean(effectivePrevZoneLabel) && Boolean(effectiveTargetZoneLabel) && zoneMatchesAssetName(effectivePrevZoneLabel, effectiveTargetZoneLabel)));
  if (!groundedRefs.some((r) => r.kind === "scene") && sameEffectiveZone) {
    pushVerified(resolvedCompanionScene, "scene");
  }

  const charIds = new Set<string>([...nextShot.characterAssetIds, ...prevShot.characterAssetIds]);
  const namedParticipants = new Set<string>();
  for (const p of prevShot.performanceSheet?.continuityOut?.propHolders ?? []) namedParticipants.add(p.holder);
  for (const p of nextShot.performanceSheet?.continuityIn?.propHolders ?? []) namedParticipants.add(p.holder);
  for (const c of nextShot.performanceSheet?.continuityIn?.characters ?? []) namedParticipants.add(c.characterName);
  for (const asset of workspace.assets) {
    if (asset.kind === "character" && namedParticipants.has(asset.name)) charIds.add(asset.id);
  }
  for (const cid of charIds) pushVerified(assetById.get(cid), "character");

  const propIds = new Set<string>([...(nextShot.propAssetIds ?? []), ...(prevShot.propAssetIds ?? [])]);
  for (const pid of propIds) pushVerified(assetById.get(pid), "prop");

  return { groundedRefs, absPathByAssetId, targetZoneLabel: effectiveTargetZoneLabel, excludedZoneLabels };
}

export async function analyzeSeamContinuationTask(
  deps: { projects: ProjectStore; globalConfig: GlobalConfigStore },
  input: AnalyzeSeamContinuationInput,
): Promise<SeamAnalysisResult> {
  const ws = deps.projects.openProject(input.projectId);
  const epShots = ws.shots.filter((s) => s.episodeId === input.episodeId).sort((a, b) => a.orderIndex - b.orderIndex);
  const prevIdx = epShots.findIndex((s) => s.id === input.prevShotId);
  const nextIdx = epShots.findIndex((s) => s.id === input.nextShotId);
  if (prevIdx < 0 || nextIdx !== prevIdx + 1) throw new Error("指定的接缝前后镜不存在或并不相邻");

  const prevShot = epShots[prevIdx]!;
  const nextShot = epShots[nextIdx]!;
  reviewedSeamPerformance(ws, prevShot);
  reviewedSeamPerformance(ws, nextShot);
  const audit = auditEpisodeSeamsContinuity(ws, input.episodeId).seams[prevIdx]!;
  const prevTake = resolveActiveVisualTake(prevShot, ws.takes);
  const nextTake = resolveActiveVisualTake(nextShot, ws.takes);
  const prevWin = resolveShotTrimWindow(prevShot);
  const nextWin = resolveShotTrimWindow(nextShot);

  const probeTakeDur = async (take: typeof prevTake, fallbackOut: number): Promise<number> => {
    if (!take || !isVideoMediaPath(take.mediaPath)) return fallbackOut;
    const abs = resolveConfinedMediaPath(ws.dirPath, take.mediaPath);
    if (!abs) return take.durationSec ?? fallbackOut;
    return (await probeFileDurationSec(abs, "video")) ?? take.durationSec ?? fallbackOut;
  };
  const prevSourceDurationSec = await probeTakeDur(prevTake, prevWin.trimOutSec);
  const nextSourceDurationSec = await probeTakeDur(nextTake, nextWin.trimOutSec);
  const sparePrevTailSec = prevTake && isVideoMediaPath(prevTake.mediaPath) ? Math.max(0, Number((prevSourceDurationSec - prevWin.trimOutSec).toFixed(2))) : 0;
  const spareNextHeadSec = nextTake && isVideoMediaPath(nextTake.mediaPath) ? Math.max(0, Number(nextWin.trimInSec.toFixed(2))) : 0;
  const prevAlternateTakeCount = ws.takes.filter((t) => t.shotId === prevShot.id && t.kind === "video" && t.id !== prevTake?.id).length;
  const nextAlternateTakeCount = ws.takes.filter((t) => t.shotId === nextShot.id && t.kind === "video" && t.id !== nextTake?.id).length;

  const { groundedRefs, targetZoneLabel, excludedZoneLabels } = resolveGroundedSeamReferences(ws, ws.dirPath, prevShot, nextShot);
  const rec = recommendSeamStrategy({ workspace: ws, prevShot, nextShot, audit, sparePrevTailSec, spareNextHeadSec, prevAlternateTakeCount, nextAlternateTakeCount });

  const evalStrategy: SeamRepairStrategy = rec.recommendedStrategy === "trim_only" ? "extend_tail" : rec.recommendedStrategy;
  const compiledPrompt = compileSeamContinuationPrompt({ workspace: ws, prevShot, nextShot, strategy: evalStrategy, actionBeat: rec.defaultActionBeat, targetZoneLabel, excludedZoneLabels, groundedRefs });
  const promptContradictions = detectPromptContradictions({ prompt: compiledPrompt, excludedZoneLabels, prevShot, nextShot });

  const insertImpact = computeInsertTimelineImpact(ws, input.episodeId, prevShot.id, nextShot.durationSec);
  const replaceImpact = (placement: "replace_next" | "replace_prev") => ({
    placement, cutTimeSec: insertImpact.cutTimeSec, downstreamShotCount: 0, affectedSubtitleCueCount: 0, affectedBgmCueCount: 0, willShiftTimeline: false,
    summary: placement === "replace_next" ? `仅替换第 ${nextIdx + 1} 镜「${nextShot.title}」的画面候选（保留配音、字幕与整条时间线）` : `仅替换第 ${prevIdx + 1} 镜「${prevShot.title}」的画面候选（保留配音、字幕与整条时间线）`,
  });

  const snap = deps.globalConfig.getSnapshot();
  const binding = snap.routing.video;
  let apiProviderConfigured = false;
  let apiProviderLabel = "未配置视频模型";
  let apiProtocol = "none";
  let apiModelId = "";
  if (binding?.source === "oauth") {
    const acc = snap.oauthAccounts.find((a) => a.providerId === binding.sourceId && a.status === "connected");
    if (acc) { apiProviderConfigured = true; apiProviderLabel = acc.displayName; apiProtocol = acc.providerId === "grok-web" ? "oauth-grok" : "oauth-chatgpt"; apiModelId = binding.modelId; }
  } else if (binding?.source === "provider") {
    const p = snap.providers.find((pr) => pr.id === binding.sourceId && pr.enabled && pr.hasSecret);
    if (p) { apiProviderConfigured = true; apiProviderLabel = p.name; apiProtocol = p.protocol; apiModelId = binding.modelId; }
  }

  const prevZone = resolveShotEffectiveZone(ws, prevShot, "out");
  const excludedPrevFromNext = Boolean(prevZone.zoneLabel && excludedZoneLabels.includes(prevZone.zoneLabel));
  const hasPrevVideo = Boolean(prevTake && isVideoMediaPath(prevTake.mediaPath));
  const hasNextVideo = Boolean(nextTake && isVideoMediaPath(nextTake.mediaPath));
  const targets: SeamHandoffTarget[] = ["api", "flow_extend", "flow_frames", "flow_ingredients"];
  const compatibilityByTarget = Object.fromEntries(
    targets.map((target) => [
      target,
      resolveSeamHandoffCompatibility({
        strategy: evalStrategy, handoffTarget: target, sameZone: audit.sameZone, excludedPrevFromNext,
        hasPrevVideo, hasNextVideo, hasGroundedRefs: groundedRefs.length > 0,
        missingSceneLabel: targetZoneLabel && !groundedRefs.some((r) => r.kind === "scene") ? targetZoneLabel : undefined,
        protocol: apiProviderConfigured ? apiProtocol : "none", modelId: apiModelId, durationSec: nextShot.durationSec,
      }),
    ]),
  ) as SeamAnalysisResult["compatibilityByTarget"];

  const framePreviews = input.previewFrames ? await extractSeamReferenceMedia({
    workspace: ws,
    previous: prevTake && isVideoMediaPath(prevTake.mediaPath) ? { shot: prevShot, take: prevTake } : undefined,
    next: nextTake && isVideoMediaPath(nextTake.mediaPath) ? { shot: nextShot, take: nextTake } : undefined,
    includePrevTailFrame: true, includeNextHeadFrame: true, includeTailClip: false, maxClipSec: 2,
  }) : null;
  return {
    ok: true, projectId: input.projectId, episodeId: input.episodeId,
    ...(framePreviews ? { framePreviews: { first: framePreviews.prevTail ?? null, next: framePreviews.nextHead ?? null } } : {}),
    prevShotId: prevShot.id, nextShotId: nextShot.id, prevShotIndex: prevIdx + 1, nextShotIndex: nextIdx + 1,
    prevShotTitle: prevShot.title, nextShotTitle: nextShot.title,
    prevAdoptedTakeId: prevTake?.id ?? null, prevAdoptedVersion: prevTake?.versionNumber ?? null,
    nextAdoptedTakeId: nextTake?.id ?? null, nextAdoptedVersion: nextTake?.versionNumber ?? null,
    prevTrimInSec: prevWin.trimInSec, prevTrimOutSec: prevWin.trimOutSec, nextTrimInSec: nextWin.trimInSec, nextTrimOutSec: nextWin.trimOutSec,
    prevSourceDurationSec, nextSourceDurationSec, sparePrevTailSec, spareNextHeadSec, prevAlternateTakeCount, nextAlternateTakeCount,
    canFixWithoutGeneration: rec.canFixWithoutGeneration, noGenReasons: rec.noGenReasons, sameZone: audit.sameZone,
    targetZoneLabel, excludedZoneLabels,
    recommendedStrategy: rec.recommendedStrategy, recommendedPlacement: rec.recommendedPlacement, recommendedHandoffTarget: rec.recommendedHandoffTarget,
    strategyReasons: rec.strategyReasons, defaultActionBeat: rec.defaultActionBeat, compiledPrompt, promptContradictions, groundedRefs,
    timelineImpactByPlacement: { replace_next: replaceImpact("replace_next"), replace_prev: replaceImpact("replace_prev"), insert_between: insertImpact },
    apiProviderConfigured, apiProviderLabel, apiProtocol, apiModelId, compatibilityByTarget,
    candidates: (nextShot.seamState?.seamContinuations ?? nextShot.performanceSheet?.seamContinuations ?? []).map(candidate => {
      const dir = candidate.dropDir;
      if (dir && isSessionSeamDrop(dir, { ...input, candidateId: candidate.id }, deps.projects)) {
        return { ...candidate, packDir: path.dirname(dir) };
      }
      return { ...candidate, packDir: null, dropDir: null };
    }),
  };
}
