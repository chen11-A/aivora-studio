import { deterministicDigestHex } from "./studio-truth";
import { resolveShotEffectiveZone, resolveUpstreamAdoptedTakeForShot, isKnownValue } from "./continuity-validator";
import { isSvgPlaceholderPath, resolveActiveVisualTake, resolveShotTrimWindow } from "./media-selection";
import type {
  LightState,
  SeamVisualReview,
  SeamVisualReviewStatus,
  UpstreamAdoptedTakeSnapshot,
} from "./types/continuity";
import type { Job, ProjectWorkspace, Shot } from "./types/domain";
import { ShotPerformanceSheetSchema, type ShotPerformanceSheet } from "./types/performance-sheet";

export type SeamRefCheck = {
  status: "sent" | "missing_required" | "untracked";
  label: string;
  detail: string;
  sentLabels: string[];
  missingLabels: string[];
};

export type SeamVersionCheck = {
  status: "aligned" | "stale_upstream" | "not_applicable";
  label: string;
  detail: string;
};

export type SeamPlanConflictCheck = {
  status: "consistent" | "conflict" | "no_plan";
  label: string;
  detail: string;
  conflicts: string[];
};

export type SeamContinuityAudit = {
  seamIndex: number;
  prevShotId: string;
  nextShotId: string;
  prevShotTitle: string;
  nextShotTitle: string;
  prevShotIndex: number;
  nextShotIndex: number;
  sameZone: boolean;
  refCheck: SeamRefCheck;
  versionCheck: SeamVersionCheck;
  planConflictCheck: SeamPlanConflictCheck;
  visualStatus: SeamVisualReviewStatus;
  visualLabel: string;
  visualInvalidated: boolean;
  visualNote: string;
  overallTone: "success" | "amber" | "danger";
};

export type EpisodeSeamContinuitySummary = {
  seams: SeamContinuityAudit[];
  totalSeams: number;
  pendingWatchCount: number;
  verifiedCount: number;
  issueCount: number;
  conflictCount: number;
  staleVersionCount: number;
  missingRefCount: number;
};

type ParsedJobRequestSnapshot = {
  sentReferenceItems: Array<{ assetId: string | null; role: string; label: string; mediaPath: string }>;
  upstreamAdoptedTake: UpstreamAdoptedTakeSnapshot | null;
};

export function formatTrimSig(trimInSec: number, trimOutSec: number): string {
  return `${trimInSec.toFixed(2)}-${trimOutSec.toFixed(2)}`;
}

function seamVisualDigest(workspace: ProjectWorkspace, prev: Shot, next: Shot): string {
  const shotKey = (shot: Shot) => {
    const take = resolveActiveVisualTake(shot, workspace.takes);
    const win = resolveShotTrimWindow(shot);
    return [shot.id, take?.id, take?.mediaSha256, win.trimInSec, win.trimOutSec, win.playbackRate,
      win.freezeTailSec, shot.reframe?.zoom ?? 1, shot.reframe?.panX ?? 0, shot.reframe?.panY ?? 0,
      shot.cameraMove, shot.colorGradePreset, shot.impactFx, shot.overlayCard ?? null];
  };
  const transition = prev.seamTransitionType ?? "cut";
  return deterministicDigestHex(JSON.stringify([
    workspace.project.aspectRatio, workspace.episodes.find((e) => e.id === prev.episodeId)?.colorGradePreset,
    shotKey(prev), shotKey(next), transition, transition === "cut" ? null : prev.seamTransitionSec ?? 0.4,
  ]));
}

export function hasUnresolvedSeamIssue(prev: Shot | undefined, next: Shot): boolean {
  const review = next.performanceSheet?.seamVisualReview;
  return Boolean(prev && review?.status === "issue" && review.prevShotId === prev.id);
}

