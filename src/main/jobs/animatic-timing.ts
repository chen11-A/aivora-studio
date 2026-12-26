import { clampKlingDurationStr } from "../providers/kling-adapter";
import { clampSeedanceDurationSec } from "../providers/seedance-adapter";

export type VideoQualityTier = "draft" | "final";

export function ceilToTenth(sec: number): number {
  return Number((Math.ceil(sec * 10 - 1e-6) / 10).toFixed(1));
}

/**
 * Computes the natural speech-paced shot duration (`offset + speechDur + tailPad`)
 * rounded up to 0.1s precision and clamped to `[1.5, 30]`.
 */
export function computeAnimaticTargetDurationSec(input: {
  speechDurationSec: number;
  speechOffsetSec?: number;
  tailPadSec?: number;
}): number {
  const offset = Math.max(0, Number(input.speechOffsetSec ?? 0) || 0);
  const pad = Math.max(0.1, Math.min(2.5, Number(input.tailPadSec ?? 0.35)));
  const raw = offset + Math.max(0, input.speechDurationSec) + pad;
  return Math.max(1.5, Math.min(30, ceilToTenth(raw)));
}

/**
 * Maps a desired shot duration UP to the provider's legal duration bucket so
 * speech-paced shots are never rounded DOWN (which truncates dialogue or forces tpad freeze).
 */
export function resolveProviderLegalVideoDuration(input: {
  protocol: string;
  modelId: string;
  desiredDurationSec: number;
  hasLastFrame?: boolean;
}): { providerDurationSec: number; bucketNote: string | null } {
  const desired = Math.max(1, Number(input.desiredDurationSec) || 4);
  if (input.protocol === "kling-video") {
    const bucket = Number(clampKlingDurationStr(input.modelId, desired));
    return {
      providerDurationSec: bucket,
      bucketNote: bucket > desired + 0.05 ? `可灵按 ${bucket}s 档出片，回片采用时将按 ${desired}s 自动落出点` : null,
    };
  }
  if (input.protocol === "seedance-video") {
    const bucket = clampSeedanceDurationSec(input.modelId, desired);
    return {
      providerDurationSec: bucket,
      bucketNote: bucket > desired + 0.05 ? `即梦按 ${bucket}s 整数档出片，回片采用时将按 ${desired}s 自动落出点` : null,
    };
  }
  if (input.protocol === "gemini-official") {
    const maxSec = input.hasLastFrame ? 10 : 15;
    const bucket = Math.max(3, Math.min(maxSec, Math.ceil(desired)));
    return {
      providerDurationSec: bucket,
      bucketNote: bucket > desired + 0.05 ? `Gemini 按 ${bucket}s 整数档出片，回片采用时将按 ${desired}s 自动落出点` : null,
    };
  }
  if (input.protocol === "xai-official") {
    const bucket = Math.ceil(desired);
    return { providerDurationSec: bucket, bucketNote: bucket > 15 ? "xAI 最长 15 秒，请调整时长。" : null };
  }
  if (input.protocol === "oauth-grok") {
    const bucket = Math.max(1, Math.min(15, Math.ceil(desired)));
    return { providerDurationSec: bucket, bucketNote: null };
  }
  return { providerDurationSec: Number(desired.toFixed(2)), bucketNote: null };
}

export type VideoQualityTierSpec = {
  tier: VideoQualityTier;
  nativeDraftSupported: boolean;
  seedanceResolution?: "480p" | "720p" | "1080p";
  klingMode?: "std" | "pro";
  pricingResolution?: "360p" | "480p" | "720p" | "1080p";
  notice: string | null;
};

/**
 * Resolves honest provider parameters & pricing tier for `draft` vs `final` video quality.
 * Never fabricates a price discount when a provider has no distinct low-resolution billing tier.
 */
