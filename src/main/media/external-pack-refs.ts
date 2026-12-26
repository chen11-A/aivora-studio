import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { resolveEffectiveVariantChain } from "../../shared/asset-variant-tree";
import { compileConcreteContinuityDirectives } from "../../shared/continuity-directives";
import { isSvgPlaceholderPath } from "../../shared/media-selection";
import { compileSpatialBlockingPromptLine } from "../../shared/spatial-camera-axis";
import type { Asset, ProjectWorkspace, Shot } from "../../shared/types/domain";
import { resolveConfinedMediaPath } from "./media-protocol";

export type ExternalPackShotRefBundle = {
  slotHints: string[];
  copiedCount: number;
};

function sanitizeRefName(raw: string, fallback: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, 28);
  return cleaned || fallback;
}

function kindPrefix(kind: Asset["kind"]): string {
  if (kind === "character") return "角色";
  if (kind === "scene") return "场景";
  if (kind === "prop") return "道具";
  return "资产";
}

function resolveAssetMediaForShot(asset: Asset, shot: Shot): { mediaPath: string | null; labelSuffix: string } {
  const variantId = shot.assetVariantMap?.[asset.id];
  if (variantId && asset.variants?.length) {
    const chain = resolveEffectiveVariantChain(asset, variantId);
    if (chain?.effectiveMediaPath && !isSvgPlaceholderPath(chain.effectiveMediaPath)) {
      const suffix = chain.inheritedMediaFromLabel
        ? `_${chain.combinedLabel}（沿用${chain.inheritedMediaFromLabel}）`
        : `_${chain.combinedLabel}`;
      return { mediaPath: chain.effectiveMediaPath, labelSuffix: suffix };
    }
  }
  return { mediaPath: asset.mediaPath, labelSuffix: "" };
}

/**
 * Copies locked character/scene/prop reference raster images used by exported shots into
 * `<packOutputDir>/参考资产/` (deduplicated) and builds per-shot `@图像N` drag-in slot hints
 * for Google Flow Ingredients / 即梦 / 可灵 web workflows.
 */
export function prepareExternalPackRefAssets(input: {
  workspace: ProjectWorkspace;
  projectDir: string;
  packOutputDir: string;
}): {
  resolveForShot: (shot: Shot, firstFrameRelNote: string | null) => ExternalPackShotRefBundle;
  totalCopiedRefs: () => number;
} {
  const refsDir = path.join(input.packOutputDir, "参考资产");
  rmSync(refsDir, { recursive: true, force: true });
  const assetById = new Map(input.workspace.assets.map((a) => [a.id, a]));
  const sceneById = new Map(input.workspace.scenes.map((s) => [s.id, s]));
  const copiedByKey = new Map<string, string>(); // `${assetId}:${mediaPath}` -> rel path
  const usedFileNames = new Set<string>();

  const copyOnce = (asset: Asset, shot: Shot): { relPath: string; displayLabel: string } | null => {
    const { mediaPath, labelSuffix } = resolveAssetMediaForShot(asset, shot);
    if (!mediaPath || isSvgPlaceholderPath(mediaPath)) return null;
    const srcAbs = resolveConfinedMediaPath(input.projectDir, mediaPath);
    if (!srcAbs || !existsSync(srcAbs)) return null;
    const key = `${asset.id}:${mediaPath}`;
    const displayLabel = `${kindPrefix(asset.kind)}「${asset.name}${labelSuffix ? `·${labelSuffix.slice(1)}` : ""}」`;
    const cached = copiedByKey.get(key);
    if (cached) return { relPath: cached, displayLabel };

    mkdirSync(refsDir, { recursive: true });
    const ext = path.extname(srcAbs).toLowerCase() || ".png";
    const base = `${kindPrefix(asset.kind)}_${sanitizeRefName(asset.name + labelSuffix, asset.id.slice(-6))}`;
    let fileName = `${base}${ext}`;
    let seq = 2;
    while (usedFileNames.has(fileName.toLowerCase())) {
      fileName = `${base}_${seq}${ext}`;
      seq += 1;
    }
    usedFileNames.add(fileName.toLowerCase());
    copyFileSync(srcAbs, path.join(refsDir, fileName));
    const relPath = `参考资产/${fileName}`;
    copiedByKey.set(key, relPath);
    return { relPath, displayLabel };
  };

  return {
    resolveForShot(shot, firstFrameRelNote) {
      const slotHints: string[] = [];
      let slot = 1;
      if (firstFrameRelNote) {
        slotHints.push(`@图像${slot}=本镜首帧（${firstFrameRelNote}）`);
        slot += 1;
      }
      const seenAssetIds = new Set<string>();
      const orderedIds: string[] = [];
      for (const id of shot.characterAssetIds) {
        if (!seenAssetIds.has(id)) { seenAssetIds.add(id); orderedIds.push(id); }
      }
      const sc = sceneById.get(shot.sceneId);
      if (sc?.locationAssetId && !seenAssetIds.has(sc.locationAssetId)) {
        seenAssetIds.add(sc.locationAssetId);
        orderedIds.push(sc.locationAssetId);
      }
      for (const id of shot.propAssetIds ?? []) {
        if (!seenAssetIds.has(id)) { seenAssetIds.add(id); orderedIds.push(id); }
      }

      let copiedCount = 0;
      for (const id of orderedIds) {
        const asset = assetById.get(id);
        if (!asset || !asset.lockedRef) continue;
        const copied = copyOnce(asset, shot);
        if (copied) {
          slotHints.push(`@图像${slot}=${copied.displayLabel}（${copied.relPath}）`);
          slot += 1;
          copiedCount += 1;
        }
      }
      return { slotHints, copiedCount };
    },
    totalCopiedRefs: () => copiedByKey.size,
  };
}

/**
 * Enriches Chinese web prompts (即梦 / 可灵) with continuity directives, 3D spatial blocking,
 * asset slot hints, and post-dubbing mouth-sync constraints for parity with the Flow prompt.
 */
export function enrichChineseExternalPrompt(
  workspace: ProjectWorkspace,
  shot: Shot,
  prevShot: Shot | null,
  basePrompt: string,
  slotHints: string[],
): string {
  const extras: string[] = [];
  if (slotHints.length > 1) {
    extras.push(`[参考素材槽位] ${slotHints.join("；")}`);
  }
  const spatialLine = shot.spatialBlocking ? compileSpatialBlockingPromptLine(shot.spatialBlocking) : "";
  if (spatialLine && !basePrompt.includes(spatialLine)) {
    extras.push(`[空间机位] ${spatialLine}`);
  }
  const continuityDirectives = compileConcreteContinuityDirectives(workspace, shot, prevShot, "video")
    .filter((line) => line.trim() && !basePrompt.includes(line));
  if (continuityDirectives.length > 0) {
    extras.push(`[连戏与场记] ${continuityDirectives.join("；")}`);
  }
  const isPostDub = shot.audioMode === "tts_dub" || shot.audioMode === "ambient_plus_vo";
  if (isPostDub && shot.dialogue.trim() && !/闭嘴|口型/.test(basePrompt)) {
    extras.push("[声画约束] 本镜后期独立配音，请勿让画面人物额外乱张嘴念白");
  }
  if (shot.visibleTextConstraint?.trim() && !basePrompt.includes(shot.visibleTextConstraint.trim())) {
    extras.push(`[画面文字护栏] ${shot.visibleTextConstraint.trim()}（保持字形稳定不乱码）`);
  }
  return extras.length > 0 ? `${basePrompt}\n${extras.join("\n")}` : basePrompt;
}
