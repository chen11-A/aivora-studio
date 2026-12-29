import { isKlingV3OrLater } from "../providers/kling-adapter";
import { buildShotEndFramePrompt } from "../../shared/prompt-compiler";
import { compileFirstLastBridgePrompt, distillMotionOnlyVideoPrompt } from "../../shared/prompt-distiller";
import type { ProjectWorkspace, Shot } from "../../shared/types/domain";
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
  if (!shot || kind !== "image") return null;
  if (shot.spatialBlocking?.renderPass !== "backdrop_composite") return null;
  return isEndFrameImage
    ? (shot.spatialBlocking.bakedLastFramePath ?? null)
    : (shot.spatialBlocking.bakedFirstFramePath ?? null);
}

export function buildEffectiveEndFramePrompt(
  ws: ProjectWorkspace,
  shot: Shot,
  spatialGuideImagePath: string | null,
): string {
  const base = buildShotEndFramePrompt(ws, shot);
  if (!spatialGuideImagePath) return base;
  return `${base}\n3D尾帧构图参考约束：严格沿用3D空间尾帧构图参考图中的收镜机位、人物最终位置与透视关系，完全按首帧与锁定参考图的真实画风、五官与服饰重绘，严禁保留灰盒白模、网格地面或3D人偶质感。`;
}

const STATIC_I2V_PREAMBLE_LINE =
  /^(?:横屏 16:9 构图。|竖屏 9:16 构图。|统一画风：.*|锁定参考设定：.*|景别：.*，运镜：.*。)$/;

function stripStaticVideoPreamble(prompt: string): string {
  const kept = prompt
    .split("\n")
    .filter((line) => !STATIC_I2V_PREAMBLE_LINE.test(line.trim()))
    .join("\n")
    .trim();
  return kept || prompt;
}

/** With a confirmed first frame, video prompts keep only motion/camera intent (appearance is already in the image). */
export function applyMotionOnlyDistillation(finalPrompt: string, shot: Shot | null | undefined, kind: string, hasConfirmedFirstFrame: boolean, compositionTrial = false, coveredByBeats = false,
  videoGenMode?: string, hasEndFrame = false, sheetReady = false): string {
  if (!shot || kind !== "video") return finalPrompt;
  const source = shot.visualPrompt.trim() || shot.title;
  const trial = compositionTrial ? "【仅构图试验】首帧为占位示意，仅验证机位、站位和运动，不能据此确定角色身份或造型。\n" : "";
  const bridge = videoGenMode === "first_last" && hasConfirmedFirstFrame && hasEndFrame && !compositionTrial;
  const slimmed = hasConfirmedFirstFrame && !compositionTrial && videoGenMode !== "multimodal_ref"
    ? stripStaticVideoPreamble(finalPrompt)
    : finalPrompt;
  if (source && coveredByBeats && slimmed.includes(source)) {
    const anchor = hasConfirmedFirstFrame && !compositionTrial ? "，延续首帧可见主体的位置、遮挡关系与光影。" : "。";
    const intent = "手部动作依照下方完整节拍" + anchor + "保持取景范围，画外人物状态不需要另切镜头或抬镜露脸。整镜时长 " + shot.durationSec + " 秒。";
    return trial + slimmed.replace(source, bridge ? compileFirstLastBridgePrompt({
      visualPrompt: intent, cameraMove: shot.cameraMove,
    }) : intent);
  }
  if (!hasConfirmedFirstFrame || trial || !source || !slimmed.includes(source)) return trial + slimmed;
  if (videoGenMode === "multimodal_ref") return finalPrompt;
  if (bridge) {
    const sheet = sheetReady ? shot.performanceSheet : null;
    return slimmed.replace(source, compileFirstLastBridgePrompt({
      visualPrompt: source, cameraMove: shot.cameraMove, durationSec: shot.durationSec,
      openingState: sheet?.openingState, endingState: sheet?.endingState,
    }));
  }
  const distilled = distillMotionOnlyVideoPrompt({
    visualPrompt: shot.visualPrompt,
    cameraMove: shot.cameraMove,
    durationSec: shot.durationSec,
    hasLockedFirstFrame: true,
  });
  return distilled ? slimmed.replace(source, distilled) : slimmed;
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
          : protocol === "kling-video" && isKlingV3OrLater(modelId ?? "")
            ? 4
            : 0;
    uploadedSlice = cap > 0 ? orderedReferenceItems.slice(0, cap) : [];
  }
  if (uploadedSlice.length < 2) return prompt;
  const reindexed = uploadedSlice.map((it, idx) => ({ ...it, slotIndex: idx + 1 }));
  const header = buildMultiRefSlotBindingHeader(reindexed);
  return header ? `${header}\n${prompt}` : prompt;
}
