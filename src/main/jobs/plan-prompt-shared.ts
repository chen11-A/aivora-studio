import { compileFirstLastBridgePrompt, distillMotionOnlyVideoPrompt } from "../../shared/prompt-distiller";
import type { Shot } from "../../shared/types/domain";
import type { LockedReferenceMediaItem } from "../../shared/types/jobs";
import { buildMultiRefSlotBindingHeader } from "../providers/ref-image-injector";
import { supportsSpeechStyle } from "../../shared/speech-style";

export function planSpeechStyle(kind: string, shot: Shot | null | undefined, route: { protocol: string; modelId: string; baseUrl: string } | null) {
  const requested = kind === "speech" ? shot?.speechStyle?.trim() : "";
  const style = requested && route && supportsSpeechStyle(route) ? requested : undefined;
  return { style, skipped: Boolean(requested && !style) };
}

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

/**
 * Mode-aware video prompt shaping (v3.2 P0-2):
 * - `first_last` with confirmed first+end frames -> physical transition bridge prompt (anti-crossfade)
 * - `first_frame` with confirmed first frame -> motion-only distilled prompt (appearance is already in the image)
 * - `multimodal_ref` / T2V -> keeps full visual prompt intact
 */
export function applyMotionOnlyDistillation(
  finalPrompt: string,
  shot: Shot | null | undefined,
  kind: string,
  hasConfirmedFirstFrame: boolean,
  videoGenMode?: string,
  hasEndFrame?: boolean,
): string {
  if (!shot || kind !== "video" || !hasConfirmedFirstFrame) return finalPrompt;
  if (videoGenMode === "multimodal_ref") return finalPrompt;
  const source = shot.visualPrompt.trim() || shot.title;
  if (!source || !finalPrompt.includes(source)) return finalPrompt;
  if (videoGenMode === "first_last" && hasEndFrame) {
    const bridged = compileFirstLastBridgePrompt({
      visualPrompt: shot.visualPrompt,
      openingState: shot.performanceSheet?.openingState,
      endingState: shot.performanceSheet?.endingState,
      cameraMove: shot.cameraMove,
      durationSec: shot.durationSec,
    });
    return bridged ? finalPrompt.replace(source, bridged) : finalPrompt;
  }
  const distilled = distillMotionOnlyVideoPrompt({
    visualPrompt: shot.visualPrompt,
    cameraMove: shot.cameraMove,
    durationSec: shot.durationSec,
    hasLockedFirstFrame: true,
  });
  return distilled ? finalPrompt.replace(source, distilled) : finalPrompt;
}

/**
 * Prepends an explicit `[参考图1..N]` slot-to-entity header whenever 2+ reference images
 * are actually uploaded together (multi-ref image generation or `multimodal_ref` video).
 */
export function applyMultiRefSlotHeader(params: {
  prompt: string;
  kind: string;
  protocol: string;
  modelId?: string;
  videoGenMode?: string;
  orderedReferenceItems: ReadonlyArray<LockedReferenceMediaItem>;
}): string {
  const { prompt, kind, protocol, modelId, videoGenMode, orderedReferenceItems } = params;
  let uploadedSlice: ReadonlyArray<LockedReferenceMediaItem> = [];
  if (kind === "image" && protocol !== "comfy-worker") {
    uploadedSlice = orderedReferenceItems;
  } else if (kind === "video" && videoGenMode === "multimodal_ref") {
    const cap =
      protocol === "seedance-video"
        ? 9
        : protocol === "gemini-official" || protocol === "comfy-worker"
          ? 6
          : protocol === "kling-video" && /kling-v[34]/i.test(modelId ?? "")
            ? 4
            : 0;
    uploadedSlice = cap > 0 ? orderedReferenceItems.slice(0, cap) : [];
  }
  if (uploadedSlice.length < 2) return prompt;
  const reindexed = uploadedSlice.map((it, idx) => ({ ...it, slotIndex: idx + 1 }));
  const header = buildMultiRefSlotBindingHeader(reindexed);
  return header ? `${header}\n${prompt}` : prompt;
}
