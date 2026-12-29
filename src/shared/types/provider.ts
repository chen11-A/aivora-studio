import { matchesOpenAiEndpoint } from "../openai-catalog";
import { z } from "zod";
import { ModelDescriptorSchema, VramTierSchema } from "../model-capabilities";

export const OAuthProviderIdSchema = z.enum(["chatgpt-web", "grok-web"]);
export type OAuthProviderId = z.infer<typeof OAuthProviderIdSchema>;

/** Only text output via Responses is wired for Sign in with ChatGPT. */
export function isChatGptScriptModel(modelId: string): boolean {
  return Boolean(modelId.trim()) && !/image|dall[\s_-]?e|flux|sora|video|audio|speech|voice|tts|whisper|transcri|realtime|embedding|moderation|music/i.test(modelId);
}

export const CHATGPT_MEDIA_UNSUPPORTED = "ChatGPT 登录仅用于文本创作，生成图片、视频或音频需要单独支持该用途的服务。";

export const OAuthAccountStatusSchema = z.enum([
  "disconnected",
  "awaiting_browser",
  "connected",
  "expired",
  "entitlement_denied",
]);
export type OAuthAccountStatus = z.infer<typeof OAuthAccountStatusSchema>;

// An absent catalog means an older cache, which may contain only bundled defaults.
export const AccountCatalogSchema = z.object({
  fetchedAt: z.string().datetime(),
  listedCount: z.number().int().nonnegative(),
  excludedNames: z.record(z.string()).optional(),
  names: z.record(z.string()),
  imageInputs: z.record(z.enum(["declared", "unsupported", "unknown"])).optional(),
});
export type AccountCatalog = z.infer<typeof AccountCatalogSchema>;

export const OAuthAccountViewSchema = z.object({
  providerId: OAuthProviderIdSchema,
  displayName: z.string(),
  status: OAuthAccountStatusSchema,
  accountLabel: z.string().nullable(),
  models: z.array(z.string()),
  catalog: AccountCatalogSchema.optional(),
  note: z.string().nullable(),
  updatedAt: z.string().nullable(),
});
export type OAuthAccountView = z.infer<typeof OAuthAccountViewSchema>;

export const CustomProviderProtocolSchema = z.enum([
  "gemini-official",
  "xai-official",
  "openai-chat",
  "openai-image",
  "openai-tts",
  "kling-video",
  "seedance-video",
  "comfy-worker",
  "fal-3d",
  "tripo-3d",
  "hunyuan-3d",
  "fish-tts",
  "elevenlabs-tts",
  "cosyvoice-worker",
  "lipsync-cloud",
  "lipsync-worker",
  "sts-elevenlabs",
  "sts-seedvc-worker",
]);
export type CustomProviderProtocol = z.infer<typeof CustomProviderProtocolSchema>;

export const ProviderPurposeSchema = z.enum(["general", "video-only"]);
export type ProviderPurpose = z.infer<typeof ProviderPurposeSchema>;
export const GEMINI_OFFICIAL_BASE_URL = "https://generativelanguage.googleapis.com";
export const GEMINI_OMNI_VIDEO_MODEL = "gemini-omni-1.2-flash";

type ProviderScope = {
  purpose?: ProviderPurpose;
  name: string;
  protocol: string;
  baseUrl: string;
  models: readonly string[];
};

export function isOmniVideoConfig(provider: ProviderScope): boolean {
  return provider.protocol === "gemini-official" &&
    provider.baseUrl.replace(/\/+$/, "") === GEMINI_OFFICIAL_BASE_URL &&
    provider.models.length === 1 && provider.models[0] === GEMINI_OMNI_VIDEO_MODEL;
}

export function isVideoOnlyProvider(provider: ProviderScope): boolean {
  // Old versions stored this exact preset without a purpose. A Gemini protocol or model alone
  // does not imply the user chose to restrict a general-purpose connection.
  return provider.purpose === "video-only" || (provider.purpose === undefined &&
    provider.name === "Google Gemini · Omni 视频" && isOmniVideoConfig(provider));
}

export function allowsProviderUse(provider: ProviderScope, capability: string | undefined, modelId: string): boolean {
  if (!matchesOpenAiEndpoint(provider.protocol, provider.baseUrl, modelId)) return false;
  return !isVideoOnlyProvider(provider) ||
    (capability === "video" && isOmniVideoConfig(provider) && modelId === GEMINI_OMNI_VIDEO_MODEL);
}

