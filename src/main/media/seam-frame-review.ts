import type { SeamFrameReview, SeamRepairPlacement, SeamRepairStrategy } from "../../shared/types/seam-continuation";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { detectRasterImageMimeFromFile } from "../providers/model-registry";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { resolveConfinedMediaPath } from "./media-protocol";

type Frame = { mediaPath: string; mediaSha256: string };

export function resolveSeamAssetTarget(workspace: ProjectWorkspace, choice: string | undefined): Frame | undefined {
  if (typeof choice !== "string" || !choice.startsWith("asset:")) return undefined;
  const asset = workspace.assets.find((item) => item.id === choice.slice(6));
  const file = asset?.mediaPath && resolveConfinedMediaPath(workspace.dirPath, asset.mediaPath);
  if (!asset?.mediaPath || !file || !detectRasterImageMimeFromFile(file)) return undefined;
  const mediaSha256 = sha256FileSyncChunked(file);
  if (asset.mediaSha256 !== mediaSha256 || workspace.takes.some((take) => take.rejected && take.mediaSha256 === mediaSha256)) return undefined;
  return { mediaPath: asset.mediaPath, mediaSha256 };
}

export function checkSeamFrameReview(input: { first?: Frame; next?: Frame; assetTarget?: Frame; review?: SeamFrameReview; prompt: string; strategy: SeamRepairStrategy; placement: SeamRepairPlacement }): { ok: true; target: Frame | null } | { ok: false; message: string } {
  const { review, first } = input;
  const target = review?.targetChoice === "none" ? null : review?.targetChoice === "next" ? input.next : typeof review?.targetChoice === "string" && review.targetChoice.startsWith("asset:") ? input.assetTarget : undefined;
  if (!first || !review || target === undefined || first.mediaSha256 !== review.firstSha256 || (target?.mediaSha256 ?? null) !== review.targetSha256 || review.prompt !== input.prompt || review.strategy !== input.strategy || review.placement !== input.placement) {
    return { ok: false, message: "请先查看并逐项确认本次起帧和目标；画面、策略、位置或提示词变化后需重新确认。" };
  }
  return { ok: true, target };
}
