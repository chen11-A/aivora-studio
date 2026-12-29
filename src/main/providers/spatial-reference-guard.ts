import { COMPOSITION_TRIAL_LABEL } from "../../shared/types/spatial-stage";
import { createHash } from "node:crypto";
import { resolveConfirmedFirstFrameTake } from "../../shared/media-selection";
import {
  computeSpatialBlockingDigest,
  isSpatialBlockingBakeStale,
} from "../../shared/spatial-auto-blocking";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import type { ShotSpatialBlocking } from "../../shared/types/spatial-stage";
import { hashConfinedFile } from "../jobs/locked-media-integrity";
import type { PlanExtension } from "../jobs/plan-extension";

type ShotSpatialBlockingWithContext = ShotSpatialBlocking & {
  bakedContextDigest?: string | null;
};

/** Bind a bake to the exact scene and image/geometry files consumed by the stage. */
export function spatialBakeContextDigest(
  ws: ProjectWorkspace,
  shot: Shot,
  blocking: ShotSpatialBlocking,
): string | null {
  const scene = ws.scenes.find((item) => item.id === shot.sceneId && item.episodeId === shot.episodeId);
  if (!scene) return null;
  const sceneAsset =
    ws.assets.find((asset) => asset.id === scene.locationAssetId && asset.kind === "scene") ??
    ws.assets.find((asset) => shot.characterAssetIds.includes(asset.id) && asset.kind === "scene") ??
    null;
  const media = (rel: string | null | undefined) => {
    if (!rel) return null;
    const sha = hashConfinedFile(ws.dirPath, rel);
    if (!sha) throw new Error("空间参考文件缺失或无法校验");
    return { path: rel, sha };
  };
  try {
    const actors = blocking.actors.map((actor) => {
      const asset = ws.assets.find((item) => item.id === actor.assetId);
      return { assetId: actor.assetId, kind: asset?.kind ?? null, image: media(asset?.mediaPath) };
    });
    const world = sceneAsset?.spatialWorld;
    const activeDepth = world?.backdropMode === "depth_mesh"
      ? world.candidates?.find(item => item.mediaPath === world.worldAssetPath)
      : undefined;
    const source = media(activeDepth?.sourcePath ?? sceneAsset?.mediaPath);
    if (activeDepth && source?.sha !== activeDepth.sourceSha256) return null;
    const context = {
      version: 1,
      episodeId: shot.episodeId,
      sceneId: scene.id,
      locationAssetId: scene.locationAssetId,
      sceneAsset: sceneAsset
        ? {
            id: sceneAsset.id,
            image: source,
            world: world ? { ...world, candidates: undefined } : null,
            worldFile: media(sceneAsset.spatialWorld?.worldAssetPath),
          }
        : null,
      actors,
    };
    return createHash("sha256").update(JSON.stringify(context)).digest("hex");
  } catch {
    return null;
  }
}