export function resolveVideoQualityTierSpec(input: {
  protocol: string;
  modelId: string;
  tier: VideoQualityTier;
}): VideoQualityTierSpec {
  const tier = input.tier;
  if (input.protocol === "xai-official") {
    return { tier, nativeDraftSupported: true, pricingResolution: tier === "draft" ? "480p" : "720p",
      notice: tier === "draft" ? "xAI 草稿请求 480p，API 独立计费。" : "xAI 请求 720p，API 独立计费。" };
  }
  if (input.protocol === "gemini-official" && input.modelId === "gemini-omni-1.2-flash") {
    return {
      tier,
      nativeDraftSupported: true,
      pricingResolution: tier === "draft" ? "360p" : "720p",
      notice: tier === "draft" ? "Omni 草稿将请求 360p。费用按 Google 实际用量计算。" : null,
    };
  }
  if (input.protocol === "seedance-video") {
    return {
      tier,
      nativeDraftSupported: true,
      seedanceResolution: tier === "draft" ? "480p" : "1080p",
      pricingResolution: tier === "draft" ? "480p" : "1080p",
      notice:
        tier === "draft"
          ? "样片预演档：向即梦 Seedance 请求 480p 低成本快速验调度，定剪后可一键筛选升档为 1080p 成片。"
          : null,
    };
  }
  if (input.protocol === "kling-video") {
    return {
      tier,
      nativeDraftSupported: true,
      klingMode: tier === "draft" ? "std" : "pro",
      pricingResolution: tier === "draft" ? "480p" : "1080p",
      notice:
        tier === "draft"
          ? "样片预演档：向可灵请求 std 标准快验档（低单价），定剪后可一键筛选升档为 pro 成片。"
          : null,
    };
  }
  if (input.protocol === "comfy-worker") {
    return {
      tier,
      nativeDraftSupported: true,
      seedanceResolution: tier === "draft" ? "480p" : "1080p",
      pricingResolution: tier === "draft" ? "480p" : "1080p",
      notice: tier === "draft" ? "样片预演档：向 ComfyUI Worker 请求 480p 快速采样。" : null,
    };
  }
  return {
    tier,
    nativeDraftSupported: false,
    pricingResolution: undefined,
    notice:
      tier === "draft"
        ? "当前视频模型不区分独立低清计费档，将按该模型标准分辨率与标准单价出片（已标记为样片以便后续筛选升档）。"
        : null,
  };
}

/**
 * Eliminates both truncated dialogue AND 2–4s frozen statue tails when adopting a provider-bucketed
 * video take (e.g. 7s Seedance / 10s Kling) onto a speech-paced shot (e.g. 5.8s + 0.35s = 6.2s),
 * without overwriting any user-authored manual sub-clip trim (`trimInSec > 0 || trimOutSec > 0`).
 */
export function computeAutoTrimOnVideoAdoption(input: {
  shotDurationSec: number;
  trimInSec: number;
  trimOutSec: number;
  speechDurationSec: number | null | undefined;
  speechOffsetSec?: number;
  tailPadSec?: number;
  videoDurationSec: number | null | undefined;
}): { nextDurationSec: number; nextTrimOutSec: number } | null {
  const videoDur = Number(input.videoDurationSec ?? 0);
  const speechDur = Number(input.speechDurationSec ?? 0);
  if (!Number.isFinite(videoDur) || videoDur <= 0.5) return null;
  if (!Number.isFinite(speechDur) || speechDur <= 0.1) return null;
  if (input.trimInSec > 0.01 || input.trimOutSec > 0.01) return null;

  const speechTarget = computeAnimaticTargetDurationSec({
    speechDurationSec: speechDur,
    speechOffsetSec: input.speechOffsetSec,
    tailPadSec: input.tailPadSec,
  });
  const desiredPlaySec = Number(Math.max(input.shotDurationSec, speechTarget).toFixed(2));
  if (videoDur > desiredPlaySec + 0.15) {
    return {
      nextDurationSec: desiredPlaySec,
      nextTrimOutSec: desiredPlaySec,
    };
  }
  if (input.shotDurationSec < speechTarget - 0.05 && videoDur >= speechTarget - 0.05) {
    const clamped = Number(Math.min(videoDur, speechTarget).toFixed(2));
    return {
      nextDurationSec: clamped,
      nextTrimOutSec: videoDur > clamped + 0.15 ? clamped : 0,
    };
  }
  return null;
}

type TierEvidence = { jobId?: string | null; providerInfo?: string; width?: number | null; height?: number | null };

export function describeVideoTier(take: TierEvidence | null | undefined, jobTier?: VideoQualityTier) {
  if (!take) return { draft: false, label: "无采用视频" };
  const tag = take.providerInfo?.trim().match(/\[tier:(draft|final)\]$/i)?.[1]?.toLowerCase();
  if (take.jobId) {
    if (!jobTier || (tag && tag !== jobTier)) return { draft: false, label: "原任务档位缺失或冲突，不列入升档" };
    return { draft: jobTier === "draft", label: (jobTier === "draft" ? "样片任务 " : "正式任务 ") + take.jobId };
  }
  if (tag) return { draft: tag === "draft", label: tag === "draft" ? "任务标记为样片" : "任务标记为正式档" };
  const shortSide = Math.min(take.width ?? 0, take.height ?? 0);
  return { draft: false, label: shortSide > 0 && shortSide <= 540
    ? "短边 " + shortSide + "px，低清但无样片凭据，不列入升档" : "无明确档位，不列入升档" };
}

export function isDraftVideoTake(take: TierEvidence | null | undefined, jobTier?: VideoQualityTier): boolean {
  return describeVideoTier(take, jobTier).draft;
}
