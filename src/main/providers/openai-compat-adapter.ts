import { readChatCompletion } from "./chat-completion-usage";
import { fetchSpeechCatalog } from "./speech-catalog";
import { directoryForEndpoint, isOpenAiProject } from "../../shared/openai-catalog";
import { listXaiModels } from "./xai-official-adapter";
import type { AspectRatio } from "../../shared/types/domain";
import type { FetchModelsResult } from "../../shared/ipc-contract";
import type { ProviderTestResult } from "../../shared/types/jobs";
import type { CustomProviderProtocol, ProviderPurpose } from "../../shared/types/provider";
import { saveContentAddressedBytes } from "../storage/cas-file";
import { probeComfyWorkerHealth, testComfyWorkerConnectivity } from "./comfy-worker-adapter";
import {
  fetchGeminiOfficialModels,
  testGeminiOfficialConnection,
} from "./gemini-official-adapter";
import { mapOpenAiVoice } from "./speech-voices";
import { signKlingJwt } from "./kling-adapter";
import { isSpatial3dProtocol, testSpatial3dConnectivity } from "./spatial3d-adapter";
import { checkModelPolicy, detectRasterImageMime } from "./model-registry";
import { normalizeSeedanceBaseUrl, testSeedanceConnectivity } from "./seedance-adapter";
import { RemoteRequestRejectedError } from "./remote-rejection";
function cleanBase(url: string): string {
  return url.trim().replace(/\/+$/, "");
}
function diagnoseHttpError(status: number, bodyText: string): string {
  const snippet = bodyText.replace(/sk-[\w-]{10,}|Bearer\s+\S+/gi, "[已隐藏]").slice(0, 160).trim();
  if (status === 401 || status === 403) return `密钥无效或无权限 (HTTP ${status})`;
  if (status === 404) return `接口地址不正确，请核对 Base URL (HTTP 404)`;
  if (status === 429) return `请求触发限流或额度不足 (HTTP 429)`;
  return `接口返回 HTTP ${status}${snippet ? `：${snippet}` : ""}`;
}
export async function testProviderConnectivity(
  input: {
    providerId: string;
    protocol: CustomProviderProtocol;
    baseUrl: string;
    models?: readonly string[];
    apiKey: string;
    secondaryKey: string | null;
  },
  fetcher: typeof fetch = fetch,
): Promise<ProviderTestResult> {
  const started = Date.now();
  try {
    if (input.protocol === "xai-official") {
      const models = await listXaiModels(input, fetcher);
      return { ok: !!models.length, providerId: input.providerId, latencyMs: Date.now() - started,
        message: models.length ? "xAI 目录可读取，未发起生成。" : "当前项目没有可见模型。" };
    }
    if (input.protocol === "gemini-official") {
      return await testGeminiOfficialConnection(
        { providerId: input.providerId, baseUrl: input.baseUrl, apiKey: input.apiKey, models: input.models },
        fetcher,
      );
    }
    if (isSpatial3dProtocol(input.protocol)) {
      return await testSpatial3dConnectivity(
        {
          providerId: input.providerId,
          protocol: input.protocol,
          baseUrl: input.baseUrl,
          apiKey: input.apiKey,
          secondaryKey: input.secondaryKey,
        },
        fetcher,
      );
    }
    if (input.protocol === "comfy-worker") {
      return await testComfyWorkerConnectivity(
        { providerId: input.providerId, baseUrl: input.baseUrl, apiKey: input.apiKey },
        fetcher,
      );
    }
    if (input.protocol === "seedance-video") {
      return await testSeedanceConnectivity(
        { providerId: input.providerId, baseUrl: input.baseUrl, apiKey: input.apiKey },
        fetcher,
      );
    }
    if (
      input.protocol === "cosyvoice-worker" ||
      input.protocol === "lipsync-worker" ||
      input.protocol === "sts-seedvc-worker"
    ) {
      const headers: Record<string, string> = {};
      if (input.apiKey.trim()) headers.Authorization = `Bearer ${input.apiKey.trim()}`;
      const res = await fetcher(`${cleanBase(input.baseUrl)}/health`, { redirect: "error",
        method: "GET",
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        return { ok: false, providerId: input.providerId, latencyMs, message: diagnoseHttpError(res.status, await res.text().catch(() => "")) };
      }
      return { ok: true, providerId: input.providerId, latencyMs, message: `本地算力节点连通正常（${latencyMs}ms）` };
    }

    if (!input.apiKey.trim()) {
      return {
        ok: false,
        providerId: input.providerId,
        latencyMs: 0,
        message: "尚未保存 API Key，请先填写密钥后再测试。",
      };
    }

    if (input.protocol === "elevenlabs-tts" || input.protocol === "sts-elevenlabs") {
      const res = await fetcher(`${cleanBase(input.baseUrl)}/v1/voices`, { redirect: "error",
        method: "GET",
        headers: { "xi-api-key": input.apiKey.trim() },
        signal: AbortSignal.timeout(15_000),
      });
      const latencyMs = Date.now() - started;
      return res.ok
        ? { ok: true, providerId: input.providerId, latencyMs, message: `ElevenLabs 连通正常（${latencyMs}ms）` }
        : { ok: false, providerId: input.providerId, latencyMs, message: diagnoseHttpError(res.status, await res.text().catch(() => "")) };
    }

    if (input.protocol === "fish-tts") {
      const res = await fetcher(`${cleanBase(input.baseUrl)}/model`, { redirect: "error",
        method: "GET",
        headers: { Authorization: `Bearer ${input.apiKey.trim()}` },
        signal: AbortSignal.timeout(15_000),
      });
      const latencyMs = Date.now() - started;
      return res.ok
        ? { ok: true, providerId: input.providerId, latencyMs, message: `Fish Audio 连通正常（${latencyMs}ms）` }
        : { ok: false, providerId: input.providerId, latencyMs, message: diagnoseHttpError(res.status, await res.text().catch(() => "")) };
    }

    if (input.protocol === "lipsync-cloud") {
      return { ok: true, providerId: input.providerId, latencyMs: 0, message: "云端唇形密钥已就绪（按需发起付费对口型任务时校验配额）" };
    }

    if (input.protocol === "kling-video") {
      if (!input.secondaryKey?.trim()) {
        return {
          ok: false,
          providerId: input.providerId,
          latencyMs: 0,
          message: "可灵官方 API 需同时填写 Access Key（主密钥）与 Secret Key（副密钥）。",
        };
      }
      const token = signKlingJwt(input.apiKey, input.secondaryKey);
      const res = await fetcher(`${cleanBase(input.baseUrl)}/v1/videos/text2video?pageNum=1&pageSize=1`, { redirect: "error",
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      });
      const latencyMs = Date.now() - started;
      if (!res.ok) {
        return {
          ok: false,
          providerId: input.providerId,
          latencyMs,
          message: diagnoseHttpError(res.status, await res.text().catch(() => "")),
        };
      }
      return {
        ok: true,
        providerId: input.providerId,
        latencyMs,
        message: `可灵官方接口连通正常（${latencyMs}ms）`,
      };
    }

    const res = await fetcher(`${cleanBase(input.baseUrl)}/models`, { redirect: "error",
      method: "GET",
      headers: { Authorization: `Bearer ${input.apiKey.trim()}` },
      signal: AbortSignal.timeout(15_000),
    });
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      return {
        ok: false,
        providerId: input.providerId,
        latencyMs,
        message: diagnoseHttpError(res.status, await res.text().catch(() => "")),
      };
    }
    return {
      ok: true,
      providerId: input.providerId,
      latencyMs,
      message: `接口连通正常（${latencyMs}ms）`,
    };
  } catch (err) {
    return {
      ok: false,
      providerId: input.providerId,
      latencyMs: Date.now() - started,
      message: `网络连接失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function fetchRemoteProviderModels(
  input: {
    protocol: CustomProviderProtocol;
    purpose?: ProviderPurpose;
    baseUrl: string;
    apiKey: string;
  },
  fetcher: typeof fetch = fetch,
): Promise<FetchModelsResult> {
  try {
    if (["fish-tts", "elevenlabs-tts", "cosyvoice-worker"].includes(input.protocol))
      return await fetchSpeechCatalog(input, fetcher);
    if (input.protocol === "xai-official") {
      const models = await listXaiModels(input, fetcher);
      return { ok: !!models.length, models, message: models.length ? "已读取 xAI API 目录，请确认分配。" : "当前项目没有可见模型。" };
    }
    if (input.protocol === "gemini-official") {
      return await fetchGeminiOfficialModels(
        { baseUrl: input.baseUrl, apiKey: input.apiKey, purpose: input.purpose },
        fetcher,
      );
    }

    if (input.protocol === "comfy-worker") {
      const health = await probeComfyWorkerHealth(
        { baseUrl: input.baseUrl, apiKey: input.apiKey },
        fetcher,
      );
      if (!health.ok) return { ok: false, models: [], message: health.message };
      return {
        ok: true,
        models: health.models,
        message: `已从 ${health.gpuName ?? "Worker"} 拉取 ${health.models.length} 个预设模型`,
      };
    }

    if (input.protocol === "kling-video") {
      const models = ["kling-v2-master", "kling-v2-1", "kling-v1-6"];
      return { ok: false, models, message: "可灵仅有推荐名称，缺少账号目录证据，暂不可分配。" };
    }

    if (!input.apiKey.trim()) {
      return { ok: false, models: [], message: "请先保存 API Key 后再拉取模型列表" };
    }

    const modelsUrl =
      input.protocol === "seedance-video"
        ? `${normalizeSeedanceBaseUrl(input.baseUrl)}/models`
        : `${cleanBase(input.baseUrl)}/models`;
    const res = await fetcher(modelsUrl, { redirect: "error",
      method: "GET",
      headers: { Authorization: `Bearer ${input.apiKey.trim()}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      if (input.protocol === "seedance-video") {
        const curated = [
          "doubao-seedance-2-0-260128",
          "doubao-seedance-2-0-fast-260128",
          "doubao-seedance-2-5-260628",
        ];
        return {
          ok: false,
          models: curated,
          message: "方舟未返回公共目录，推荐名称仍待核，未启用。",
        };
      }
      return {
        ok: false,
        models: [],
        message: diagnoseHttpError(res.status, await res.text().catch(() => "")),
      };
    }
    const json = (await res.json().catch(() => ({}))) as {
      data?: Array<{ id?: string }>;
      models?: Array<{ id?: string } | string>;
    };
    const rawList = [
      ...(json.data?.map((m) => m.id).filter((id): id is string => Boolean(id)) ?? []),
      ...(json.models
        ?.map((m) => (typeof m === "string" ? m : m.id))
        .filter((id): id is string => Boolean(id)) ?? []),
    ];
    const unique = [...new Set(rawList.map((s) => s.trim()).filter(id => id && !id.includes(input.apiKey.trim())))];
    if (isOpenAiProject(input.protocol, input.baseUrl)) return directoryForEndpoint(input.protocol, input.baseUrl, unique);
    if (unique.length === 0) {
      return { ok: false, models: [], message: "远端返回的模型列表为空，请手动填写模型名" };
    }
    return { ok: true, models: unique, message: `已成功拉取 ${unique.length} 个可用模型` };
  } catch (err) {
    return {
      ok: false,
      models: [],
      message: `拉取模型列表失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function runOpenAiChatCompletion(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    systemPrompt: string;
    userPrompt: string;
    maxOutputTokens: number;
  },
  fetcher: typeof fetch = fetch,
) {
  const limit = input.maxOutputTokens;
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error("无效的输出上限。");
  const res = await fetcher(`${cleanBase(input.baseUrl)}/chat/completions`, { redirect: "error",
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.apiKey.trim()}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: input.modelId,
      ...(isOpenAiProject("openai-chat", input.baseUrl) ? { max_completion_tokens: limit } : { max_tokens: limit, temperature: 0.4 }),
      messages: [
        { role: "system", content: input.systemPrompt },
        { role: "user", content: input.userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) {
    throw new Error(diagnoseHttpError(res.status, await res.text().catch(() => "")));
  }
  return readChatCompletion(await res.json(), limit);
}

function wrapSyncPostNetworkError(actionLabel: string, err: unknown): Error {
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `${actionLabel}请求已发出，但等待响应超时或网络中断（${detail}）。上游可能已完成扣费，请先在厂家后台核对额度，确认未出图后再手动重试（软件绝不会自动重发）。`,
  );
}

export type OpenAiReferenceImageInput = {
  base64: string;
  mime?: string;
  label?: string;
};

export async function runOpenAiImageGeneration(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    prompt: string;
    aspectRatio: AspectRatio;
    projectDir: string;
    referenceImageBase64?: string | null;
    referenceImages?: OpenAiReferenceImageInput[];
    onRemoteImageUrl?: (url: string) => void;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  const policy = checkModelPolicy(input.modelId);
  if (!policy.allowed) {
    throw new Error(policy.reason);
  }

  const isDallE3 = /dall-e-3/i.test(input.modelId);
  const size = input.aspectRatio === "9:16"
    ? (isDallE3 ? "1024x1792" : "1024x1536")
    : (isDallE3 ? "1792x1024" : "1536x1024");
  const orderedRefs: OpenAiReferenceImageInput[] =
    input.referenceImages && input.referenceImages.length > 0
      ? input.referenceImages
      : input.referenceImageBase64
        ? [{ base64: input.referenceImageBase64, label: "reference" }]
        : [];

  let res: Response;

  if (orderedRefs.length > 0) {
    const form = new FormData();
    form.append("model", input.modelId);
    form.append("prompt", input.prompt);
    form.append("size", size);
    form.append("n", "1");

    const fieldName = orderedRefs.length > 1 ? "image[]" : "image";
    orderedRefs.forEach((ref, idx) => {
      const refBytes = Buffer.from(ref.base64, "base64");
      const detected = detectRasterImageMime(refBytes);
      if (!detected) {
        throw new Error(
          `第 ${idx + 1} 张参考图${ref.label ? `（${ref.label}）` : ""}不是有效的 PNG/JPEG/WebP 图像，已拦截发送以防错误扣费。`,
        );
      }
      const fileName = `ref_${String(idx + 1).padStart(2, "0")}${detected.ext}`;
      form.append(fieldName, new Blob([refBytes], { type: detected.mime }), fileName);
    });

    try {
      res = await fetcher(`${cleanBase(input.baseUrl)}/images/edits`, { redirect: "error",
        method: "POST",
        headers: { Authorization: `Bearer ${input.apiKey.trim()}` },
        body: form,
        signal: AbortSignal.timeout(90_000),
      });
    } catch (err) {
      throw wrapSyncPostNetworkError("参考生图", err);
    }

    // F04: NEVER silently downgrade failed /images/edits to text-only /images/generations!
    if (!res.ok) {
      const rawBody = await res.text().catch(() => "");
      if (res.status === 404 || res.status === 405 || res.status === 501) {
        throw new RemoteRequestRejectedError(
          `当前接口或模型不支持带参考图生图（/images/edits 返回 HTTP ${res.status}），已拦截发送且绝不静默降级为无图生图；如需改为无图生图或更换模型，请重新确认新计划。`,
        );
      }
      throw new Error(diagnoseHttpError(res.status, rawBody));
    }
  } else {
    try {
      res = await fetcher(`${cleanBase(input.baseUrl)}/images/generations`, { redirect: "error",
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.apiKey.trim()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: input.modelId,
          prompt: input.prompt,
          size,
          n: 1,
        }),
        signal: AbortSignal.timeout(90_000),
      });
    } catch (err) {
      throw wrapSyncPostNetworkError("生图", err);
    }
    if (!res.ok) {
      throw new Error(diagnoseHttpError(res.status, await res.text().catch(() => "")));
    }
  }

  const data = (await res.json()) as {
    data?: Array<{ b64_json?: string; url?: string }>;
  };
  const first = data.data?.[0];
  let bytes: Buffer;
  if (first?.b64_json) {
    bytes = Buffer.from(first.b64_json, "base64");
  } else if (first?.url) {
    input.onRemoteImageUrl?.(first.url);
    const imgRes = await fetcher(first.url, { signal: AbortSignal.timeout(60_000) });
    if (!imgRes.ok) throw new Error(`下载生成图片失败 (HTTP ${imgRes.status})`);
    bytes = Buffer.from(await imgRes.arrayBuffer());
  } else {
    throw new Error("生图接口未返回有效图片数据");
  }

  const outMime = detectRasterImageMime(bytes);
  const saved = saveContentAddressedBytes(input.projectDir, bytes, outMime?.ext ?? ".png");
  return { mediaPath: saved.mediaPath, mediaSha256: saved.mediaSha256 };
}

export async function runOpenAiSpeechSynthesis(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    text: string;
    voice: string;
    projectDir: string;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  let res: Response;
  try {
    res = await fetcher(`${cleanBase(input.baseUrl)}/audio/speech`, { redirect: "error",
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.apiKey.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: input.modelId,
        input: input.text,
        voice: mapOpenAiVoice(input.baseUrl, input.voice),
        response_format: "mp3",
      }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    throw wrapSyncPostNetworkError("配音 TTS", err);
  }
  if (!res.ok) {
    throw new Error(diagnoseHttpError(res.status, await res.text().catch(() => "")));
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length < 128) throw new Error("TTS 返回音频为空");
  const saved = saveContentAddressedBytes(input.projectDir, bytes, ".mp3");
  return { mediaPath: saved.mediaPath, mediaSha256: saved.mediaSha256 };
}
