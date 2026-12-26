import { createHash } from "node:crypto";

type WorkerCapability = { referenceImages: boolean; referenceVideo: boolean };
const cache = new Map<string, { expiresAt: number; models: Map<string, WorkerCapability> }>();
const cacheKey = (baseUrl: string, apiKey: string) => createHash("sha256").update(JSON.stringify([baseUrl.trim().replace(/\/+$/, ""), apiKey])).digest("hex");

/** Provider-declared capability contract. It is scoped to endpoint and credential and expires. */
export function rememberWorkerCapabilities(baseUrl: string, apiKey: string, raw: unknown): void {
  const key = cacheKey(baseUrl, apiKey);
  cache.delete(key);
  if (!raw || typeof raw !== "object") return;
  const value = raw as { version?: unknown; models?: unknown };
  if (value.version !== "aivora-worker-capabilities-v1" || !Array.isArray(value.models)) return;
  const models = new Map<string, WorkerCapability>();
  for (const item of value.models) {
    if (!item || typeof item !== "object") continue;
    const model = item as { id?: unknown; video_inputs?: unknown };
    if (typeof model.id !== "string" || !Array.isArray(model.video_inputs)) continue;
    if (models.has(model.id)) return; // Conflicting declarations must not silently grant slots.
    models.set(model.id, { referenceImages: model.video_inputs.includes("reference_images"), referenceVideo: model.video_inputs.includes("reference_video_base64") });
  }
  cache.set(key, { expiresAt: Date.now() + 5 * 60_000, models });
}

export function getWorkerCapabilities(baseUrl: string, apiKey: string, modelId: string): WorkerCapability | null {
  const key = cacheKey(baseUrl, apiKey);
  const entry = cache.get(key);
  if (!entry || entry.expiresAt <= Date.now()) { cache.delete(key); return null; }
  return entry.models.get(modelId) ?? null;
}

export function workerVideoCapabilityError(baseUrl: string, apiKey: string, modelId: string, input: { videoGenMode?: string; referenceItems?: readonly unknown[]; referenceVideoMediaPath?: string | null }): string | null {
  const mode = input.videoGenMode ?? "first_frame";
  if (mode === "first_last") return "Worker 未证明支持首尾帧桥接，请重新选择。";
  if (mode !== "multimodal_ref") return input.referenceVideoMediaPath ? "参考视频与首帧模式不一致，请重新确认。" : null;
  if ((input.referenceItems?.length ?? 0) > 6) return "Worker 当前仅可确认 6 张参考图，请减少后重新确认。";
  const capability = getWorkerCapabilities(baseUrl, apiKey, modelId);
  if (!capability || ((input.referenceItems?.length ?? 0) > 0 && !capability.referenceImages) || (input.referenceVideoMediaPath && !capability.referenceVideo)) return "Worker 能力未知或已过期，请重新测试连接或改选首帧图生并重新确认。";
  return null;
}