export function buildSeamVisualReviewSheetPatch(
  nextShot: Shot,
  review: SeamVisualReview,
): ShotPerformanceSheet {
  const now = review.updatedAt ?? new Date().toISOString();
  if (nextShot.performanceSheet) {
    return ShotPerformanceSheetSchema.parse({
      ...nextShot.performanceSheet,
      seamVisualReview: { ...review, updatedAt: now },
      updatedAt: now,
    });
  }
  const dur = Math.max(0.5, Number(nextShot.durationSec || 3)).toFixed(1);
  return ShotPerformanceSheetSchema.parse({
    intent: nextShot.visualPrompt.trim().slice(0, 160) || nextShot.title || "镜头连戏复核",
    openingState: "",
    beats: [
      {
        order: 1,
        timeRange: `0.0-${dur}s`,
        action: nextShot.visualPrompt.trim().slice(0, 120) || nextShot.title || "接缝复核",
      },
    ],
    keepConstraints: [],
    endingState: "",
    seamVisualReview: { ...review, updatedAt: now },
    sourceMode: "offline_draft",
    providerSummary: "剪辑看片人工标记",
    dependencyDigest: "",
    updatedAt: now,
  });
}

export function buildSeamVisualReviewUpdate(
  workspace: ProjectWorkspace,
  audit: Pick<SeamContinuityAudit, "prevShotId" | "nextShotId">,
  status: SeamVisualReviewStatus,
): { shotId: string; performanceSheet: ShotPerformanceSheet } | null {
  const prevShot = workspace.shots.find((s) => s.id === audit.prevShotId);
  const nextShot = workspace.shots.find((s) => s.id === audit.nextShotId);
  if (!prevShot || !nextShot) return null;
  const prevTake = resolveActiveVisualTake(prevShot, workspace.takes);
  const nextTake = resolveActiveVisualTake(nextShot, workspace.takes);
  const prevWin = resolveShotTrimWindow(prevShot);
  const nextWin = resolveShotTrimWindow(nextShot);
  return {
    shotId: nextShot.id,
    performanceSheet: buildSeamVisualReviewSheetPatch(nextShot, {
      status,
      prevShotId: prevShot.id,
      prevTakeId: prevTake?.id ?? null,
      nextTakeId: nextTake?.id ?? null,
      prevTrimSig: formatTrimSig(prevWin.trimInSec, prevWin.trimOutSec),
      nextTrimSig: formatTrimSig(nextWin.trimInSec, nextWin.trimOutSec),
      visualDigest: seamVisualDigest(workspace, prevShot, nextShot),
      updatedAt: new Date().toISOString(),
    }),
  };
}

function parseJobRequestSnapshot(job: Job | undefined): ParsedJobRequestSnapshot | null {
  if (!job?.providerSnapshot) return null;
  try {
    const parsed = JSON.parse(job.providerSnapshot) as {
      requestSnapshot?: {
        sentReferenceItems?: Array<{ assetId: string | null; role: string; label: string; mediaPath: string }>;
        upstreamAdoptedTake?: UpstreamAdoptedTakeSnapshot | null;
      };
    };
    if (!parsed?.requestSnapshot) return null;
    return {
      sentReferenceItems: Array.isArray(parsed.requestSnapshot.sentReferenceItems)
        ? parsed.requestSnapshot.sentReferenceItems
        : [],
      upstreamAdoptedTake: parsed.requestSnapshot.upstreamAdoptedTake ?? null,
    };
  } catch {
    return null;
  }
}

function findRelevantJobForShot(workspace: ProjectWorkspace, shot: Shot, preferredKind?: "image" | "video" | "speech"): Job | null {
  const candidates = workspace.jobs
    .filter((j) => j.shotId === shot.id && (j.kind === "video" || j.kind === "image"))
    .sort((a, b) => {
      if (preferredKind) {
        const aMatch = a.kind === preferredKind ? 1 : 0;
        const bMatch = b.kind === preferredKind ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
      }
      return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0;
    });
  for (const job of candidates) {
    if (parseJobRequestSnapshot(job)) return job;
  }
  return null;
}

