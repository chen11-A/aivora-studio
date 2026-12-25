import { isSpatialBlockingBakeStale } from "../../shared/spatial-auto-blocking";
import type { ProjectWorkspace, Shot, Take } from "../../shared/types/domain";
import { hashConfinedFile } from "./locked-media-integrity";
import { spatialBakeContextDigest } from "./spatial-bake-context";

/** Do not silently discard or dispatch a 3D reference that no longer matches the authored camera. */
export function staleSpatialReferenceReason(input: { workspace: ProjectWorkspace; shot: Shot | null | undefined; kind: string; isEndFrameImage: boolean; firstFrame: Take | null; projectDir: string }): string | null {
  const shot = input.shot;
  const spatial = shot?.spatialBlocking;
  if (!shot) return null;
  const markedFirst = (input.kind === "video" || input.isEndFrameImage) && Boolean(input.firstFrame && (input.firstFrame.providerInfo.includes("[3D预演垫图]") || input.workspace.takes.some((take) => take.mediaSha256 && take.mediaSha256 === input.firstFrame?.mediaSha256 && take.providerInfo.includes("[3D预演垫图]"))));
  if (markedFirst && !spatial) return "该首帧来自已解绑的空间预演；请重新烘焙或改用其他首帧。";
  if (!spatial) return null;
  const firstHash = spatial.bakedFirstFramePath ? hashConfinedFile(input.projectDir, spatial.bakedFirstFramePath) : null;
  if (markedFirst && (!firstHash || input.firstFrame?.mediaSha256 !== firstHash)) return "该首帧不再匹配当前空间烘焙；请重新烘焙或改用其他首帧。";
  const usesGuide = input.kind === "image" && !input.isEndFrameImage && spatial.renderPass === "backdrop_composite" && Boolean(spatial.bakedFirstFramePath);
  const usesFirst = (input.kind === "video" || input.isEndFrameImage) && Boolean(input.firstFrame && (input.firstFrame.providerInfo.includes("[3D预演垫图]") || (firstHash && input.firstFrame.mediaSha256 === firstHash)));
  const usesLast = input.kind === "video" && shot.videoGenMode === "first_last" && Boolean(spatial.bakedLastFramePath && shot.endFrameMediaPath === spatial.bakedLastFramePath);
  const usesVideo = input.kind === "video" && shot.videoGenMode === "multimodal_ref" && Boolean(spatial.bakedRefVideoPath && shot.referenceVideoPath === spatial.bakedRefVideoPath);
  if (!(usesGuide || usesFirst || usesLast || usesVideo || markedFirst)) return null;
  const context = spatialBakeContextDigest(input.workspace, shot, spatial);
  if (!spatial.bakedContextDigest || !context || context !== spatial.bakedContextDigest) return "空间预演的场次、世界或参考素材已变化或来源待核；请重新烘焙或移除参考。";
  if (!isSpatialBlockingBakeStale(spatial)) return null;
  return usesGuide || usesFirst || usesLast || usesVideo ? "空间机位或走位已修改，烘焙参考已过期；请重新烘焙或明确移除该参考后重新确认。" : null;
}
