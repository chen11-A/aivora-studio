/**
 * Pure TypeScript Google Gemini Official All-in-One Adapter.
 * Uses the official Gemini Interactions API (`POST /v1beta/interactions`, `GET /v1beta/interactions/{id}`)
 * and Models API (`GET /v1beta/models`) with `x-goog-api-key` authentication.
 * Protocol & PCM-to-WAV wrapping inspired by Apache-2.0 `google-gemini/gemini-api-cli`.
 */
import type { FetchModelsResult } from "../../shared/ipc-contract";
import type { AspectRatio } from "../../shared/types/domain";
import type { ProviderTestResult } from "../../shared/types/jobs";
import { GEMINI_OMNI_VIDEO_MODEL as OMNI_VIDEO_MODEL, type ProviderPurpose } from "../../shared/types/provider";
import { saveContentAddressedBytes } from "../storage/cas-file";
import { fetchGeminiApi, fetchGeminiMediaBytes } from "./gemini-http";
import { supportsSpeechStyle } from "../../shared/speech-style";
import { mapGeminiVoice } from "./speech-voices";
import { checkModelPolicy } from "./model-registry";
export {
  fetchGeminiApi,
  fetchGeminiMediaBytes,
  GEMINI_OFFICIAL_BASE_URL,
} from "./gemini-http";
export {
  downloadVerifiedGeminiVideo,
  pollAndDownloadGeminiVideo,
  queryGeminiVideoTask,
  submitGeminiVideoTask,
  type GeminiVideoQueryResult,
} from "./gemini-video-adapter";

export const GEMINI_CURATED_MODELS = [
  "gemini-4-hydrogen",
  "gemini-nano-banana-2.1",
  OMNI_VIDEO_MODEL,
  "gemini-3.8-flash-tts",
  "lyria-3.5",
];

type InteractionContentBlock = {
  type?: string;
  text?: string;
  data?: string;
  uri?: string;
  mime_type?: string;
  mimeType?: string;
  channels?: number;
  sample_rate?: number;
};

export const DEFAULT_GEMINI_DIRECTOR_MAX_OUTPUT_TOKENS = 8192;

export type GeminiTokenUsage = {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  cachedInputTokens: number;
  totalTokens: number;
};

type InteractionUsagePayload = {
  total_input_tokens?: number;
  total_output_tokens?: number;
  total_thought_tokens?: number;
  total_cached_tokens?: number;
  total_tokens?: number;
};

type LegacyUsageMetadataPayload = {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
};

type InteractionPayload = {
  id?: string;
  status?: string;
  errors?: Array<{ message?: string }>;
  error?: { message?: string };
  outputs?: InteractionContentBlock[];
  steps?: Array<{ content?: InteractionContentBlock[] }>;
  usage?: InteractionUsagePayload;
  usageMetadata?: LegacyUsageMetadataPayload;
};

function parseGeminiTokenUsage(payload: InteractionPayload): GeminiTokenUsage | null {
  const u = payload.usage;
  if (u && typeof u === "object") {
    const inputTokens = Math.max(0, Number(u.total_input_tokens ?? 0) || 0);
    const outputTokens = Math.max(0, Number(u.total_output_tokens ?? 0) || 0);
    const thoughtTokens = Math.max(0, Number(u.total_thought_tokens ?? 0) || 0);
    const cachedInputTokens = Math.max(0, Number(u.total_cached_tokens ?? 0) || 0);
    const totalTokens = Math.max(
      inputTokens + outputTokens + thoughtTokens,
      Number(u.total_tokens ?? 0) || 0,
    );
    if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0 || thoughtTokens > 0) {
      return { inputTokens, outputTokens, thoughtTokens, cachedInputTokens, totalTokens };
    }
  }
  const m = payload.usageMetadata;
  if (m && typeof m === "object") {
    const inputTokens = Math.max(0, Number(m.promptTokenCount ?? 0) || 0);
    const outputTokens = Math.max(0, Number(m.candidatesTokenCount ?? 0) || 0);
    const thoughtTokens = Math.max(0, Number(m.thoughtsTokenCount ?? 0) || 0);
    const cachedInputTokens = Math.max(0, Number(m.cachedContentTokenCount ?? 0) || 0);
    const totalTokens = Math.max(
      inputTokens + outputTokens + thoughtTokens,
      Number(m.totalTokenCount ?? 0) || 0,
    );
    if (totalTokens > 0 || inputTokens > 0 || outputTokens > 0 || thoughtTokens > 0) {
      return { inputTokens, outputTokens, thoughtTokens, cachedInputTokens, totalTokens };
    }
  }
  return null;
}