function evaluateRefCheck(
  workspace: ProjectWorkspace,
  nextShot: Shot,
  parsedSnap: ParsedJobRequestSnapshot | null,
): SeamRefCheck {
  if (!parsedSnap) {
    return {
      status: "untracked",
      label: "未记录发图快照",
      detail: "该镜暂无发图请求快照（外部回填或导入素材），请看片核对场景与道具参考",
      sentLabels: [],
      missingLabels: [],
    };
  }

  const assetById = new Map(workspace.assets.map((a) => [a.id, a]));
  const excludedLabels = new Set(
    (nextShot.performanceSheet?.continuityIn?.excludedZoneLabels ?? []).map((x) => x.trim()).filter(Boolean),
  );
  const firstFrameItem = parsedSnap.sentReferenceItems.find((it) => it.role === "first_frame");
  const anchoredImageJob = firstFrameItem
    ? workspace.jobs
        .filter((j) => j.shotId === nextShot.id && j.kind === "image")
        .sort((a, b) => {
          const aOk = a.status === "succeeded" ? 1 : 0;
          const bOk = b.status === "succeeded" ? 1 : 0;
          if (aOk !== bOk) return bOk - aOk;
          return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0;
        })
        .find((j) => Boolean(parseJobRequestSnapshot(j)))
    : undefined;
  const anchoredImageSnap = parseJobRequestSnapshot(anchoredImageJob);
  const sentItems = anchoredImageSnap
    ? [...parsedSnap.sentReferenceItems, ...anchoredImageSnap.sentReferenceItems]
    : parsedSnap.sentReferenceItems;
  const sentLabels = [...new Set(sentItems.map((it) => it.label).filter(Boolean))];
  const leakedLabels = sentLabels.filter((lbl) => excludedLabels.has(lbl));

  const expectedIds = new Set<string>();
  const sceneAssetId = nextShot.performanceSheet?.continuityIn?.sceneAssetId;
  if (sceneAssetId) expectedIds.add(sceneAssetId);
  for (const id of nextShot.requiredRefAssetIds ?? []) expectedIds.add(id);
  for (const id of [...(nextShot.characterAssetIds ?? []), ...(nextShot.propAssetIds ?? [])]) {
    const asset = assetById.get(id);
    if (asset?.mediaPath && !isSvgPlaceholderPath(asset.mediaPath)) {
      expectedIds.add(id);
    }
  }

  const missingLabels: string[] = [];
  for (const assetId of expectedIds) {
    const asset = assetById.get(assetId);
    if (!asset) continue;
    const isRequired = (nextShot.requiredRefAssetIds ?? []).includes(assetId) || assetId === sceneAssetId;
    if (!asset.mediaPath && !isRequired) continue;
    const found = sentItems.some((it) => it.assetId === assetId || (it.label && it.label === asset.name));
    if (!found) missingLabels.push(asset.name);
  }

  if (leakedLabels.length > 0 || missingLabels.length > 0) {
    const parts: string[] = [];
    if (missingLabels.length > 0) parts.push(`漏发参考：${missingLabels.join("、")}`);
    if (leakedLabels.length > 0) parts.push(`误带排除区域：${leakedLabels.join("、")}`);
    return {
      status: "missing_required",
      label: "参考图缺失或串区",
      detail: parts.join("；"),
      sentLabels,
      missingLabels,
    };
  }

  return {
    status: "sent",
    label: "参考图已发",
    detail: sentLabels.length > 0 ? `已随请求发送：${sentLabels.join("、")}` : "已记录请求快照（无待发参考图）",
    sentLabels,
    missingLabels: [],
  };
}

function evaluateVersionCheck(
  workspace: ProjectWorkspace,
  prevShot: Shot,
  nextShot: Shot,
  parsedSnap: ParsedJobRequestSnapshot | null,
): { versionCheck: SeamVersionCheck; sameZone: boolean } {
  const upstream = resolveUpstreamAdoptedTakeForShot(workspace, nextShot, false);
  const sameZone = upstream?.sameZone ?? false;
  if (!upstream) {
    return {
      sameZone,
      versionCheck: { status: "not_applicable", label: "无需对齐", detail: "无前置参考镜头" },
    };
  }

  const prevTake = resolveActiveVisualTake(prevShot, workspace.takes);
  const prevWin = resolveShotTrimWindow(prevShot);
  const snapUp = parsedSnap?.upstreamAdoptedTake ?? null;
  const snapStale = Boolean(
    snapUp &&
      snapUp.usedTailAnchor &&
      ((snapUp.takeId && snapUp.takeId !== (prevTake?.id ?? null)) ||
        Math.abs(snapUp.trimInSec - prevWin.trimInSec) > 0.05 ||
        Math.abs(snapUp.trimOutSec - prevWin.trimOutSec) > 0.05),
  );

  if (upstream.seamStatus === "needs_review" || snapStale) {
    return {
      sameZone,
      versionCheck: {
        status: "stale_upstream",
        label: "上游版本已过期",
        detail:
          upstream.seamNote ||
          `上一镜「${prevShot.title}」采用版本或裁切区间已更新，当前接缝需复核或重新接尾帧`,
      },
    };
  }

  if (upstream.seamStatus === "aligned" || (Boolean(snapUp?.usedTailAnchor) && !snapStale)) {
    return {
      sameZone,
      versionCheck: {
        status: "aligned",
        label: "上游版本对齐",
        detail: `已对接「${prevShot.title}」版本 v${upstream.takeVersion ?? snapUp?.takeVersion ?? "-"}（${upstream.trimInSec.toFixed(2)}–${upstream.trimOutSec.toFixed(2)}s）`,
      },
    };
  }

  return {
    sameZone,
    versionCheck: {
      status: "not_applicable",
      label: sameZone ? "同区未锚定尾帧" : "跨区域切镜",
      detail: sameZone
        ? `与「${prevShot.title}」同区域但未采用尾帧锚定`
        : "与上一镜分属不同空间区域，不沿用上镜尾帧",
    },
  };
}

