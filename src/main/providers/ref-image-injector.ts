import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveEffectiveVariantChain } from "../../shared/asset-variant-tree";
import { resolveShotEffectiveZone } from "../../shared/continuity-validator";
import {
  isZoneAssetExcluded,
  resolveSceneLightingNotes,
  resolveShotSceneAsset,
} from "../../shared/prompt-compiler";
import type { Asset, ProjectWorkspace, Shot } from "../../shared/types/domain";
import type {
  InjectedRefSummary,
  LockedReferenceMediaItem,
  MissingRequiredRefSummary,
} from "../../shared/types/jobs";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { resolveConfinedMediaPath } from "../media/media-protocol";
import { buildSceneSpatialAnchorPrompt } from "./cinematic-prompt-builder";
import { detectRasterImageMime, detectRasterImageMimeFromFile } from "./model-registry";

export type PreparedPromptWithRefs = {
  finalPrompt: string;
  injectedRefs: InjectedRefSummary[];
  missingRequiredRefs: MissingRequiredRefSummary[];
  orderedReferenceItems: LockedReferenceMediaItem[];
  primaryReferenceImageBase64: string | null;
  primaryReferenceImagePath: string | null;
  primaryReferenceMediaPath: string | null;
  primaryReferenceMediaSha256: string | null;
};

const MAX_DIRECT_REF_BYTES = 4 * 1024 * 1024;

/**
 * Ensures reference images sent to Kling / Seedance / OpenAI / ComfyUI stay under `maxBytes` (default 4MB).
 * Verifies actual magic-byte MIME instead of trusting file extension or hardcoding `image/png`.
 */
export async function prepareReferenceImageForUpload(
  absPath: string | null | undefined,
  maxBytes = MAX_DIRECT_REF_BYTES,
): Promise<{ base64: string; mime: "image/png" | "image/jpeg" | "image/webp"; compressed: boolean } | null> {
  if (!absPath || !existsSync(absPath)) return null;
  const raw = readFileSync(absPath);
  const detected = detectRasterImageMime(raw);
  if (!detected) {
    throw new Error(`参考图「${path.basename(absPath)}」不是有效的 PNG/JPEG/WebP 栅格图像，已拦截上传。`);
  }

  const size = statSync(absPath).size;
  if (size <= maxBytes) {
    return {
      base64: raw.toString("base64"),
      mime: detected.mime,
      compressed: false,
    };
  }
  const ff = await probeFfmpegStatus();
  if (ff.available && ff.ffmpegPath) {
    const tmpOut = path.join(tmpdir(), `aivora-ref-${randomUUID().slice(0, 8)}.jpg`);
    try {
      await runMediaBinary(
        ff.ffmpegPath,
        [
          "-hide_banner", "-nostdin", "-y",
          "-i", absPath,
          "-vf", "scale='min(2048,iw)':'min(2048,ih)':force_original_aspect_ratio=decrease",
          "-q:v", "3",
          tmpOut,
        ],
        { timeoutMs: 25_000 },
      );
      if (existsSync(tmpOut)) {
        const compressedBuf = readFileSync(tmpOut);
        unlinkSync(tmpOut);
        return {
          base64: compressedBuf.toString("base64"),
          mime: "image/jpeg",
          compressed: true,
        };
      }
    } catch {
      try {
        if (existsSync(tmpOut)) unlinkSync(tmpOut);
      } catch {
        // ignore temp cleanup failure
      }
    }
  }
  return {
    base64: raw.toString("base64"),
    mime: detected.mime,
    compressed: false,
  };
}

/**
 * F03: Strictly grounded reference selection with ZERO global fallback and ZERO dialogue/text scraping.
 * Selects ONLY:
 * 1. Explicitly visible on-screen characters (`shot.characterAssetIds`) that are `lockedRef === true`
 * 2. Confirmed scene location (`scene.locationAssetId`) that is `lockedRef === true`
 * 3. Explicitly visible props (`shot.propAssetIds`) that are `lockedRef === true`
 * Never attaches actors/locations merely mentioned in dialogue, off-screen speakers, exited characters,
 * or same-name unrelated locations.
 */
