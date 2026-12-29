import type { CapabilityKey } from "./types/provider";
import type { LockedGenerationInput } from "./types/jobs";

// API key only. Deliberately not derived from GROK_API (the historical OAuth client).
export const XAI_API_BASE = "https://api.grok.com/v1";
export const XAI_API_BASE_URL = XAI_API_BASE;

export function isXaiApiBase(value: string): boolean {
  return value === XAI_API_BASE || value === XAI_API_BASE + "/";
}

// This allowlist describes our request formats, never account entitlements.
// The provider's own fresh /models result must contain the exact selected ID too.
const textModels = new Set([
  "grok-4.7", "grok-4.7-latest", "grok-4.20-reasoning", "grok-4.20-non-reasoning",
  "grok-420-reasoning", "grok-420-non-reasoning", "grok-4-1-fast-reasoning", "grok-4-1-fast-non-reasoning",
]);
const imageModels = new Set(["grok-imagine-image", "grok-imagine-image-2026-03-02", "grok-imagine-image-2.0"]);
const videoModels = new Set([
  "grok-imagine-video", "grok-imagine-video-1.5", "grok-imagine-video-1.5-lite",
  "grok-imagine-video-1.5-2026-05-30", "grok-imagine-video-1.5-preview",
]);

export function xaiCapability(modelId: string): "script" | "image" | "video" | null {
  if (textModels.has(modelId)) return "script";
  if (imageModels.has(modelId)) return "image";
  return videoModels.has(modelId) ? "video" : null;
}

export function supportsXaiModel(cap: CapabilityKey, modelId: string): boolean {
  return xaiCapability(modelId) === cap;
}

export function xaiMediaProblem(kind: string, modelId: string, input: LockedGenerationInput): string | null {
  if ((kind !== "image" && kind !== "video") || kind !== xaiCapability(modelId))
    return "该模型尚未接通此类 xAI API 任务，请在当前连接的目录中重选。";
  const refs = input.referenceItems ?? [];
  if (!input.finalPrompt.trim()) return "请先填写画面描述。";
  if (input.targetRole === "end_frame" || input.lastFrameMediaPath || input.referenceVideoMediaPath ||
      input.draftSourceTaskId || input.returnLastFrame || (input.videoGenMode && input.videoGenMode !== "first_frame"))
    return "当前 xAI 适配器仅支持文生图、单图编辑、文生视频与单首帧视频。请保留原输入并选择兼容的生成方式。";
  if (refs.length > 1 || refs.some(ref => ref.mediaPath !== input.referenceMediaPath ||
      ref.mediaSha256 !== input.referenceMediaSha256) || (!!input.referenceMediaPath && !input.referenceMediaSha256))
    return "xAI 本次只可发送一张已确认的图片。请重新核对参考槽，不能自动删图。";
  if (kind === "video") {
    if (!Number.isFinite(input.durationSec) || input.durationSec < 1 || input.durationSec > 15)
      return "xAI API 视频支持 1 至 15 秒，请先调整镜头时长。";
    if (refs.some(ref => ref.role !== "first_frame") ||
        (input.firstFrameMediaPath ?? null) !== (input.referenceMediaPath ?? null) ||
        (input.firstFrameMediaSha256 ?? null) !== (input.referenceMediaSha256 ?? null))
      return "请明确指定视频首帧。人物、场景或道具参考不能代替首帧。";
  }
  return null;
}

// Standard displayed unit rates in US cents, not a guaranteed bill.
// https://docs.grok.com/developers/models/grok-imagine-video-1.5
// https://docs.grok.com/developers/models/grok-imagine-video-1.5-lite
// https://docs.grok.com/developers/models/grok-imagine-video
// https://docs.grok.com/developers/models/grok-imagine-image-2.0
export function estimateXaiMedia(model: string, seconds: number, draft: boolean, oneInput: boolean): number {
  const input = oneInput ? 1 : 0; // Sub-cent inputs rounded up for a reservation in whole cents.
  if (imageModels.has(model)) return (model === "grok-imagine-image-2.0" ? 4 : 2) + input;
  if (!videoModels.has(model)) throw new Error("未识别的 xAI 视频计价。");
  const rates = model === "grok-imagine-video" ? [5, 7]
    : model === "grok-imagine-video-1.5-lite" ? [2, 3] : [8, 14];
  return rates[draft ? 0 : 1]! * Math.ceil(seconds) + input;
}