function evaluatePlanConflictCheck(
  workspace: ProjectWorkspace,
  prevShot: Shot,
  nextShot: Shot,
): SeamPlanConflictCheck {
  const prevOut = prevShot.performanceSheet?.continuityOut ?? prevShot.performanceSheet?.continuityIn;
  const nextIn = nextShot.performanceSheet?.continuityIn;
  const changes = nextShot.performanceSheet?.allowedChanges ?? [];
  const prevZone = resolveShotEffectiveZone(workspace, prevShot, "out");
  const nextZone = resolveShotEffectiveZone(workspace, nextShot, "in");

  const hasPlan = Boolean(prevOut || nextIn || prevZone.zoneId || nextZone.zoneId);
  if (!hasPlan) {
    return {
      status: "no_plan",
      label: "未填连戏计划",
      detail: "旧工程或未填写场记开收镜字段",
      conflicts: [],
    };
  }

  const conflicts: string[] = [];
  const prevZoneKey = prevZone.zoneId || (prevZone.zoneLabel ? `label:${prevZone.zoneLabel}` : null);
  const nextZoneKey = nextZone.zoneId || (nextZone.zoneLabel ? `label:${nextZone.zoneLabel}` : null);
  const hasZoneJustification = changes.some((c) => c.kind === "zone_change");
  const nextSceneObj = workspace.scenes.find((s) => s.id === nextShot.sceneId);
  const crossSceneReason = prevShot.sceneId !== nextShot.sceneId && Boolean(nextSceneObj?.locationZoneLabel || nextSceneObj?.locationZoneId);
  if (
    prevZoneKey &&
    nextZoneKey &&
    prevZoneKey !== nextZoneKey &&
    prevShot.sceneId === nextShot.sceneId &&
    !hasZoneJustification
  ) {
    conflicts.push(
      `空间从「${prevZone.zoneLabel || prevZoneKey}」变为「${nextZone.zoneLabel || nextZoneKey}」但未声明换场依据`,
    );
  } else if (
    !crossSceneReason &&
    prevZone.zoneLabel &&
    nextZone.excludedZoneLabels.includes(prevZone.zoneLabel) &&
    !hasZoneJustification
  ) {
    conflicts.push(`前镜「${prevZone.zoneLabel}」在本镜排除清单内但未声明换场`);
  }

  const knownLight = (s: LightState) => s !== "unknown";
  for (const nl of nextIn?.lights ?? []) {
    const pl = prevOut?.lights?.find((l) => l.fixture === nl.fixture);
    if (pl && knownLight(pl.state) && knownLight(nl.state) && pl.state !== nl.state) {
      const justified = changes.some(
        (c) => c.kind === "light_change" && (!c.fixture || c.fixture === nl.fixture),
      );
      if (!justified) {
        conflicts.push(`「${nl.fixture}」计划从 ${pl.state} 变为 ${nl.state}，缺少剧情依据`);
      }
    }
  }

  for (const np of nextIn?.propHolders ?? []) {
    const pp = prevOut?.propHolders?.find((p) => p.propName === np.propName);
    if (pp && isKnownValue(pp.holder) && isKnownValue(np.holder) && pp.holder !== np.holder) {
      const justified = changes.some(
        (c) => c.kind === "prop_transfer" && (!c.propName || c.propName === np.propName),
      );
      if (!justified) {
        conflicts.push(`道具「${np.propName}」持有人从「${pp.holder}」跳变为「${np.holder}」，未声明交接`);
      }
    }
  }

  if (conflicts.length > 0) {
    return {
      status: "conflict",
      label: "收镜与开场计划冲突",
      detail: conflicts.join("；"),
      conflicts,
    };
  }
  return {
    status: "consistent",
    label: "收镜与开场计划一致",
    detail: "区域、灯光与道具交接计划吻合",
    conflicts: [],
  };
}