export function selectGroundedLockedAssets(workspace: ProjectWorkspace, shot: Shot, edge: "in" | "out"): Asset[] {
  const assetById = new Map(workspace.assets.map((a) => [a.id, a]));
  const selected: Asset[] = [];
  const seen = new Set<string>();

  const pushIfLocked = (id: string | null | undefined, expectedKind: "character" | "scene" | "prop") => {
    if (!id || seen.has(id)) return;
    const asset = assetById.get(id);
    if (!asset || asset.kind !== expectedKind || !asset.lockedRef) return;
    seen.add(id);
    selected.push(asset);
  };

  for (const charId of shot.characterAssetIds) {
    pushIfLocked(charId, "character");
  }

  const scene = workspace.scenes.find((s) => s.id === shot.sceneId);
  const zone = resolveShotEffectiveZone(workspace, shot, edge);
  const primarySceneAsset = resolveShotSceneAsset(workspace, shot, edge);
  if (primarySceneAsset && !isZoneAssetExcluded(primarySceneAsset.name, zone.excludedZoneLabels)) {
    pushIfLocked(primarySceneAsset.id, "scene");
  }
  // If scene specifies multiple sceneReferenceAssetIds and the shot didn't pin a single sceneAssetId,
  // include additional locked refs that belong to the same zone (never leaking excluded/other zones).
  if (!zone.sceneAssetId && scene?.sceneReferenceAssetIds?.length) {
    for (const refId of scene.sceneReferenceAssetIds) {
      const candidate = assetById.get(refId);
      if (!candidate || candidate.kind !== "scene" || !candidate.lockedRef) continue;
      if (isZoneAssetExcluded(candidate.name, zone.excludedZoneLabels)) continue;
      if (
        zone.zoneLabel &&
        candidate.name.trim() !== zone.zoneLabel &&
        !candidate.name.includes(zone.zoneLabel) &&
        !zone.zoneLabel.includes(candidate.name.trim())
      ) {
        continue;
      }
      pushIfLocked(candidate.id, "scene");
    }
  }

  for (const propId of shot.propAssetIds ?? []) {
    pushIfLocked(propId, "prop");
  }

  return selected;
}

function inspectRequiredReferences(
  workspace: ProjectWorkspace,
  projectDir: string,
  shot: Shot,
  groundedLockedAssets: Asset[],
): MissingRequiredRefSummary[] {
  const missing: MissingRequiredRefSummary[] = [];
  const seenMissing = new Set<string>();
  const assetById = new Map(workspace.assets.map((a) => [a.id, a]));

  // 1. Explicitly declared requiredRefAssetIds MUST exist, be locked, and have a valid raster image on disk
  for (const reqId of shot.requiredRefAssetIds ?? []) {
    if (seenMissing.has(reqId)) continue;
    const asset = assetById.get(reqId);
    if (!asset || (asset.kind !== "character" && asset.kind !== "scene" && asset.kind !== "prop")) {
      seenMissing.add(reqId);
      missing.push({
        assetId: reqId,
        name: reqId,
        kind: "character",
        reason: "必需参考资产不存在，请先在「角色与场景」中建立并锁定参考图。",
      });
      continue;
    }
    if (!asset.lockedRef) {
      seenMissing.add(reqId);
      missing.push({
        assetId: asset.id,
        name: asset.name,
        kind: asset.kind,
        reason: `必需参考「${asset.name}」尚未锁定定妆图，请前往「角色与场景」确认采用并锁定。`,
      });
      continue;
    }
    const abs = asset.mediaPath ? resolveConfinedMediaPath(projectDir, asset.mediaPath) : null;
    const hasRaster = Boolean(abs && existsSync(abs) && detectRasterImageMimeFromFile(abs));
    if (!hasRaster) {
      seenMissing.add(reqId);
      missing.push({
        assetId: asset.id,
        name: asset.name,
        kind: asset.kind,
        reason: `必需参考「${asset.name}」缺少有效真实参考图（当前为空或占位画板），请前往「角色与场景」导入或生成定妆图。`,
      });
    }
  }

  // 2. Any grounded locked asset whose file path is missing on disk is also a broken required reference
  for (const asset of groundedLockedAssets) {
    if (seenMissing.has(asset.id)) continue;
    if (!asset.mediaPath) {
      seenMissing.add(asset.id);
      missing.push({
        assetId: asset.id,
        name: asset.name,
        kind: asset.kind as "character" | "scene" | "prop",
        reason: `已锁定参考「${asset.name}」未关联参考图文件，请前往「角色与场景」补齐。`,
      });
      continue;
    }
    const abs = resolveConfinedMediaPath(projectDir, asset.mediaPath);
    if (!abs || !existsSync(abs)) {
      seenMissing.add(asset.id);
      missing.push({
        assetId: asset.id,
        name: asset.name,
        kind: asset.kind as "character" | "scene" | "prop",
        reason: `已锁定参考「${asset.name}」的磁盘文件已丢失，请前往「角色与场景」重新导入。`,
      });
    }
  }

  return missing;
}

