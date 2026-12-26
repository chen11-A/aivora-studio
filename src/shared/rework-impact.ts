import { collectDescendantVariantIds } from "./asset-variant-tree";
import { resolveShotSeamState } from "./shot-seam-helpers";
import { computeEpisodeExportSnapshotDigest } from "./studio-truth";
import type { Asset, ProjectWorkspace, Shot } from "./types/domain";

export type ReworkImpactItem = {
  shot: Shot;
  episodeId: string;
  episodeTitle: string;
  effect: "direct" | "review" | "keep_frozen" | "unknown";
  viaShotIds: string[];
  reasons: string[];
  evidenceRef: string;
};

export type ShotReworkImpact = {
  targetShot: Shot;
  episodeId: string;
  episodeTitle: string;
  targetEpisodeFrozen: boolean;
  direct: ReworkImpactItem[];
  review: ReworkImpactItem[];
  keepFrozen: ReworkImpactItem[];
  episodeNotes: string[];
  untouchedCount: number;
};

export type AssetReworkImpact = {
  asset: Asset;
  variantId: string | null;
  direct: ReworkImpactItem[];
  review: ReworkImpactItem[];
  keepFrozen: ReworkImpactItem[];
  unknown: ReworkImpactItem[];
  untouchedCount: number;
};

/**
 * Returns true when an episode has a current human sign-off digest or a matching formal delivery
 * record, meaning it should be treated as frozen/protected during cross-episode or local rework.
 */
export function isEpisodeFrozen(workspace: ProjectWorkspace, episodeId: string): boolean {
  if (!workspace.signedOffEpisodeDigests?.[episodeId] &&
      !workspace.deliveryRecords?.some(r => r.episodeId === episodeId && r.exportMode === "formal" && r.status === "published")) {
    return false;
  }
  const digest = computeEpisodeExportSnapshotDigest(workspace, episodeId);
  if (workspace.signedOffEpisodeDigests?.[episodeId] === digest) return true;
  return Boolean(
    workspace.deliveryRecords?.some(
      (r) =>
        r.episodeId === episodeId &&
        r.exportMode === "formal" &&
        r.status === "published" &&
        r.snapshotDigest === digest,
    ),
  );
}

/**
 * BFS over reverse `seamState.upstreamSeam.sourceShotId` pointers with cycle guard & deduplication.
 * Maps each transitively dependent downstream shot ID to its provenance chain of shot IDs.
 */
export function collectTransitiveDownstreamSeams(
  workspace: ProjectWorkspace,
  seedShotIds: Iterable<string>,
): Map<string, string[]> {
  const downstreamBySource = new Map<string, Shot[]>();
  for (const shot of workspace.shots) {
    const srcId = resolveShotSeamState(shot)?.upstreamSeam?.sourceShotId;
    if (!srcId) continue;
    const list = downstreamBySource.get(srcId) ?? [];
    list.push(shot);
    downstreamBySource.set(srcId, list);
  }

  const visited = new Set<string>();
  const queue: Array<{ id: string; via: string[] }> = [];
  for (const seed of seedShotIds) {
    if (!visited.has(seed)) {
      visited.add(seed);
      queue.push({ id: seed, via: [seed] });
    }
  }

  const result = new Map<string, string[]>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of downstreamBySource.get(current.id) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      result.set(child.id, current.via);
      queue.push({ id: child.id, via: [...current.via, child.id] });
    }
  }
  return result;
}

/**
 * Ticket B2: Read-only surgical impact preview for reworking a single shot.
 * Guarantees cycle-safe deduplication, explicit downstream seam tracing, frozen-episode protection,
 * and honest accounting of untouched shots.
 */