export function auditShotSeamContinuity(
  workspace: ProjectWorkspace,
  prevShot: Shot,
  nextShot: Shot,
  seamIndex: number,
  prevShotIndex: number,
): SeamContinuityAudit {
  const nextTake = resolveActiveVisualTake(nextShot, workspace.takes);
  const job = findRelevantJobForShot(workspace, nextShot, nextTake?.kind);
  const parsedSnap = parseJobRequestSnapshot(job ?? undefined);

  const refCheck = evaluateRefCheck(workspace, nextShot, parsedSnap);
  const { versionCheck, sameZone } = evaluateVersionCheck(workspace, prevShot, nextShot, parsedSnap);
  const planConflictCheck = evaluatePlanConflictCheck(workspace, prevShot, nextShot);

  const review = nextShot.performanceSheet?.seamVisualReview ?? null;
  const reviewMatchesCurrent = Boolean(review?.visualDigest && review.prevShotId === prevShot.id &&
    review.visualDigest === seamVisualDigest(workspace, prevShot, nextShot));
  const unresolvedIssue = hasUnresolvedSeamIssue(prevShot, nextShot);
  const visualStatus: SeamVisualReviewStatus = unresolvedIssue ? "issue" : reviewMatchesCurrent ? review!.status : "pending_watch";
  const visualInvalidated = Boolean(review && review.status !== "pending_watch" && !reviewMatchesCurrent);
  const visualLabel =
    visualStatus === "verified" ? "已看片通过" : visualStatus === "issue" ? "画面穿帮待修" : "待看片";

  const hasDanger =
    visualStatus === "issue" ||
    refCheck.status === "missing_required" ||
    planConflictCheck.status === "conflict";
  const overallTone: SeamContinuityAudit["overallTone"] = hasDanger
    ? "danger"
    : visualStatus === "pending_watch" || versionCheck.status === "stale_upstream"
      ? "amber"
      : "success";

  return {
    seamIndex,
    prevShotId: prevShot.id,
    nextShotId: nextShot.id,
    prevShotTitle: prevShot.title,
    nextShotTitle: nextShot.title,
    prevShotIndex,
    nextShotIndex: prevShotIndex + 1,
    sameZone,
    refCheck,
    versionCheck,
    planConflictCheck,
    visualStatus,
    visualLabel,
    visualInvalidated,
    visualNote: reviewMatchesCurrent || unresolvedIssue ? (review?.note ?? "") : "",
    overallTone,
  };
}

export function auditEpisodeSeamsContinuity(
  workspace: ProjectWorkspace,
  episodeId: string,
): EpisodeSeamContinuitySummary {
  const shots = workspace.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const seams: SeamContinuityAudit[] = [];
  for (let i = 0; i + 1 < shots.length; i += 1) {
    seams.push(auditShotSeamContinuity(workspace, shots[i]!, shots[i + 1]!, i, i + 1));
  }
  return {
    seams,
    totalSeams: seams.length,
    pendingWatchCount: seams.filter((s) => s.visualStatus === "pending_watch").length,
    verifiedCount: seams.filter((s) => s.visualStatus === "verified").length,
    issueCount: seams.filter((s) => s.visualStatus === "issue").length,
    conflictCount: seams.filter((s) => s.planConflictCheck.status === "conflict").length,
    staleVersionCount: seams.filter((s) => s.versionCheck.status === "stale_upstream").length,
    missingRefCount: seams.filter((s) => s.refCheck.status === "missing_required").length,
  };
}