function diagnoseGeminiHttp(status: number, body: string): string {
  const snippet = body.slice(0, 180).trim();
  if (status === 401 || status === 403) return `Gemini API Key 无效或无权限 (HTTP ${status})`;
  if (status === 404) return `Gemini 接口或模型不存在，请核对模型名 (HTTP 404)`;
  if (status === 429) return `Gemini 接口触发限流或配额不足 (HTTP 429)`;
  return `Gemini 接口返回 HTTP ${status}${snippet ? `：${snippet}` : ""}`;
}

function collectBlocks(payload: InteractionPayload): InteractionContentBlock[] {
  const blocks: InteractionContentBlock[] = [];
  if (Array.isArray(payload.outputs)) blocks.push(...payload.outputs);
  if (Array.isArray(payload.steps)) {
    for (const step of payload.steps) {
      if (Array.isArray(step.content)) blocks.push(...step.content);
    }
  }
  return blocks;
}

function buildWavHeader(pcmByteLen: number, sampleRate: number, channels: number): Buffer {
  const header = Buffer.alloc(44);
  const bitsPerSample = 16;
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmByteLen, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmByteLen, 40);
  return header;
}

function parsePcmMime(mimeType: string): { isPcm: boolean; sampleRate: number; channels: number; ext: string } {
  const parts = mimeType.split(";");
  const base = (parts[0] ?? "").trim().toLowerCase();
  let sampleRate = 24000;
  let channels = 1;
  for (const p of parts.slice(1)) {
    const [k, v] = p.split("=").map((s) => s.trim().toLowerCase());
    if (k === "rate" && Number(v) > 0) sampleRate = Number(v);
    if (k === "channels" && Number(v) > 0) channels = Number(v);
  }
  const isPcm = !base || base === "audio/l16" || base === "audio/pcm";
  const ext = base.includes("mpeg") || base.includes("mp3") ? "mp3" : base.includes("ogg") ? "ogg" : "wav";
  return { isPcm, sampleRate, channels, ext };
}

function saveProjectAsset(projectDir: string, bytes: Buffer, ext: string): { mediaPath: string; mediaSha256: string } {
  const saved = saveContentAddressedBytes(projectDir, bytes, ext);
  return { mediaPath: saved.mediaPath, mediaSha256: saved.mediaSha256 };
}

async function resolveBlockBytes(
  block: InteractionContentBlock,
  baseUrl: string,
  apiKey: string,
  fetcher: typeof fetch,
): Promise<Buffer> {
  if (block.data) return Buffer.from(block.data, "base64");
  if (block.uri) {
    return fetchGeminiMediaBytes({ uri: block.uri, baseUrl, apiKey }, fetcher);
  }
  throw new Error("Gemini 响应中缺少媒体数据（data/uri）");
}