export function analyzeShotReworkImpact(
  workspace: ProjectWorkspace,
  shotId: string,
): ShotReworkImpact | null {
  const targetShot = workspace.shots.find((s) => s.id === shotId);
  if (!targetShot) return null;

  const epTitleById = new Map(workspace.episodes.map((e) => [e.id, e.title]));
  const frozenByEp = new Map(workspace.episodes.map((e) => [e.id, isEpisodeFrozen(workspace, e.id)]));
  const episodeId = targetShot.episodeId;
  const episodeTitle = epTitleById.get(episodeId) ?? "当前分集";
  const targetEpisodeFrozen = frozenByEp.get(episodeId) ?? false;

  const epShots = workspace.shots
    .filter((s) => s.episodeId === episodeId)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const targetIdx = epShots.findIndex((s) => s.id === shotId);
  const downstream = collectTransitiveDownstreamSeams(workspace, [shotId]);

  const direct: ReworkImpactItem[] = [
    {
      shot: targetShot,
      episodeId,
      episodeTitle,
      effect: "direct",
      viaShotIds: [],
      reasons: ["本次局部返工目标镜头（新结果仅进候选，不自动覆盖已采用定稿）"],
      evidenceRef: `shot:${targetShot.id}`,
    },
  ];
  const review: ReworkImpactItem[] = [];
  const keepFrozen: ReworkImpactItem[] = [];
  const classifiedIds = new Set<string>([shotId]);

  // Downstream seam-dependent shots (e.g., tail-frame handoff chain)
  for (const [depId, via] of downstream.entries()) {
    const depShot = workspace.shots.find((s) => s.id === depId);
    if (!depShot || classifiedIds.has(depId)) continue;
    classifiedIds.add(depId);
    const depFrozen = (frozenByEp.get(depShot.episodeId) ?? false) && depShot.episodeId !== episodeId;
    const isProtected = depFrozen || Boolean(depShot.locked);
    const item: ReworkImpactItem = {
      shot: depShot,
      episodeId: depShot.episodeId,
      episodeTitle: epTitleById.get(depShot.episodeId) ?? "未知分集",
      effect: isProtected ? "keep_frozen" : "direct",
      viaShotIds: via,
      reasons: [
        depShot.locked
          ? "已单镜锁定保护，保持原样不自动改动"
          : depFrozen
            ? "所属分集已正式签核冻结，保持原样不自动改动"
            : "首帧/接缝链直接承接目标镜末帧，换画后建议一并核对或重做候选",
      ],
      evidenceRef: `seam:${via.join("->")}->${depShot.id}`,
    };
    if (item.effect === "keep_frozen") keepFrozen.push(item);
    else direct.push(item);
  }

  // Immediate neighbor cut-seam review (previous and next shot in episode)
  const prevShot = targetIdx > 0 ? epShots[targetIdx - 1] : null;
  if (prevShot && !classifiedIds.has(prevShot.id)) {
    const prevReasons: string[] = [];
    if (prevShot.seamTransitionType && prevShot.seamTransitionType !== "cut") {
      prevReasons.push(`与本镜存在「${prevShot.seamTransitionType}」转场接缝`);
    }
    if (targetShot.audioJcutSec && targetShot.audioJcutSec !== 0) {
      prevReasons.push("本镜存在 J/L-Cut 跨镜音画错峰");
    }
    if (prevReasons.length > 0) {
      classifiedIds.add(prevShot.id);
      review.push({
        shot: prevShot,
        episodeId,
        episodeTitle,
        effect: "review",
        viaShotIds: [shotId],
        reasons: prevReasons,
        evidenceRef: `cut:${prevShot.id}->${shotId}`,
      });
    }
  }

  const nextShot = targetIdx >= 0 && targetIdx + 1 < epShots.length ? epShots[targetIdx + 1] : null;
  if (nextShot && !classifiedIds.has(nextShot.id)) {
    const nextReasons: string[] = [];
    if (targetShot.seamTransitionType && targetShot.seamTransitionType !== "cut") {
      nextReasons.push(`承接本镜「${targetShot.seamTransitionType}」转场接缝`);
    }
    if (nextShot.sceneId === targetShot.sceneId) {
      nextReasons.push("同场次下一镜，采用新候选后建议顺带看接缝 ±1s 确认连戏");
    }
    if (nextReasons.length > 0) {
      classifiedIds.add(nextShot.id);
      review.push({
        shot: nextShot,
        episodeId,
        episodeTitle,
        effect: "review",
        viaShotIds: [shotId],
        reasons: nextReasons,
        evidenceRef: `cut:${shotId}->${nextShot.id}`,
      });
    }
  }

  const episodeNotes: string[] = [];
  if (targetEpisodeFrozen) {
    episodeNotes.push("当前分集已有正式审片签核；仅生成候选不会破坏签核，正式采用新版本后需重新签核。");
  }
  if (targetShot.preservedNativeAudio) {
    episodeNotes.push("本镜已开启「留原声换画」，局部返工期间原声轨受保护不被覆盖。");
  }
  const ep = workspace.episodes.find((e) => e.id === episodeId);
  if (ep?.subtitleCues && ep.subtitleCues.length > 0) {
    episodeNotes.push(`本集挂载 ${ep.subtitleCues.length} 条整集 SRT 字幕；若新候选改变有效时长，采用后需复核字幕时钟。`);
  }

  const untouchedCount = epShots.filter((s) => !classifiedIds.has(s.id)).length;
  return {
    targetShot,
    episodeId,
    episodeTitle,
    targetEpisodeFrozen,
    direct,
    review,
    keepFrozen,
    episodeNotes,
    untouchedCount,
  };
}

