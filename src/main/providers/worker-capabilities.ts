import {
  clearWorkerCapabilitiesV2, parseWorkerHealthV2, registryCacheKey, WORKER_CAPS_V1, WORKER_CAPS_V2,
} from "./worker-capability-registry";

export type WorkerControlChannel = "depth" | "openpose" | "canny" | "control_video";
type ControlChannels = Record<WorkerControlChannel, boolean>;
const NO_CONTROLS: ControlChannels = { depth: false, openpose: false, canny: false, control_video: false };

type Video = { kind: "video"; firstFrame: boolean; referenceImages: boolean; referenceVideo: boolean; controls: ControlChannels };
type Capability = Video | { kind: "image"; text: boolean; reference: boolean; controls: ControlChannels };
const cache = new Map<string, { expiresAt: number; models: Map<string, Capability> }>();

function isId(id: unknown): id is string {
  return typeof id === "string" && !!id && id.trim() === id;
}

function controlsFromPasses(passes?: readonly string[]): ControlChannels {
  if (!passes || passes.length === 0) return NO_CONTROLS;
  return {
    depth: passes.includes("depth"),
    openpose: passes.includes("openpose"),
    canny: passes.includes("canny"),
    control_video: false,
  };
}

/** Resolve only inputs the desktop can encode and the matching Worker endpoint accepts. */
export function rememberWorkerCapabilities(
  baseUrl: string, apiKey: string, raw: unknown, readyModels?: string[],
): string[] {
  const key = registryCacheKey(baseUrl, apiKey);
  cache.delete(key);
  clearWorkerCapabilitiesV2(baseUrl, apiKey);
  if (!raw || typeof raw !== "object") return [];
  const value = raw as { version?: unknown; models?: unknown; modelDescriptors?: unknown };
  const models = new Map<string, Capability>();
  if (value.version === WORKER_CAPS_V1 && Array.isArray(value.models)) {
    for (const item of value.models) {
      if (!item || typeof item !== "object") return [];
      const { id, video_inputs: slots } = item as { id?: unknown; video_inputs?: unknown };
      if (!isId(id) || models.has(id) || !Array.isArray(slots) || !slots.every(isId)) return [];
      models.set(id, {
        kind: "video", firstFrame: slots.includes("image_base64"),
        referenceImages: slots.includes("reference_images"), referenceVideo: slots.includes("reference_video_base64"),
        controls: {
          depth: slots.includes("depth_video_base64"),
          openpose: slots.includes("openpose_video_base64"),
          canny: slots.includes("canny_video_base64"),
          control_video: slots.includes("control_video_base64"),
        },
      });
    }
  } else if (value.version === WORKER_CAPS_V2 && readyModels && Array.isArray(value.modelDescriptors)) {
    // The shipped v2 schema forbids extra fields in VideoSubmitRequest unless explicitly declared via supportedControlPasses.
    // Global reference flags include dry-run and non-ready models and cannot grant slots.
    const descriptors = parseWorkerHealthV2(value)?.modelDescriptors;
    if (!descriptors || !value.modelDescriptors.every(d => d && isId(d.id) && isId(d.capability))) return [];
    for (const d of descriptors) {
      const controls = controlsFromPasses(d.supportedControlPasses);
      if (d.capability === "video" && d.supportedModes.includes("first_frame")) {
        models.set(d.id, { kind: "video", firstFrame: true, referenceImages: false, referenceVideo: false, controls });
      } else if (d.capability === "image") {
        const text = d.supportedModes.includes("text2img");
        const reference = d.supportedModes.includes("img2img") && d.supportsReferenceImages && d.maxReferenceImages >= 1;
        if (text || reference) models.set(d.id, { kind: "image", text, reference, controls });
      }
    }
  }
  const ready = readyModels ?? [...models.keys()];
  if (!ready.every(isId) || new Set(ready).size !== ready.length) return [];
  const eligible = new Map<string, Capability>();
  for (const id of ready) {
    const cap = models.get(id);
    if (cap && (cap.kind === "image" || cap.firstFrame || cap.referenceImages || cap.referenceVideo))
      eligible.set(id, cap);
  }
  if (eligible.size) cache.set(key, { expiresAt: Date.now() + 5 * 60_000, models: eligible });
  return [...eligible.keys()];
}

function currentModel(baseUrl: string, apiKey: string, modelId: string): Capability | null {
  const key = registryCacheKey(baseUrl, apiKey);
  const entry = cache.get(key);
  if (!entry || entry.expiresAt <= Date.now()) { cache.delete(key); return null; }
  return entry.models.get(modelId) ?? null;
}

export function getWorkerCapabilities(baseUrl: string, apiKey: string, modelId: string) {
  const cap = currentModel(baseUrl, apiKey, modelId);
  if (cap?.kind !== "video") return null;
  return { referenceImages: cap.referenceImages, referenceVideo: cap.referenceVideo };
}

export function workerSupportsControlChannel(
  baseUrl: string,
  apiKey: string,
  modelId: string,
  kind: "image" | "video",
  channel: WorkerControlChannel,
): boolean {
  const cap = currentModel(baseUrl, apiKey, modelId);
  if (!cap || cap.kind !== kind) return false;
  return Boolean(cap.controls[channel]);
}

export function assertWorkerImage(input: {
  baseUrl: string; apiKey: string; modelId: string; referenceImageBase64?: string | null;
}): void {
  const cap = currentModel(input.baseUrl, input.apiKey, input.modelId);
  if (cap?.kind !== "image")
    throw new Error("Worker 图像能力待核或已过期，请在模型中心刷新目录并重新确认。");
  if (input.referenceImageBase64 ? !cap.reference : !cap.text)
    throw new Error("Worker 未声明此模型支持本次图像输入，请更换工作流并刷新目录。");
}

export function workerVideoCapabilityError(baseUrl: string, apiKey: string, modelId: string, input: {
  videoGenMode?: string; referenceItems?: readonly unknown[]; referenceVideoMediaPath?: string | null;
  hasReferenceVideo?: boolean; hasPrimary?: boolean;
}): string | null {
  const mode = input.videoGenMode ?? "first_frame";
  if (mode === "first_last") return "Worker 当前没有独立的尾帧槽，请明确改选后重新确认。";
  const cap = currentModel(baseUrl, apiKey, modelId);
  if (cap?.kind !== "video")
    return "Worker 视频契约未验证或已过期，请在模型中心刷新目录后重新确认，首帧图生也需验证。";
  const video = !!(input.referenceVideoMediaPath || input.hasReferenceVideo);
  if (mode === "first_frame") {
    if (video) return "参考视频与首帧模式不一致，请重新确认。";
    return cap.firstFrame ? null : "Worker 未声明支持首帧图生，请更换工作流并刷新目录。";
  }
  if (mode !== "multimodal_ref") return "Worker 不支持此输入方式，请重新选择。";
  const count = input.referenceItems?.length ?? 0;
  if (count > 6) return "Worker 当前仅可确认 6 张参考图，请减少后重新确认。";
  if (!count && !video) return "多参考模式缺少可发送的图片或视频，请重新确认。";
  if ((count && !cap.referenceImages) || ((count || input.hasPrimary) && !cap.firstFrame) || (video && !cap.referenceVideo))
    return "Worker 未声明接受本次完整参考输入，请刷新目录或改选首帧图生并重新确认。";
  return null;
}
