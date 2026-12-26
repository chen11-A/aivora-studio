import { createHash } from "node:crypto";
import {
  findOpenSourceComplianceNotice,
  inferVramTierFromMb,
  modelSupportsCapabilityMode,
  ModelDescriptorSchema,
  VramTierSchema,
  WorkerCapabilitiesV2Schema,
  type ModelDescriptor,
  type OpenSourceModelComplianceNotice,
  type VramTier,
  type WorkerCapabilitiesV2,
} from "../../shared/model-capabilities";
import type { CapabilityKey } from "../../shared/types/provider";

const DEFAULT_TTL_MS = 5 * 60_000;
export const WORKER_CAPS_V1 = "aivora-worker-capabilities-v1";
export const WORKER_CAPS_V2 = "aivora-worker-capabilities-v2";
const capabilityRegistryCache = new Map<string, { expiresAt: number; capabilities: WorkerCapabilitiesV2 }>();

export function registryCacheKey(baseUrl: string, apiKey: string): string {
  return createHash("sha256")
    .update(JSON.stringify([baseUrl.trim().replace(/\/+$/, ""), apiKey]))
    .digest("hex");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringListOrUndefined(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function parseDescriptors(rawList: unknown): ModelDescriptor[] | undefined {
  if (!Array.isArray(rawList)) return undefined;
  const descriptors: ModelDescriptor[] = [];
  for (const rawItem of rawList) {
    const parsed = ModelDescriptorSchema.safeParse(rawItem);
    if (!parsed.success) continue;
    const item = parsed.data;
    const compliance = findOpenSourceComplianceNotice(item.id);
    descriptors.push({
      ...item,
      vramTier: item.vramTier ?? compliance?.vramTier,
      minVramMb: item.minVramMb ?? compliance?.minVramMb,
      commercialSafe: item.commercialSafe ?? compliance?.commercialSafe,
      licenseNote: item.licenseNote ?? compliance?.license,
    });
  }
  return descriptors;
}

function extractLegacyVideoInputFlags(rawCaps: Record<string, unknown> | null): {
  referenceImages: boolean;
  referenceVideo: boolean;
} {
  if (!rawCaps || !Array.isArray(rawCaps.models)) {
    return { referenceImages: false, referenceVideo: false };
  }
  let referenceImages = false;
  let referenceVideo = false;
  for (const item of rawCaps.models) {
    const rec = asRecord(item);
    if (!rec || !Array.isArray(rec.video_inputs)) continue;
    if (rec.video_inputs.includes("reference_images")) referenceImages = true;
    if (rec.video_inputs.includes("reference_video_base64")) referenceVideo = true;
  }
  return { referenceImages, referenceVideo };
}

/**
 * Parses `/aivora/health` (or its `aivora_capabilities` payload) into `WorkerCapabilitiesV2`.
 * Preserves backward compatibility with v1 `referenceImages` / `referenceVideo` and `models[].video_inputs`.
 */
export function parseWorkerHealthV2(raw: unknown): WorkerCapabilitiesV2 | null {
  const response = asRecord(raw);
  if (!response || response.ok === false || response.comfy_reachable === false) return null;
  // A health envelope may mirror the descriptor fields. Only its versioned payload is authoritative.
  const nestedCaps = asRecord(response.aivora_capabilities);
  if ("aivora_capabilities" in response && !nestedCaps) return null;
  const root = nestedCaps ?? response;
  if (root.version !== undefined && root.version !== WORKER_CAPS_V1 && root.version !== WORKER_CAPS_V2) return null;
  if (nestedCaps && !root.version) return null;

  const rawDescriptors = root.modelDescriptors;
  const modelDescriptors = parseDescriptors(rawDescriptors);
  if (rawDescriptors !== undefined && (!Array.isArray(rawDescriptors) || !modelDescriptors ||
      modelDescriptors.length !== rawDescriptors.length ||
      new Set(modelDescriptors.map(item => item.id)).size !== modelDescriptors.length)) return null;

  const rawTtsModels = root.ttsModels ?? root.tts_models;
  const ttsModels = stringListOrUndefined(rawTtsModels);

  const rawLipsyncModels = root.lipsyncModels ?? root.lipsync_models;
  const lipsyncModels = stringListOrUndefined(rawLipsyncModels);

  const rawVramMb = root.vramMb ?? root.vram_mb;
  const vramMb =
    typeof rawVramMb === "number" && Number.isFinite(rawVramMb) && rawVramMb >= 0
      ? Math.round(rawVramMb)
      : undefined;

  const rawVramTier = root.vramTier ?? root.vram_tier;
  const parsedTier = VramTierSchema.safeParse(rawVramTier);
  const vramTier: VramTier | undefined = parsedTier.success
    ? parsedTier.data
    : (inferVramTierFromMb(vramMb) ?? undefined);

  const rawOpticalBridge = root.supportsOpticalBridge ?? root.supports_optical_bridge;
  const supportsOpticalBridge = typeof rawOpticalBridge === "boolean" ? rawOpticalBridge : undefined;

  const legacyFlags = extractLegacyVideoInputFlags(root);
  const explicitRefImages = root.referenceImages;
  const explicitRefVideo = root.referenceVideo;

  const referenceImages =
    typeof explicitRefImages === "boolean"
      ? explicitRefImages
      : Boolean(modelDescriptors?.some((d) => d.supportsReferenceImages) || legacyFlags.referenceImages);
  const referenceVideo =
    typeof explicitRefVideo === "boolean"
      ? explicitRefVideo
      : Boolean(modelDescriptors?.some((d) => d.supportsReferenceVideo) || legacyFlags.referenceVideo);

  const parsed = WorkerCapabilitiesV2Schema.safeParse({
    referenceImages,
    referenceVideo,
    ...(ttsModels !== undefined ? { ttsModels } : {}),
    ...(lipsyncModels !== undefined ? { lipsyncModels } : {}),
    ...(vramMb !== undefined ? { vramMb } : {}),
    ...(vramTier !== undefined ? { vramTier } : {}),
    ...(supportsOpticalBridge !== undefined ? { supportsOpticalBridge } : {}),
    ...(modelDescriptors !== undefined ? { modelDescriptors } : {}),
  });

  return parsed.success ? parsed.data : null;
}

export function rememberWorkerCapabilitiesV2(
  baseUrl: string,
  apiKey: string,
  raw: unknown,
  ttlMs = DEFAULT_TTL_MS,
): WorkerCapabilitiesV2 | null {
  const key = registryCacheKey(baseUrl, apiKey);
  capabilityRegistryCache.delete(key);
  const root = asRecord(raw);
  const payload = asRecord(root?.aivora_capabilities) ?? root;
  if (payload?.version !== WORKER_CAPS_V2 && payload?.version !== WORKER_CAPS_V1) return null;
  const parsed = parseWorkerHealthV2(raw);
  if (!parsed) return null;
  capabilityRegistryCache.set(key, {
    expiresAt: Date.now() + Math.max(1, ttlMs),
    capabilities: parsed,
  });
  return parsed;
}

export function getWorkerCapabilitiesV2(baseUrl: string, apiKey: string): WorkerCapabilitiesV2 | null {
  const key = registryCacheKey(baseUrl, apiKey);
  const entry = capabilityRegistryCache.get(key);
  if (!entry || entry.expiresAt <= Date.now()) {
    capabilityRegistryCache.delete(key);
    return null;
  }
  return entry.capabilities;
}

export function clearWorkerCapabilitiesV2(baseUrl: string, apiKey: string): void {
  capabilityRegistryCache.delete(registryCacheKey(baseUrl, apiKey));
}

export type WorkerModelComplianceReport = {
  modelId: string;
  known: boolean;
  commercialSafe: boolean;
  severity: "ok" | "warning" | "unknown";
  license: string | null;
  summary: string;
  vramRequiredMb: number | null;
  vramWarning: string | null;
  notice: OpenSourceModelComplianceNotice | null;
};

export function evaluateWorkerModelCompliance(
  modelId: string,
  workerVramMb?: number | null,
): WorkerModelComplianceReport {
  const notice = findOpenSourceComplianceNotice(modelId);
  if (!notice) {
    return {
      modelId,
      known: false,
      commercialSafe: false,
      severity: "unknown",
      license: null,
      summary: `未登记开源许可证的自定义模型「${modelId}」，商用前请人工核对权重协议。`,
      vramRequiredMb: null,
      vramWarning: null,
      notice: null,
    };
  }

  const vramWarning =
    workerVramMb !== null &&
    workerVramMb !== undefined &&
    Number.isFinite(workerVramMb) &&
    workerVramMb > 0 &&
    workerVramMb < notice.minVramMb
      ? `当前 Worker 显存 ${Math.round(workerVramMb)}MB 低于 ${notice.displayName} 推荐门槛 ${notice.minVramMb}MB（${notice.vramTier}）。`
      : null;

  return {
    modelId,
    known: true,
    commercialSafe: notice.commercialSafe,
    severity: notice.severity === "warning" || vramWarning ? "warning" : "ok",
    license: notice.license,
    summary: vramWarning ? `${notice.summary} ${vramWarning}` : notice.summary,
    vramRequiredMb: notice.minVramMb,
    vramWarning,
    notice,
  };
}

export function evaluateWorkerHealthCompliance(
  caps: WorkerCapabilitiesV2,
  extraModelIds: ReadonlyArray<string> = [],
): {
  reports: WorkerModelComplianceReport[];
  warnings: WorkerModelComplianceReport[];
  commercialSafeAll: boolean;
} {
  const modelIds = new Set<string>();
  for (const d of caps.modelDescriptors ?? []) modelIds.add(d.id);
  for (const m of caps.ttsModels ?? []) modelIds.add(m);
  for (const m of caps.lipsyncModels ?? []) modelIds.add(m);
  for (const m of extraModelIds) {
    if (m.trim()) modelIds.add(m.trim());
  }

  const reports = [...modelIds].map((id) => evaluateWorkerModelCompliance(id, caps.vramMb));
  const warnings = reports.filter((r) => r.severity === "warning");
  const commercialSafeAll = reports.every((r) => r.commercialSafe);
  return { reports, warnings, commercialSafeAll };
}

export function checkWorkerCapabilityMode(
  caps: WorkerCapabilitiesV2 | null,
  modelId: string,
  requiredCapability: CapabilityKey,
  requiredMode?: string,
): { supported: boolean | null; reason?: string } {
  if (!caps) {
    return { supported: null, reason: "Worker 能力未探测或已过期，请先刷新连接。" };
  }

  const descriptorHit = caps.modelDescriptors?.find((d) => d.id === modelId);
  if (descriptorHit) {
    if (requiredMode && !descriptorHit.supportedModes.includes(requiredMode))
      return { supported: false, reason: `模型「${modelId}」未声明支持 ${requiredMode}。` };
    const descriptorMatchesTts = requiredCapability === "tts" && descriptorHit.capability === "speech";
    const descriptorMatchesScript = requiredCapability === "script" && descriptorHit.capability === "text";
    if (descriptorMatchesTts || descriptorMatchesScript) return { supported: true };

    const descriptorVerdict = modelSupportsCapabilityMode(
      caps.modelDescriptors,
      modelId,
      requiredCapability,
      requiredMode,
    );
    if (descriptorVerdict !== null) {
      if (!descriptorVerdict) {
        return {
          supported: false,
          reason: `模型「${modelId}」不支持能力 ${requiredCapability}${requiredMode ? ` (${requiredMode})` : ""}。`,
        };
      }
      return { supported: true };
    }
  }

  if (requiredCapability === "tts") {
    const ok = Boolean(caps.ttsModels?.includes(modelId));
    return ok ? { supported: true } : { supported: false, reason: `Worker 未启用 TTS 模型「${modelId}」。` };
  }
  if (requiredCapability === "lipsync") {
    const ok = Boolean(caps.lipsyncModels?.includes(modelId));
    return ok ? { supported: true } : { supported: false, reason: `Worker 未启用口型模型「${modelId}」。` };
  }
  if (requiredCapability === "video") {
    if (requiredMode === "optical_bridge" || requiredMode === "vfi") {
      return { supported: false, reason: "Worker 未声明该模型的光流补帧/转场桥接能力。" };
    }
    if (requiredMode === "multimodal_ref") {
      return { supported: false, reason: "Worker 未声明该模型支持多参考输入。" };
    }
  }
  return { supported: null };
}