export async function testGeminiOfficialConnection(
  input: { providerId: string; baseUrl: string; apiKey: string; models?: readonly string[] },
  fetcher: typeof fetch = fetch,
): Promise<ProviderTestResult> {
  const started = Date.now();
  const result = (ok: boolean, message: string): ProviderTestResult => ({
    ok, providerId: input.providerId, latencyMs: Date.now() - started, message,
  });
  if (!input.apiKey.trim()) return result(false, "请先填写 Gemini API Key。");
  const checkOmni = input.models?.length === 1 && input.models[0] === OMNI_VIDEO_MODEL;
  const pathAndQuery = checkOmni ? `/v1beta/models/${OMNI_VIDEO_MODEL}` : "/v1beta/models?pageSize=5";
  // The result is persisted. Keep response bodies, thrown messages and URLs out of it.
  try {
    const res = await fetchGeminiApi(
      { baseUrl: input.baseUrl, pathAndQuery, method: "GET", apiKey: input.apiKey, timeoutMs: 15_000 },
      fetcher,
    );
    if (!res.ok) return result(false, `模型目录未确认。 ${diagnoseGeminiHttp(res.status, "")}`);
    const metadata = await res.json().catch(() => null) as { name?: unknown; models?: unknown } | null;
    if (checkOmni) {
      if (metadata?.name !== `models/${OMNI_VIDEO_MODEL}`) {
        return result(false, "模型目录未确认，返回的模型名称缺失或不匹配。未提交视频生成。");
      }
      return result(true, `已在模型目录确认 ${OMNI_VIDEO_MODEL}。本次仅查目录，视频结果见任务，费用及赠金见 Google 账单。`);
    }
    if (!Array.isArray(metadata?.models)) return result(false, "模型目录未确认，响应格式无效。");
    return result(true, "Gemini 模型目录已连通。尚未验证指定模型、生成权限或计费。");
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("安全拦截")) {
      return result(false, "模型目录未确认。已拦截非 HTTPS 地址或非同源重定向。");
    }
    return result(false, "模型目录未确认，请检查 Gemini 接口地址与网络连接。");
  }
}

export async function fetchGeminiOfficialModels(
  input: { baseUrl: string; apiKey: string; purpose?: ProviderPurpose },
  fetcher: typeof fetch = fetch,
): Promise<FetchModelsResult> {
  if (!input.apiKey.trim()) {
    return { ok: false, models: [], message: "请先保存 Gemini API Key 后再拉取模型列表" };
  }
  if (input.purpose === "video-only") {
    const models = [OMNI_VIDEO_MODEL];
    const probe = await testGeminiOfficialConnection({ ...input, providerId: "catalog", models }, fetcher);
    return { ok: probe.ok, models: probe.ok ? models : [], message: probe.message };
  }
  const failure: FetchModelsResult = { ok: false, models: [], message: "Gemini 目录未确认，已保留原有模型。" };
  try {
    // A preset is not evidence of account access. Never publish a failed or partial listing.
    const remote = new Set<string>();
    const seen = new Set<string>();
    let page = "";
    do {
      if (seen.has(page) || seen.size >= 10) return failure;
      seen.add(page);
      const pathAndQuery = "/v1beta/models?pageSize=100" + (page ? "&pageToken=" + encodeURIComponent(page) : "");
      const res = await fetchGeminiApi({ baseUrl: input.baseUrl, pathAndQuery, apiKey: input.apiKey, timeoutMs: 15_000 }, fetcher);
      if (!res.ok) return { ...failure, message: failure.message + diagnoseGeminiHttp(res.status, "") };
      const json = await res.json() as { models?: Array<{ name?: unknown }>; nextPageToken?: unknown };
      if (!Array.isArray(json?.models) || !json.models.length) return failure;
      for (const model of json.models) {
        if (typeof model?.name !== "string" || !model.name.startsWith("models/")) return failure;
        const id = model.name.slice("models/".length);
        if (/^(gemini|lyria|veo|imagen)[a-z0-9._-]*$/i.test(id) && !id.includes(input.apiKey.trim())) remote.add(id);
      }
      if (json.nextPageToken !== undefined && typeof json.nextPageToken !== "string") return failure;
      page = json.nextPageToken ?? "";
    } while (page);
    if (!remote.size) return failure;
    return { ok: true, models: [...remote], message: `已同步 ${remote.size} 个 Gemini 官方模型` };
  } catch { return failure; }
}