export const ProviderConfigViewSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  protocol: CustomProviderProtocolSchema,
  purpose: ProviderPurposeSchema.optional(),
  baseUrl: z.string().url(),
  models: z.array(z.string().min(1)),
  catalogModels: z.array(z.string()).optional(),
  voiceIds: z.array(z.string()).optional(),
  catalogCheckedAt: z.string().datetime().optional(),
  catalogError: z.string().optional(),
  workerCapabilities: z
    .record(
      z.object({
        referenceImages: z.boolean(),
        referenceVideo: z.boolean(),
        ttsModels: z.array(z.string()).optional(),
        lipsyncModels: z.array(z.string()).optional(),
        vramMb: z.number().int().min(0).optional(),
        vramTier: VramTierSchema.optional(),
        supportsOpticalBridge: z.boolean().optional(),
        modelDescriptors: z.array(ModelDescriptorSchema).optional(),
      }),
    )
    .optional(),
  hasSecret: z.boolean(),
  keyHint: z.string().nullable(),
  enabled: z.boolean(),
  lastTestOk: z.boolean().nullable(),
  lastTestMessage: z.string().nullable(),
  updatedAt: z.string(),
});
export type ProviderConfigView = z.infer<typeof ProviderConfigViewSchema>;

export function isMusicProviderModel(provider: ProviderConfigView, modelId: string): boolean {
  return provider.protocol === "gemini-official" && provider.enabled && provider.hasSecret &&
    !isVideoOnlyProvider(provider) && !!provider.catalogModels?.includes(modelId) && provider.models.includes(modelId) && /^lyria(?:[._-]|$)/i.test(modelId);
}

export const HttpBaseUrlSchema = z
  .string()
  .trim()
  .url("请输入有效的接口地址（http/https）")
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0;
    } catch {
      return false;
    }
  }, "接口地址仅支持 http:// 或 https:// 协议")
  // Adapters append paths to this base. Query names vary across providers.
  .refine((value) => {
    try {
      const url = new URL(value);
      return !url.username && !url.password && !/[?#]/.test(value);
    } catch {
      return false;
    }
  }, "接口地址不能包含用户名、密码、查询参数或片段。请将密钥填入专用字段。");

export const SaveProviderConfigInputSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "请输入厂家名称").max(80),
  protocol: CustomProviderProtocolSchema,
  purpose: ProviderPurposeSchema.optional(),
  baseUrl: HttpBaseUrlSchema,
  apiKey: z.string().optional(),
  secondaryKey: z.string().optional(),
  models: z.array(z.string().trim().min(1)).default([]),
  enabled: z.boolean().default(true),
});
export type SaveProviderConfigInput = z.infer<typeof SaveProviderConfigInputSchema>;

export const CapabilityKeySchema = z.enum(["script", "image", "video", "tts", "spatial3d", "lipsync", "sts"]);
export type CapabilityKey = z.infer<typeof CapabilityKeySchema>;

export const RouteBindingSchema = z.object({
  source: z.enum(["oauth", "provider"]),
  sourceId: z.string().min(1),
  modelId: z.string().min(1),
});
export type RouteBinding = z.infer<typeof RouteBindingSchema>;

export const ModelRoutingSchema = z.object({
  script: RouteBindingSchema.nullable().default(null),
  image: RouteBindingSchema.nullable().default(null),
  video: RouteBindingSchema.nullable().default(null),
  tts: RouteBindingSchema.nullable().default(null),
  // 可选：旧版本持久化的路由 / 测试夹具没有这些键，视同未配置。
  spatial3d: RouteBindingSchema.nullable().optional(),
  lipsync: RouteBindingSchema.nullable().optional(),
  sts: RouteBindingSchema.nullable().optional(),
});
export type ModelRouting = z.infer<typeof ModelRoutingSchema>;

export const ModelCenterSnapshotSchema = z.object({
  vaultAvailable: z.boolean(),
  oauthAccounts: z.array(OAuthAccountViewSchema),
  providers: z.array(ProviderConfigViewSchema),
  routing: ModelRoutingSchema,
  routingRevision: z.string().optional(),
  unavailableSlots: z.array(CapabilityKeySchema).optional(),
});
export type ModelCenterSnapshot = z.infer<typeof ModelCenterSnapshotSchema>;