/** Do not silently discard or dispatch a 3D reference that no longer matches the authored camera. */
export function staleSpatialReferenceReason(input: {
  workspace: ProjectWorkspace;
  shot: Shot | null | undefined;
  kind: string;
  isEndFrameImage: boolean;
  firstFrame: Take | null;
  projectDir: string;
}): string | null {
  const shot = input.shot;
  const spatial = shot?.spatialBlocking as ShotSpatialBlockingWithContext | null | undefined;
  if (!shot) return null;

  const markedFirst =
    (input.kind === "video" || input.isEndFrameImage) &&
    Boolean(
      input.firstFrame &&
        (input.firstFrame.providerInfo.includes("[3D预演垫图]") ||
          input.workspace.takes.some(
            (take) =>
              take.mediaSha256 &&
              take.mediaSha256 === input.firstFrame?.mediaSha256 &&
              take.providerInfo.includes("[3D预演垫图]"),
          )),
    );
  if (markedFirst && !spatial) {
    return "该首帧来自已解绑的空间预演；请重新烘焙或改用其他首帧。";
  }
  if (!spatial) return null;

  const firstHash = spatial.bakedFirstFramePath
    ? hashConfinedFile(input.projectDir, spatial.bakedFirstFramePath)
    : null;
  if (markedFirst && (!firstHash || input.firstFrame?.mediaSha256 !== firstHash)) {
    return "该首帧不再匹配当前空间烘焙；请重新烘焙或改用其他首帧。";
  }

  const usesGuide =
    input.kind === "image" &&
    spatial.renderPass === "backdrop_composite" &&
    Boolean(input.isEndFrameImage ? spatial.bakedLastFramePath : spatial.bakedFirstFramePath);
  const usesFirst =
    (input.kind === "video" || input.isEndFrameImage) &&
    Boolean(
      input.firstFrame &&
        (input.firstFrame.providerInfo.includes("[3D预演垫图]") ||
          (firstHash && input.firstFrame.mediaSha256 === firstHash)),
    );
  const usesLast =
    input.kind === "video" &&
    shot.videoGenMode === "first_last" &&
    Boolean(spatial.bakedLastFramePath && shot.endFrameMediaPath === spatial.bakedLastFramePath);
  const usesVideo =
    input.kind === "video" &&
    shot.videoGenMode === "multimodal_ref" &&
    Boolean(spatial.bakedRefVideoPath && shot.referenceVideoPath === spatial.bakedRefVideoPath);

  if (!(usesGuide || usesFirst || usesLast || usesVideo || markedFirst)) {
    return null;
  }

  {
    const context = spatialBakeContextDigest(input.workspace, shot, spatial);
    if (!spatial.bakedContextDigest || !context || context !== spatial.bakedContextDigest) {
      return "空间预演的场次、世界或参考素材已变化或来源待核；请重新烘焙或移除参考。";
    }
  }

  const hasBakeArtifact = Boolean(
    spatial.bakedRefVideoPath || spatial.bakedFirstFramePath || spatial.bakedLastFramePath,
  );
  const bakeStale =
    isSpatialBlockingBakeStale(spatial) ||
    (hasBakeArtifact &&
      (!spatial.bakedDigest || computeSpatialBlockingDigest(spatial) !== spatial.bakedDigest));
  if (!bakeStale && (usesFirst || markedFirst) &&
      (input.kind !== "video" || spatial.renderPass !== "backdrop_composite" ||
       input.firstFrame?.providerInfo !== COMPOSITION_TRIAL_LABEL ||
       !firstHash || spatial.compositionTrialSha256 !== firstHash)) {
    return "预演占位图不能作为成片首帧。请选择真实首帧，或在沙盘明确勾选构图试验并重新烘焙，仅用于视频站位验证。";
  }
  if (!bakeStale) return null;

  return usesGuide || usesFirst || usesLast || usesVideo
    ? "空间机位或走位已修改，烘焙参考已过期；请重新烘焙或明确移除该参考后重新确认。"
    : null;
}

export function createSpatialReferenceGuardExtension(): PlanExtension {
  return {
    id: "spatial-reference-guard",
    beforeBuild(ctx) {
      if (!ctx.shot || ctx.isPortrait || (ctx.kind !== "image" && ctx.kind !== "video")) {
        return null;
      }
      const firstFrame =
        ctx.kind === "video" || ctx.isEndFrameImage
          ? resolveConfirmedFirstFrameTake(ctx.shot, ctx.workspace.takes)
          : null;
      const blockingReason = staleSpatialReferenceReason({
        workspace: ctx.workspace,
        shot: ctx.shot,
        kind: ctx.kind,
        isEndFrameImage: ctx.isEndFrameImage,
        firstFrame,
        projectDir: ctx.workspace.dirPath,
      });
      return blockingReason ? { blockingReason } : null;
    },
    detectDrift(ctx) {
      if (!ctx.shot || ctx.plan.assetId || (ctx.plan.kind !== "image" && ctx.plan.kind !== "video")) {
        return [];
      }
      const isEndFrameImage =
        ctx.plan.kind === "image" &&
        (ctx.plan.targetRole ?? ctx.plan.lockedInput.targetRole) === "end_frame";
      const firstFrame =
        ctx.plan.kind === "video" || isEndFrameImage
          ? resolveConfirmedFirstFrameTake(ctx.shot, ctx.workspace.takes)
          : null;
      const reason = staleSpatialReferenceReason({
        workspace: ctx.workspace,
        shot: ctx.shot,
        kind: ctx.plan.kind,
        isEndFrameImage,
        firstFrame,
        projectDir: ctx.workspace.dirPath,
      });
      return reason ? ["空间机位烘焙参考已过期"] : [];
    },
  };
}