/**
 * Ticket B2 + T03: Read-only impact analysis for changing an asset or costume variant.
 * Strictly separates editable direct hits, review hits, signed-off frozen episodes (`keepFrozen`),
 * and same-name-different-ID or text-only mentions (`unknown`) — zero silent cross-ID overwrites.
 */
export function analyzeAssetReworkImpact(
  workspace: ProjectWorkspace,
  assetId: string,
  variantId: string | null = null,
): AssetReworkImpact | null {
  const asset = workspace.assets.find((a) => a.id === assetId);
  if (!asset) return null;

  const variant = variantId ? asset.variants?.find((v) => v.id === variantId) ?? null : null;
  const descendantIds = variantId ? collectDescendantVariantIds(asset, variantId) : new Set<string>();
  const epTitleById = new Map(workspace.episodes.map((e) => [e.id, e.title]));
  const sceneById = new Map(workspace.scenes.map((sc) => [sc.id, sc]));
  const frozenByEp = new Map(workspace.episodes.map((e) => [e.id, isEpisodeFrozen(workspace, e.id)]));

  const direct: ReworkImpactItem[] = [];
  const review: ReworkImpactItem[] = [];
  const keepFrozen: ReworkImpactItem[] = [];
  const unknown: ReworkImpactItem[] = [];

  const directEditableSeedIds: string[] = [];
  const seen = new Set<string>();

  for (const shot of workspace.shots) {
    const epFrozen = (frozenByEp.get(shot.episodeId) ?? false) || Boolean(shot.locked);
    const frozenReason = shot.locked ? "该镜头已单镜锁定保护，保持原版本不动（零写入）" : "该分集已正式签核/交付冻结，保持原版本不动（零写入）";
    const epTitle = epTitleById.get(shot.episodeId) ?? "未知分集";
    const boundVariantId = shot.assetVariantMap?.[asset.id] ?? null;
    const directAssetRef =
      shot.characterAssetIds.includes(asset.id) ||
      (shot.propAssetIds ?? []).includes(asset.id) ||
      shot.requiredRefAssetIds?.includes(asset.id) ||
      sceneById.get(shot.sceneId)?.sceneReferenceAssetIds?.includes(asset.id) ||
      sceneById.get(shot.sceneId)?.locationAssetId === asset.id;

    const isDirectHit = variantId ? boundVariantId === variantId : directAssetRef;
    if (isDirectHit) {
      seen.add(shot.id);
      if (epFrozen) {
        keepFrozen.push({
          shot,
          episodeId: shot.episodeId,
          episodeTitle: epTitle,
          effect: "keep_frozen",
          viaShotIds: [],
          reasons: [frozenReason],
          evidenceRef: `frozen:${shot.episodeId}:${shot.id}`,
        });
      } else {
        directEditableSeedIds.push(shot.id);
        direct.push({
          shot,
          episodeId: shot.episodeId,
          episodeTitle: epTitle,
          effect: "direct",
          viaShotIds: [],
          reasons: [variant ? `镜头明确绑定造型「${variant.label}」` : `镜头明确引用「${asset.name}」`],
          evidenceRef: `asset:${asset.id}${variantId ? `:${variantId}` : ""}->${shot.id}`,
        });
      }
      continue;
    }

    if (variantId && boundVariantId && descendantIds.has(boundVariantId)) {
      seen.add(shot.id);
      const childVar = asset.variants?.find((v) => v.id === boundVariantId);
      if (epFrozen) {
        keepFrozen.push({
          shot,
          episodeId: shot.episodeId,
          episodeTitle: epTitle,
          effect: "keep_frozen",
          viaShotIds: [],
          reasons: [shot.locked ? `绑定衍生子状态「${childVar?.label ?? boundVariantId}」但该镜头已锁定，保持原样` : `绑定衍生子状态「${childVar?.label ?? boundVariantId}」但分集已冻结，保持原样`],
          evidenceRef: `frozen-child-variant:${asset.id}:${boundVariantId}->${shot.id}`,
        });
      } else {
        review.push({
          shot,
          episodeId: shot.episodeId,
          episodeTitle: epTitle,
          effect: "review",
          viaShotIds: [],
          reasons: [`绑定了继承自「${variant?.label ?? variantId}」的衍生子状态「${childVar?.label ?? boundVariantId}」，父造型修改后建议复核`],
          evidenceRef: `child-variant:${asset.id}:${boundVariantId}->${shot.id}`,
        });
      }
      continue;
    }

    if (variantId && directAssetRef && !boundVariantId) {
      seen.add(shot.id);
      if (epFrozen) {
        keepFrozen.push({
          shot,
          episodeId: shot.episodeId,
          episodeTitle: epTitle,
          effect: "keep_frozen",
          viaShotIds: [],
          reasons: [shot.locked ? "引用角色但该镜头已单镜锁定，保持原样" : "引用角色但所属分集已签核冻结，保持原样"],
          evidenceRef: `frozen:${shot.episodeId}:${shot.id}`,
        });
      } else {
        review.push({
          shot,
          episodeId: shot.episodeId,
          episodeTitle: epTitle,
          effect: "review",
          viaShotIds: [],
          reasons: ["引用该资产但未显式指定造型版本，需人工核对是否跟随新造型"],
          evidenceRef: `asset-unpinned:${asset.id}->${shot.id}`,
        });
      }
    }
  }

  // Transitive downstream seams from editable direct hits
  const downstream = collectTransitiveDownstreamSeams(workspace, directEditableSeedIds);
  for (const [depId, via] of downstream.entries()) {
    if (seen.has(depId)) continue;
    const depShot = workspace.shots.find((s) => s.id === depId);
    if (!depShot) continue;
    seen.add(depId);
    const epFrozen = (frozenByEp.get(depShot.episodeId) ?? false) || Boolean(depShot.locked);
    const epTitle = epTitleById.get(depShot.episodeId) ?? "未知分集";
    if (epFrozen) {
      keepFrozen.push({
        shot: depShot,
        episodeId: depShot.episodeId,
        episodeTitle: epTitle,
        effect: "keep_frozen",
        viaShotIds: via,
        reasons: [depShot.locked ? "下游接缝依赖，但该镜头已单镜锁定，保持原样" : "下游接缝依赖，但所属分集已签核冻结，保持原样"],
        evidenceRef: `frozen-seam:${via.join("->")}->${depShot.id}`,
      });
    } else {
      review.push({
        shot: depShot,
        episodeId: depShot.episodeId,
        episodeTitle: epTitle,
        effect: "review",
        viaShotIds: via,
        reasons: ["首帧/接缝依赖受影响上游镜头，建议复核连戏"],
        evidenceRef: `seam:${via.join("->")}->${depShot.id}`,
      });
    }
  }

  // Remaining shots: check text-only mention (unknown/manual check), never conflate different-ID same-name assets
  let untouchedCount = 0;
  for (const shot of workspace.shots) {
    if (seen.has(shot.id)) continue;
    const turns = shot.dialogueTurns ?? [];
    const text = [shot.visualPrompt, shot.dialogue, shot.subtitle, shot.speaker,
      ...turns.flatMap(t => [t.speaker, t.text]), ...(shot.dialogueCues ?? []).map(c => c.text)].join(" ");
    const voiceOnly = shot.speakerAssetId === asset.id || turns.some(t => t.speakerAssetId === asset.id);
    const mentionsName = Boolean(asset.name && text.includes(asset.name));
    const mentionsVariant = Boolean(variant?.label && text.includes(variant.label));
    if (mentionsName || mentionsVariant || voiceOnly) {
      const hasOtherSameNameId = [...shot.characterAssetIds, ...(shot.propAssetIds ?? []),
        ...(shot.requiredRefAssetIds ?? []), ...turns.map(t => t.speakerAssetId)].some((id) => {
        if (id === asset.id) return false;
        const other = workspace.assets.find((a) => a.id === id);
        return other?.name.trim().toLowerCase() === asset.name.trim().toLowerCase();
      });
      const frozen = shot.locked || frozenByEp.get(shot.episodeId);
      const bucket = frozen ? keepFrozen : unknown;
      bucket.push({
        shot,
        episodeId: shot.episodeId,
        episodeTitle: epTitleById.get(shot.episodeId) ?? "未知分集",
        effect: frozen ? "keep_frozen" : "unknown",
        viaShotIds: [],
        reasons: [
          hasOtherSameNameId
            ? "绑定的是同名但不同 ID 的另一资产，不纳入本次修改（请核对是否同名资产）"
            : voiceOnly ? "声线或逐句说话人关联，可能是画外音，不能据此更换造型"
            : "画面描述、逐句对白或字幕中提及，未确定具体造型，需人工核对画面",
        ],
        evidenceRef: `text:${asset.id}->${shot.id}`,
      });
    } else {
      untouchedCount += 1;
    }
  }

  return { asset, variantId, direct, review, keepFrozen, unknown, untouchedCount };
}