export function buildMultiRefSlotBindingHeader(
  items: ReadonlyArray<LockedReferenceMediaItem>,
): string {
  if (items.length < 2) return "";
  const roleLabel = (role: LockedReferenceMediaItem["role"]): string =>
    role === "character"
      ? "角色"
      : role === "scene"
        ? "场景"
        : role === "prop"
          ? "道具"
          : role === "last_frame"
            ? "目标尾帧"
            : "构图/首帧";
  const bindings = items
    .map((it, idx) => `参考图${it.slotIndex ?? idx + 1}=${roleLabel(it.role)}「${it.label}」`)
    .join("；");
  return `【多图参考绑定】${bindings}。严禁将不同参考图的人物面部、服饰造型或道具交叉混穿。`;
}

export function resolveActiveAssetVariant(shot: Shot, asset: Asset) {
  const variants = asset.variants ?? [];
  if (variants.length === 0) return null;
  const explicitId = shot.assetVariantMap?.[asset.id];
  if (explicitId) {
    return variants.find((v) => v.id === explicitId) ?? null;
  }
  const forwardFill = variants
    .filter(
      (v) =>
        (v.startSceneId && v.startSceneId === shot.sceneId && (v.startShotOrderIndex ?? 0) <= shot.orderIndex) ||
        (!v.startSceneId &&
          v.startShotOrderIndex !== null &&
          v.startShotOrderIndex !== undefined &&
          v.startShotOrderIndex <= shot.orderIndex),
    )
    .sort((a, b) => (b.startShotOrderIndex ?? 0) - (a.startShotOrderIndex ?? 0))[0];
  return forwardFill ?? null;
}

/**
 * F03: Collects ONLY grounded, locked character/scene/prop assets for a shot,
 * injects their identity descriptions into the prompt, verifies magic-byte MIME on every
 * raster reference image, and reports any missing required references for blocking + navigation.
 */
