import type { ProviderName } from "./contracts";
import { isRetiredModelListing } from "./discovery";
import type { RuntimeTask } from "./runtime-store";

const validMoney = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

export interface QuoteParameters {
  readonly maxInputChars?: number;
  readonly maxOutputTokens?: number;
  readonly referenceImageCount?: number;
  readonly durationSec?: number;
  readonly resolution?: "360p" | "480p" | "720p" | "1080p" | "4k";
}

export interface MaxCostQuote {
  readonly provider: ProviderName;
  readonly modelId: string;
  readonly task: RuntimeTask;
  readonly maxMicrosUsd: number;
  readonly currency: "USD";
  readonly priceSource: string;
  readonly expiresAt: number;
}

/**
 * Conservative upper-bound unit prices in USD micros ($1.00 = 1_000_000 micros).
 * Unknown model families return null so automatic/grant-only dispatch refuses rather than guessing.
 */
export function quoteMaxCostCeiling(
  provider: ProviderName,
  modelId: string,
  task: RuntimeTask,
  params: QuoteParameters = {},
  now = Date.now(),
): MaxCostQuote | null {
  if (isRetiredModelListing({ id: modelId }, now)) return null;
  const id = modelId.toLowerCase();
  const expiresAt = now + 10 * 60 * 1000;
  let maxMicrosUsd: number | null = null;
  let priceSource = "";

  if (provider === "google") {
    if (task === "director" && /^gemini-(?:2\.5|3)(?:[.-]|$)/.test(id)) {
      const inTokens = Math.max(2000, Math.ceil((params.maxInputChars ?? 8000) / 2));
      const outTokens = Math.max(1024, params.maxOutputTokens ?? 4096);
      const isPro = id.includes("pro");
      const inRatePer1k = isPro ? 2500 : 400;
      const outRatePer1k = isPro ? 15000 : 3000;
      maxMicrosUsd = Math.ceil((inTokens / 1000) * inRatePer1k + (outTokens / 1000) * outRatePer1k);
      priceSource = "google-gemini-official-ceiling-v1";
    } else if (task === "image" && (/^gemini-(?:2\.5|3)/.test(id) || /^imagen-/.test(id) || /^nano-banana/.test(id))) {
      const refs = Math.min(8, Math.max(0, params.referenceImageCount ?? 0));
      maxMicrosUsd = 80_000 + refs * 5_000;
      priceSource = "google-image-official-ceiling-v1";
    } else if (task === "video" && (/^gemini-omni/.test(id) || /^veo-/.test(id))) {
      const sec = Math.max(3, Math.ceil(params.durationSec ?? 5));
      const perSec = params.resolution === "4k" || params.resolution === "1080p" ? 150_000 : 80_000;
      const refs = Math.min(6, Math.max(0, params.referenceImageCount ?? 0));
      maxMicrosUsd = sec * perSec + refs * 5_000;
      priceSource = "google-omni-video-ceiling-v1";
    } else if (task === "voice" && /^gemini-(?:2\.5|3)/.test(id) && id.includes("tts")) {
      const chars = Math.max(100, params.maxInputChars ?? 400);
      maxMicrosUsd = Math.ceil((chars / 1000) * 20_000);
      priceSource = "google-tts-official-ceiling-v1";
    } else if (task === "speech-alignment" && /^gemini-(?:2\.5|3|transcribe)/.test(id)) {
      const sec = Math.max(5, Math.ceil(params.durationSec ?? 30));
      maxMicrosUsd = sec * 500 + 5_000;
      priceSource = "google-transcribe-ceiling-v1";
    }
  } else if (provider === "openai") {
    if (task === "director" && /^(?:gpt-4\.1|gpt-4o|gpt-5|o3|o4)(?:$|[-_])/.test(id)) {
      const inTokens = Math.max(2000, Math.ceil((params.maxInputChars ?? 8000) / 2));
      const outTokens = Math.max(1024, params.maxOutputTokens ?? 4096);
      const isMini = id.includes("mini") || id.includes("nano");
      const inRatePer1k = isMini ? 600 : 3000;
      const outRatePer1k = isMini ? 2400 : 15000;
      maxMicrosUsd = Math.ceil((inTokens / 1000) * inRatePer1k + (outTokens / 1000) * outRatePer1k);
      priceSource = "openai-responses-ceiling-v1";
    } else if (task === "image" && /^gpt-image-1/.test(id)) {
      maxMicrosUsd = 190_000;
      priceSource = "openai-gpt-image-ceiling-v1";
    } else if (task === "vision" && /^(?:gpt-4\.1|gpt-4o|gpt-5)(?:$|[-_])/.test(id)) {
      const images = Math.max(1, params.referenceImageCount ?? 4);
      maxMicrosUsd = images * 8_000 + 15_000;
      priceSource = "openai-vision-ceiling-v1";
    }
  } else if (provider === "volcengine") {
    if (task === "video" && /(?:seedance|doubao-seedance)/i.test(id)) {
      const sec = Math.max(3, Math.ceil(params.durationSec ?? 5));
      const perSec = params.resolution === "1080p" ? 120_000 : 65_000;
      const refs = Math.min(4, Math.max(0, params.referenceImageCount ?? 0));
      maxMicrosUsd = sec * perSec + refs * 4_000;
      priceSource = "volcengine-seedance-ceiling-v1";
    }
  }

  if (maxMicrosUsd === null || !validMoney(maxMicrosUsd) || maxMicrosUsd <= 0) return null;
  return { provider, modelId, task, maxMicrosUsd, currency: "USD", priceSource, expiresAt };
}

export function parseRetryAfterMs(retryAfterHeader: string | null | undefined, now = Date.now()): number {
  if (!retryAfterHeader) return 15_000;
  const trimmed = retryAfterHeader.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(300_000, Math.max(1_000, Math.ceil(seconds * 1000)));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate) && parsedDate > now) {
    return Math.min(300_000, Math.max(1_000, parsedDate - now));
  }
  return 15_000;
}
