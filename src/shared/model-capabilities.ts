import { z } from "zod";
import type { CapabilityKey } from "./types/provider";

export const VramTierSchema = z.enum(["8gb", "12gb", "24gb"]);
export type VramTier = z.infer<typeof VramTierSchema>;

export const ModelDescriptorSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  capability: z.enum(["image", "video", "speech", "lipsync", "text", "music"]).default("video"),
  supportedModes: z.array(z.string()).default([]),
  supportsReferenceImages: z.boolean().default(false),
  maxReferenceImages: z.number().int().min(0).default(0),
  supportsReferenceVideo: z.boolean().default(false),
  supportsFirstLastFrame: z.boolean().default(false),
  supportsAudioGeneration: z.boolean().default(false),
  supportsMultiShot: z.boolean().default(false),
  supportedControlPasses: z.array(z.enum(["depth", "openpose", "canny"])).optional(),
  vramTier: VramTierSchema.optional(),
  minVramMb: z.number().int().min(0).optional(),
  commercialSafe: z.boolean().optional(),
  licenseNote: z.string().optional(),
});
export type ModelDescriptor = z.infer<typeof ModelDescriptorSchema>;

export const WorkerCapabilitiesV2Schema = z.object({
  referenceImages: z.boolean().default(false),
  referenceVideo: z.boolean().default(false),
  ttsModels: z.array(z.string()).optional(),
  lipsyncModels: z.array(z.string()).optional(),
  vramMb: z.number().int().min(0).optional(),
  vramTier: VramTierSchema.optional(),
  supportsOpticalBridge: z.boolean().optional(),
  modelDescriptors: z.array(ModelDescriptorSchema).optional(),
});
export type WorkerCapabilitiesV2 = z.infer<typeof WorkerCapabilitiesV2Schema>;

export type OpenSourceModelComplianceNotice = {
  modelKey: string;
  displayName: string;
  license: string;
  commercialSafe: boolean;
  severity: "ok" | "warning";
  minVramMb: number;
  vramTier: VramTier;
  summary: string;
};

export const COMMERCIAL_OPENSOURCE_STACK: ReadonlyArray<OpenSourceModelComplianceNotice> = [
  {
    modelKey: "wan2.1-vace",
    displayName: "Wan2.1-VACE",
    license: "Apache-2.0",
    commercialSafe: true,
    severity: "ok",
    minVramMb: 12288,
    vramTier: "12gb",
    summary: "Apache-2.0 商用友好：首尾帧、参考图一致性与局部重绘主线方案。",
  },
  {
    modelKey: "cosyvoice-2.0",
    displayName: "CosyVoice 2.0",
    license: "Apache-2.0",
    commercialSafe: true,
    severity: "ok",
    minVramMb: 8192,
    vramTier: "8gb",
    summary: "Apache-2.0 商用友好：流式与零样本中英文克隆配音。",
  },
  {
    modelKey: "gpt-sovits",
    displayName: "GPT-SoVITS",
    license: "MIT",
    commercialSafe: true,
    severity: "ok",
    minVramMb: 8192,
    vramTier: "8gb",
    summary: "MIT 商用友好：少样本角色声纹持久化与情感配音。",
  },
  {
    modelKey: "musetalk-1.5",
    displayName: "MuseTalk 1.5",
    license: "MIT",
    commercialSafe: true,
    severity: "ok",
    minVramMb: 8192,
    vramTier: "8gb",
    summary: "MIT 商用友好：高频 2D 口型同步执行器。",
  },
  {
    modelKey: "rife-v4.25",
    displayName: "RIFE v4.25",
    license: "MIT",
    commercialSafe: true,
    severity: "ok",
    minVramMb: 6144,
    vramTier: "8gb",
    summary: "MIT 商用友好：高速补帧与 3D 光流转场桥接。",
  },
  {
    modelKey: "f5-tts",
    displayName: "F5-TTS",
    license: "CC-BY-NC-4.0",
    commercialSafe: false,
    severity: "warning",
    minVramMb: 8192,
    vramTier: "8gb",
    summary: "黄色合规警告：F5-TTS 含 CC-BY-NC 非商用条款，仅建议个人测试，商用请切换 CosyVoice 2.0 / GPT-SoVITS。",
  },
  {
    modelKey: "fish-speech",
    displayName: "Fish-Speech",
    license: "CC-BY-NC-SA-4.0",
    commercialSafe: false,
    severity: "warning",
    minVramMb: 8192,
    vramTier: "8gb",
    summary: "黄色合规警告：Fish-Speech 权重受 CC-BY-NC-SA 非商用限制，商用项目请改用 CosyVoice 2.0。",
  },
  {
    modelKey: "hunyuan-video",
    displayName: "HunyuanVideo",
    license: "Tencent Community License",
    commercialSafe: false,
    severity: "warning",
    minVramMb: 24576,
    vramTier: "24gb",
    summary: "黄色合规与区域限制警告：HunyuanVideo 存在 EU/UK/KR 区域与月活条款限制且需 >=24GB 显存。",
  },
];

export function findOpenSourceComplianceNotice(modelId: string): OpenSourceModelComplianceNotice | null {
  const normalized = modelId.trim().toLowerCase();
  if (!normalized) return null;
  for (const item of COMMERCIAL_OPENSOURCE_STACK) {
    if (normalized.includes(item.modelKey) || normalized.includes(item.displayName.toLowerCase())) {
      return item;
    }
  }
  if (normalized.includes("wan2.1") || normalized.includes("vace")) return COMMERCIAL_OPENSOURCE_STACK[0] ?? null;
  if (normalized.includes("cosyvoice")) return COMMERCIAL_OPENSOURCE_STACK[1] ?? null;
  if (normalized.includes("sovits")) return COMMERCIAL_OPENSOURCE_STACK[2] ?? null;
  if (normalized.includes("musetalk")) return COMMERCIAL_OPENSOURCE_STACK[3] ?? null;
  if (normalized.includes("rife")) return COMMERCIAL_OPENSOURCE_STACK[4] ?? null;
  if (normalized.includes("hunyuan")) return COMMERCIAL_OPENSOURCE_STACK[7] ?? null;
  return null;
}

export function inferVramTierFromMb(vramMb?: number | null): VramTier | null {
  if (!vramMb || !Number.isFinite(vramMb) || vramMb <= 0) return null;
  if (vramMb >= 22000) return "24gb";
  if (vramMb >= 11000) return "12gb";
  return "8gb";
}

export function modelSupportsCapabilityMode(
  descriptors: ReadonlyArray<ModelDescriptor> | undefined,
  modelId: string,
  requiredCapability: CapabilityKey,
  requiredMode?: string,
): boolean | null {
  if (!descriptors || descriptors.length === 0) return null;
  const hit = descriptors.find((d) => d.id === modelId);
  if (!hit) return null;
  if (hit.capability !== requiredCapability) return false;
  if (requiredMode && hit.supportedModes.length > 0) {
    return hit.supportedModes.includes(requiredMode);
  }
  return true;
}