export type GeminiDirectorChatResult = {
  text: string;
  usage: GeminiTokenUsage | null;
  status?: string;
  maxOutputTokens: number;
};

export async function runGeminiDirectorChatWithUsage(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    systemPrompt: string;
    userPrompt: string;
    maxOutputTokens?: number;
  },
  fetcher: typeof fetch = fetch,
): Promise<GeminiDirectorChatResult> {
  const maxOutputTokens = Math.max(
    256,
    Math.round(input.maxOutputTokens ?? DEFAULT_GEMINI_DIRECTOR_MAX_OUTPUT_TOKENS),
  );
  const res = await fetchGeminiApi(
    {
      baseUrl: input.baseUrl,
      pathAndQuery: "/v1beta/interactions",
      apiKey: input.apiKey,
      method: "POST",
      body: {
        model: input.modelId,
        system_instruction: input.systemPrompt,
        input: input.userPrompt,
        generation_config: { max_output_tokens: maxOutputTokens },
        stream: false,
      },
      timeoutMs: 90_000,
    },
    fetcher,
  );
  if (!res.ok) throw new Error(diagnoseGeminiHttp(res.status, await res.text().catch(() => "")));
  const payload = (await res.json()) as InteractionPayload;
  const text = collectBlocks(payload)
    .filter((b) => b.type === "text" || (typeof b.text === "string" && !b.data))
    .map((b) => b.text ?? "")
    .join("\n")
    .trim();
  return { text, usage: parseGeminiTokenUsage(payload), status: payload.status, maxOutputTokens };
}

export async function runGeminiDirectorChat(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    systemPrompt: string;
    userPrompt: string;
    maxOutputTokens?: number;
  },
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const result = await runGeminiDirectorChatWithUsage(input, fetcher);
  if (!result.text) throw new Error("Gemini 未返回剧本拆镜文本");
  return result.text;
}

export async function runGeminiImageGeneration(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    prompt: string;
    aspectRatio: AspectRatio;
    projectDir: string;
    referenceImageBase64?: string | null;
    referenceImageMime?: string;
    referenceImages?: Array<{ base64: string; mime: string }>;
    onRemoteImageUrl?: (url: string) => void;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  const policy = checkModelPolicy(input.modelId);
  if (!policy.allowed) throw new Error(policy.reason);

  const orderedRefs =
    input.referenceImages && input.referenceImages.length > 0
      ? input.referenceImages
      : input.referenceImageBase64
        ? [{ base64: input.referenceImageBase64, mime: input.referenceImageMime || "image/jpeg" }]
        : [];
  const contentInput =
    orderedRefs.length > 0
      ? [
          ...orderedRefs.map((ref) => ({ type: "image", data: ref.base64, mime_type: ref.mime })),
          { type: "text", text: input.prompt },
        ]
      : input.prompt;

  const res = await fetchGeminiApi(
    {
      baseUrl: input.baseUrl,
      pathAndQuery: "/v1beta/interactions",
      apiKey: input.apiKey,
      method: "POST",
      body: { model: input.modelId, input: contentInput, response_format: { type: "image", aspect_ratio: input.aspectRatio }, stream: false },
      timeoutMs: 120_000,
    },
    fetcher,
  );
  if (!res.ok) throw new Error(diagnoseGeminiHttp(res.status, await res.text().catch(() => "")));
  const payload = (await res.json()) as InteractionPayload;
  const imgBlock = collectBlocks(payload).find(
    (b) => b.type === "image" || (b.mime_type ?? b.mimeType ?? "").startsWith("image/"),
  );
  if (!imgBlock) throw new Error("Gemini 生图未返回有效图片数据");
  if (!imgBlock.data && imgBlock.uri) input.onRemoteImageUrl?.(imgBlock.uri);
  const bytes = await resolveBlockBytes(imgBlock, input.baseUrl, input.apiKey, fetcher);
  const mime = (imgBlock.mime_type ?? imgBlock.mimeType ?? "image/png").toLowerCase();
  const ext = mime.includes("jpeg") || mime.includes("jpg") ? "jpg" : mime.includes("webp") ? "webp" : "png";
  return saveProjectAsset(input.projectDir, bytes, ext);
}

