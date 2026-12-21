import { distillMotionOnlyVideoPrompt } from "../../shared/prompt-distiller";
import type { Shot } from "../../shared/types/domain";

/**
 * Shared between plan-builder (confirm time) and plan-drift (dispatch time).
 * Any prompt transform applied when building a plan MUST be reproduced here,
 * otherwise drift detection flags a phantom 「提示词」 change and pauses the shot.
 */
export function resolveSpatialGuideImagePath(shot: Shot | null | undefined, kind: string, isEndFrameImage: boolean): string | null {
  if (!shot || kind !== "image" || isEndFrameImage) return null;
  if (shot.spatialBlocking?.renderPass !== "backdrop_composite") return null;
  return shot.spatialBlocking?.bakedFirstFramePath ?? null;
}

/** With a confirmed first frame, video prompts keep only motion/camera intent (appearance is already in the image). */
export function applyMotionOnlyDistillation(finalPrompt: string, shot: Shot | null | undefined, kind: string, hasConfirmedFirstFrame: boolean): string {
  if (!shot || kind !== "video" || !hasConfirmedFirstFrame) return finalPrompt;
  const source = shot.visualPrompt.trim() || shot.title;
  if (!source || !finalPrompt.includes(source)) return finalPrompt;
  const distilled = distillMotionOnlyVideoPrompt({
    visualPrompt: shot.visualPrompt,
    cameraMove: shot.cameraMove,
    durationSec: shot.durationSec,
    hasLockedFirstFrame: true,
  });
  return distilled ? finalPrompt.replace(source, distilled) : finalPrompt;
}