export function injectLockedReferences(
  workspace: ProjectWorkspace,
  projectDir: string,
  shot: Shot,
  primaryTakeMediaPath?: string | null,
  endFrameMediaPath?: string | null,
  edge: "in" | "out" = "in",
  spatialGuideImagePath?: string | null,
): PreparedPromptWithRefs {
  const lockedAssets = selectGroundedLockedAssets(workspace, shot, edge);
  const missingRequiredRefs = inspectRequiredReferences(workspace, projectDir, shot, lockedAssets);
  const injectedRefs: InjectedRefSummary[] = lockedAssets.map((a) => {
    const v = resolveActiveAssetVariant(shot, a);
    const chain = v ? resolveEffectiveVariantChain(a, v.id) : null;
    return {
      assetId: a.id,
      name: chain ? `${a.name}（${chain.combinedLabel}）` : a.name,
      kind: a.kind as "character" | "scene" | "prop",
      mediaPath: chain ? chain.effectiveMediaPath : a.mediaPath,
      description: chain
        ? chain.combinedDescription
        : a.description,
    };
  });

  const orientationPrefix = workspace.project.aspectRatio === "9:16" ? "竖屏 9:16 构图。" : "横屏 16:9 构图。";
  const styleLine = workspace.project.stylePreset ? `统一画风：${workspace.project.stylePreset}。` : "";
  const lightingNotes = resolveSceneLightingNotes(workspace, shot, edge);
  const refLines = lockedAssets
    .map((a) => {
      const kindLabel = a.kind === "character" ? "角色" : a.kind === "scene" ? "场景" : "道具";
      const v = resolveActiveAssetVariant(shot, a);
      const chain = v ? resolveEffectiveVariantChain(a, v.id) : null;
      const baseDesc = a.description || "保持设定一致";
      if (chain) {
        return `${kindLabel}「${a.name}」：${chain.combinedDescription}，严格保持基准面部五官不变`;
      }
      return `${kindLabel}「${a.name}」：${baseDesc}`;
    })
    .join("；");

  // Collect ordered raster reference images (first_frame -> last_frame -> grounded characters -> scene -> props -> 3D spatial guide)
  const orderedReferenceItems: LockedReferenceMediaItem[] = [];
  const seenPaths = new Set<string>();
  let primaryReferenceImageBase64: string | null = null;
  let primaryReferenceImagePath: string | null = null;
  let primaryReferenceMediaPath: string | null = null;
  let primaryReferenceMediaSha256: string | null = null;

  const tryAppendRef = (
    relPath: string | null | undefined,
    meta: { assetId: string | null; role: LockedReferenceMediaItem["role"]; label: string },
  ): boolean => {
    if (!relPath || seenPaths.has(relPath)) return false;
    const abs = resolveConfinedMediaPath(projectDir, relPath);
    if (!abs || !existsSync(abs)) return false;
    const rawBytes = readFileSync(abs);
    const detected = detectRasterImageMime(rawBytes);
    if (!detected) return false; // Skip SVG placeholders or non-raster files
    seenPaths.add(relPath);
    const sha = createHash("sha256").update(rawBytes).digest("hex");
    orderedReferenceItems.push({
      assetId: meta.assetId,
      role: meta.role,
      label: meta.label,
      mediaPath: relPath,
      mediaSha256: sha,
      mime: detected.mime,
      slotIndex: orderedReferenceItems.length + 1,
    });
    if (!primaryReferenceImagePath) {
      primaryReferenceMediaPath = relPath;
      primaryReferenceMediaSha256 = sha;
      primaryReferenceImagePath = abs;
      primaryReferenceImageBase64 = rawBytes.toString("base64");
    }
    return true;
  };

  tryAppendRef(primaryTakeMediaPath, { assetId: null, role: "first_frame", label: "首帧" });
  tryAppendRef(endFrameMediaPath, { assetId: null, role: "last_frame", label: "尾帧" });

  for (const a of lockedAssets) {
    const variant = resolveActiveAssetVariant(shot, a);
    const chain = variant ? resolveEffectiveVariantChain(a, variant.id) : null;
    const variantLockedMedia = chain?.effectiveMediaPath ?? null;
    // Prefer leaf locked wardrobe image -> nearest locked parent costume -> base look if missing
    const label = chain ? `${a.name}（${chain.combinedLabel}）` : a.name;
    const appendedVariant = variantLockedMedia
      ? tryAppendRef(variantLockedMedia, {
          assetId: a.id,
          role: a.kind as "character" | "scene" | "prop",
          label,
        })
      : false;
    if (!appendedVariant) {
      tryAppendRef(a.mediaPath, {
        assetId: a.id,
        role: a.kind as "character" | "scene" | "prop",
        label,
      });
    }
  }
  const appendedSpatialGuide = tryAppendRef(spatialGuideImagePath, {
    assetId: null,
    role: edge === "out" ? "last_frame" : "first_frame",
    label: edge === "out" ? "3D空间尾帧构图参考" : "3D空间构图参考",
  });

  const parts = [
    orientationPrefix,
    styleLine,
    refLines ? `锁定参考设定：${refLines}。` : "",
    lightingNotes ? `场次光影与光学基调：${lightingNotes}（全镜光源方向、色温与景深连续稳定）。` : "",
    appendedSpatialGuide
      ? "3D构图参考约束：严格沿用3D空间构图参考图中的镜头透视、景别、机位俯仰与人物左右/高低空间站位；画面材质、服饰、五官与场景细节必须完全按统一画风与锁定参考图重绘为真实影视级画面，严禁保留灰盒白模、网格地面或3D人偶质感。"
      : "",
    `景别：${shot.scale}，运镜：${shot.cameraMove}。`,
    shot.visualPrompt.trim() || shot.title,
  ].filter(Boolean);

  return {
    finalPrompt: parts.join("\n"),
    injectedRefs,
    missingRequiredRefs,
    orderedReferenceItems,
    primaryReferenceImageBase64,
    primaryReferenceImagePath,
    primaryReferenceMediaPath,
    primaryReferenceMediaSha256,
  };
}

export function buildAssetPortraitPrompt(
  workspace: ProjectWorkspace,
  assetId: string,
): { title: string; prompt: string } {
  const asset = workspace.assets.find((a) => a.id === assetId);
  if (!asset) throw new Error("资产不存在");
  const orientation = workspace.project.aspectRatio === "9:16" ? "竖屏 9:16 构图" : "横屏 16:9 构图";
  const style = workspace.project.stylePreset ? `统一画风：${workspace.project.stylePreset}。` : "";
  if (asset.kind === "scene") {
    return {
      title: `${asset.name} · 空间场景设定图`,
      prompt: `${orientation}。${style}${buildSceneSpatialAnchorPrompt(asset.name, asset.description, asset.lightingNotes)}`,
    };
  }
  const kindLabel =
    asset.kind === "character"
      ? "影视角色定妆照（清晰五官与标志性服饰，干净背景）"
      : "影视关键道具设定图（特写质感清晰）";
  const desc = asset.description.trim() || `展现「${asset.name}」的核心特征`;
  return {
    title: `${asset.name} · 定妆候选图`,
    prompt: `${orientation}。${style}${kindLabel}：${asset.name}。${desc}`,
  };
}