export async function runGeminiSpeechSynthesis(
  input: { baseUrl: string; apiKey: string; modelId: string; text: string; voice: string; speechStyle?: string; projectDir: string },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  const style = input.speechStyle?.trim();
  const spokenInput = style && supportsSpeechStyle({ ...input, protocol: "gemini-official" })
    ? [{ type: "user_input", content: [
        { type: "text", text: input.text, annotations: [{ type: "speech_metadata", style }] },
      ] }]
    : input.text;
  const res = await fetchGeminiApi(
    {
      baseUrl: input.baseUrl,
      pathAndQuery: "/v1beta/interactions",
      apiKey: input.apiKey,
      method: "POST",
      body: {
        model: input.modelId,
        input: spokenInput,
        response_format: { type: "audio" },
        generation_config: { speech_config: [{ voice: mapGeminiVoice(input.voice) }] },
        stream: false,
      },
      timeoutMs: 90_000,
    },
    fetcher,
  );
  if (!res.ok) throw new Error(diagnoseGeminiHttp(res.status, await res.text().catch(() => "")));
  const payload = (await res.json()) as InteractionPayload;
  const audioBlock = collectBlocks(payload).find(
    (b) => b.type === "audio" || (b.mime_type ?? b.mimeType ?? "").startsWith("audio/"),
  );
  if (!audioBlock) throw new Error("Gemini 配音未返回有效音频数据");
  const raw = await resolveBlockBytes(audioBlock, input.baseUrl, input.apiKey, fetcher);
  const fmt = parsePcmMime(audioBlock.mime_type ?? audioBlock.mimeType ?? "audio/l16");
  const finalBytes = fmt.isPcm
    ? Buffer.concat([buildWavHeader(raw.length, audioBlock.sample_rate || fmt.sampleRate, audioBlock.channels || fmt.channels), raw])
    : raw;
  return saveProjectAsset(input.projectDir, finalBytes, fmt.isPcm ? "wav" : fmt.ext);
}

export async function runGeminiMusicGeneration(
  input: { baseUrl: string; apiKey: string; modelId?: string; prompt: string; projectDir: string },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  const res = await fetchGeminiApi(
    {
      baseUrl: input.baseUrl,
      pathAndQuery: "/v1beta/interactions",
      apiKey: input.apiKey,
      method: "POST",
      body: { model: input.modelId?.trim() || "lyria-3.5", input: input.prompt, response_format: { type: "audio" }, stream: false },
      timeoutMs: 120_000,
    },
    fetcher,
  );
  if (!res.ok) throw new Error(diagnoseGeminiHttp(res.status, await res.text().catch(() => "")));
  const payload = (await res.json()) as InteractionPayload;
  const audioBlock = collectBlocks(payload).find(
    (b) => b.type === "audio" || (b.mime_type ?? b.mimeType ?? "").startsWith("audio/"),
  );
  if (!audioBlock) throw new Error("Lyria 配乐生成未返回有效音频数据");
  const raw = await resolveBlockBytes(audioBlock, input.baseUrl, input.apiKey, fetcher);
  const fmt = parsePcmMime(audioBlock.mime_type ?? audioBlock.mimeType ?? "audio/wav");
  const finalBytes = fmt.isPcm
    ? Buffer.concat([buildWavHeader(raw.length, audioBlock.sample_rate || fmt.sampleRate, audioBlock.channels || fmt.channels), raw])
    : raw;
  return saveProjectAsset(input.projectDir, finalBytes, fmt.isPcm ? "wav" : fmt.ext);
}
