import { isOpenAiProject } from "../../shared/openai-catalog";
import { detectRasterImageMime } from "./model-registry";
import { runKlingLipSync } from "./kling-lipsync-adapter";
import { RemoteRequestRejectedError } from "./remote-rejection";
import { AmbiguousRemoteError } from "./video-task-runtime";

/**
 * Honest HTTP adapters for emotional/cloning TTS, Lip-Sync, STS voice swapping, and masked Inpaint.
 * Contract: NEVER auto-retry billed POSTs — HTTP >= 500 or network error throws `AmbiguousRemoteError`.
 */

async function postPaidJsonOrThrow(
  url: string,
  init: RequestInit,
  label: string,
  fetcher: typeof fetch,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetcher(url, init);
  } catch (err) {
    throw new AmbiguousRemoteError(
      `${label} 网络异常，远端可能已计费创建任务：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (res.status >= 500) {
    throw new AmbiguousRemoteError(`${label} 服务端返回 HTTP ${res.status}，任务状态未知`);
  }
  if (!res.ok) {
    const errText = (await res.text().catch(() => "")).slice(0, 200);
    const Rejection = [400, 401, 403, 404, 413, 415, 422, 429].includes(res.status) ? RemoteRequestRejectedError : AmbiguousRemoteError;
    throw new Rejection(`${label} 请求失败（HTTP ${res.status}）：${errText || res.statusText}`);
  }
  return res;
}

async function readSynthesizedMp3(response: Response): Promise<Buffer> {
  const data = Buffer.from(await response.arrayBuffer());
  const frames = data[0] === 0xff && (data[1]! & 0xe0) === 0xe0 && (data[1]! & 6) === 2;
  if (data.length < 128 || (!frames && data.toString("ascii", 0, 3) !== "ID3"))
    throw new AmbiguousRemoteError("服务已返回，但未识别为完整的 MP3 配音，费用待核，请勿重发。");
  return data;
}

export async function synthesizeFishAudioTts(
  input: { baseUrl: string; apiKey: string; modelId?: string; referenceId?: string | null; text: string; speed?: number },
  fetcher: typeof fetch = fetch,
): Promise<{ audioBytes: Buffer; ext: "mp3" | "wav" }> {
  const url = `${input.baseUrl.replace(/\/+$/, "")}/v1/tts`;
  const res = await postPaidJsonOrThrow(
    url,
    {
      method: "POST", redirect: "error",
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        "Content-Type": "application/json",
        ...(input.modelId ? { model: input.modelId } : {}),
      },
      body: JSON.stringify({
        text: input.text,
        format: "mp3",
        ...(input.referenceId ? { reference_id: input.referenceId } : {}),
        ...(input.speed ? { prosody: { speed: input.speed } } : {}),
      }),
      signal: AbortSignal.timeout(45_000),
    },
    "Fish Audio TTS",
    fetcher,
  );
  return { audioBytes: await readSynthesizedMp3(res), ext: "mp3" };
}

export async function synthesizeElevenLabsTts(
  input: { baseUrl: string; apiKey: string; voiceId: string; modelId?: string; text: string; stability?: number },
  fetcher: typeof fetch = fetch,
): Promise<{ audioBytes: Buffer; ext: "mp3" }> {
  const base = input.baseUrl.replace(/\/+$/, "");
  const url = `${base}/v1/text-to-speech/${encodeURIComponent(input.voiceId)}`;
  const res = await postPaidJsonOrThrow(
    url,
    {
      method: "POST", redirect: "error",
      headers: {
        "xi-api-key": input.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: input.text,
        model_id: input.modelId || "eleven_v3",
        // Keep Stability in natural expressive band (0.35-0.45) so inline [sighs]/[whispers] tags trigger!
        voice_settings: { stability: input.stability ?? 0.38, similarity_boost: 0.72 },
      }),
      signal: AbortSignal.timeout(45_000),
    },
    "ElevenLabs TTS",
    fetcher,
  );
  return { audioBytes: await readSynthesizedMp3(res), ext: "mp3" };
}

export async function runLipSyncRequest(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    protocol?: string;
    videoBase64: string;
    audioBase64: string;
    audioMime: string;
    secondaryKey?: string | null;
    pollIntervalMs?: number;
    maxPollRounds?: number;
    onReceipt?: (id: string) => void;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ videoBytes: Buffer; remoteTaskId: string }> {
  if (input.protocol === "kling-video") {
    if (input.modelId !== "kling-lip-sync") throw new Error("请显式配置可灵对口型模型 kling-lip-sync。");
    return runKlingLipSync({
      baseUrl: input.baseUrl, accessKey: input.apiKey, secretKey: input.secondaryKey ?? "",
      videoBase64: input.videoBase64, audioBase64: input.audioBase64, audioMime: input.audioMime,
      pollIntervalMs: input.pollIntervalMs, maxPollRounds: input.maxPollRounds, onReceipt: input.onReceipt,
    }, fetcher);
  }
  const isComfy = input.protocol === "comfy-worker";
  const cleanBase = input.baseUrl.replace(/\/+$/, "");
  const url = isComfy ? `${cleanBase}/aivora/lipsync` : `${cleanBase}/v1/lipsync`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (input.apiKey.trim()) {
    headers.Authorization = `Bearer ${input.apiKey.trim()}`;
  }
  const res = await postPaidJsonOrThrow(
    url,
    {
      method: "POST",
      headers,
      body: JSON.stringify(
        isComfy
          ? {
              workflow: input.modelId || "latentsync-1.6",
              model: input.modelId || "latentsync-1.6",
              video_base64: input.videoBase64,
              audio_base64: input.audioBase64,
              audio_mime: input.audioMime,
            }
          : {
              model: input.modelId,
              video_base64: input.videoBase64,
              audio_base64: input.audioBase64,
              audio_mime: input.audioMime,
            },
      ),
      signal: AbortSignal.timeout(180_000),
    },
    isComfy ? "ComfyUI 对口型（LatentSync/MuseTalk）" : "Lip-Sync 对口型",
    fetcher,
  );
  const headerId = res.headers.get("x-task-id");
  if (headerId) input.onReceipt?.(headerId);
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("video/")) {
    return {
      videoBytes: Buffer.from(await res.arrayBuffer()),
      remoteTaskId: res.headers.get("x-task-id") ?? `ls_${Date.now()}`,
    };
  }
  const data = (await res.json()) as {
    task_id?: string;
    video_base64?: string;
    video_url?: string;
    download_url?: string;
  };
  if (data.task_id) input.onReceipt?.(data.task_id);
  if (data.video_base64) {
    return {
      videoBytes: Buffer.from(data.video_base64.replace(/^data:[^,]+,/, ""), "base64"),
      remoteTaskId: data.task_id ?? `ls_${Date.now()}`,
    };
  }
  const dlTarget = data.video_url ?? data.download_url;
  if (dlTarget) {
    const dlUrl = dlTarget.startsWith("http") ? dlTarget : `${cleanBase}/${dlTarget.replace(/^\/+/, "")}`;
    if (isComfy && new URL(dlUrl).origin !== new URL(cleanBase).origin) throw new AmbiguousRemoteError("口型结果已返回，但下载地址不属于授权 Worker；已阻止发送令牌，请人工查单。", data.task_id ?? null);
    const dl = await fetcher(dlUrl, {
      headers: isComfy && input.apiKey.trim() ? { Authorization: `Bearer ${input.apiKey.trim()}` } : undefined,
      ...(isComfy ? { redirect: "error" as const } : {}),
      signal: AbortSignal.timeout(90_000),
    });
    if (!dl.ok) throw new Error(`下载对口型成片失败（HTTP ${dl.status}）`);
    return { videoBytes: Buffer.from(await dl.arrayBuffer()), remoteTaskId: data.task_id ?? `ls_${Date.now()}` };
  }
  throw new AmbiguousRemoteError(`已提交对口型任务（task_id=${data.task_id ?? "未知"}），请稍后在供应商控制台查单取回`, data.task_id ?? null);
}

export async function runStsVoiceSwapRequest(
  input: {
    protocol: "sts-elevenlabs" | "sts-seedvc-worker";
    baseUrl: string;
    apiKey: string;
    modelId: string;
    voiceId?: string;
    sourceWavBytes: Buffer;
    refVoiceWavBytes?: Buffer;
    keepBackground?: boolean;
    onReceipt?: (id: string) => void;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ audioBytes: Buffer; ext: "mp3" | "wav" }> {
  const base = input.baseUrl.replace(/\/+$/, "");
  if (!input.modelId.trim() || !input.sourceWavBytes.length) throw new Error("缺少换声模型或原声音轨。");
  if (input.protocol === "sts-elevenlabs") {
    if (!input.voiceId?.trim()) throw new Error("请指定 ElevenLabs 音色。");
    const form = new FormData();
    form.append("audio", new Blob([new Uint8Array(input.sourceWavBytes)], { type: "audio/wav" }), "source.wav");
    form.append("model_id", input.modelId);
    form.append("remove_background_noise", "false"); // 禁开内置降噪，防止切碎呼吸气口
    const voice = input.voiceId.trim();
    const res = await postPaidJsonOrThrow(
      `${base}/v1/speech-to-speech/${encodeURIComponent(voice)}`,
      {
        method: "POST",
        headers: { "xi-api-key": input.apiKey },
        body: form,
        signal: AbortSignal.timeout(90_000),
      },
      "ElevenLabs STS 换声",
      fetcher,
    );
    const taskId = res.headers.get("x-task-id");
    if (taskId) input.onReceipt?.(taskId);
    return { audioBytes: Buffer.from(await res.arrayBuffer()), ext: "mp3" };
  }

  if (!input.refVoiceWavBytes?.length) throw new Error("请指定 Seed-VC 参考音频。");
  // Local / Colab ComfyUI Seed-VC Worker endpoint
  const res = await postPaidJsonOrThrow(
    `${base}/v1/voice-swap`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model_id: input.modelId,
        source_wav_base64: input.sourceWavBytes.toString("base64"),
        ref_wav_base64: input.refVoiceWavBytes?.toString("base64") ?? null,
        keep_background: input.keepBackground ?? true,
        diffusion_steps: 25,
        cfg_rate: 0.5,
      }),
      signal: AbortSignal.timeout(120_000),
    },
    "Seed-VC 本地换声",
    fetcher,
  );
  const headerId = res.headers.get("x-task-id");
  if (headerId) input.onReceipt?.(headerId);
  const ct = res.headers.get("content-type") ?? "";
  if (ct.includes("audio/")) {
    return { audioBytes: Buffer.from(await res.arrayBuffer()), ext: "wav" };
  }
  const data = (await res.json()) as { audio_base64?: string; task_id?: string };
  if (data.task_id) input.onReceipt?.(data.task_id);
  if (!data.audio_base64) throw new Error("Seed-VC Worker 未返回音频数据");
  return { audioBytes: Buffer.from(data.audio_base64, "base64"), ext: "wav" };
}

export async function runMaskedImageInpaintRequest(
  input: {
    baseUrl: string;
    apiKey: string;
    modelId: string;
    imageBytes: Buffer;
    maskBytes: Buffer;
    editSize?: string;
    onReceipt?: (id: string) => void;
    prompt: string;
  },
  fetcher: typeof fetch = fetch,
): Promise<{ imageBytes: Buffer; ext: "png" }> {
  const form = new FormData();
  form.append("model", input.modelId);
  form.append("prompt", input.prompt);
  const official = isOpenAiProject("openai-image", input.baseUrl);
  const type = detectRasterImageMime(input.imageBytes);
  form.append("image", new Blob([new Uint8Array(input.imageBytes)], { type: type?.mime ?? "image/png" }), "image" + (type?.ext ?? ".png"));
  form.append("mask", new Blob([new Uint8Array(input.maskBytes)], { type: "image/png" }), "mask.png");
  if (official) {
    form.append("output_format", "png");
    if (input.editSize) form.append("size", input.editSize);
    if (/^gpt-image-2\.[56]-flare(?:-|$)/.test(input.modelId)) form.append("quality", "low");
  } else form.append("response_format", "b64_json");

  const res = await postPaidJsonOrThrow(
    `${input.baseUrl.replace(/\/+$/, "")}/images/edits`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${input.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(90_000),
    },
    "蒙版局部重绘 Inpaint",
    fetcher,
  );
  const requestId = official && res.headers.get("x-request-id");
  const headerId = res.headers.get("x-task-id");
  if (headerId) input.onReceipt?.(headerId);
  else if (requestId && /^req_[a-zA-Z0-9_-]{1,96}$/.test(requestId)) input.onReceipt?.("receipt:" + requestId);
  const json = (await res.json()) as { task_id?: string; data?: Array<{ b64_json?: string; url?: string }> };
  if (json.task_id) input.onReceipt?.(json.task_id);
  const first = json.data?.[0];
  if (first?.b64_json) {
    return { imageBytes: Buffer.from(first.b64_json, "base64"), ext: "png" };
  }
  if (!official && first?.url) {
    const dl = await fetcher(first.url, { signal: AbortSignal.timeout(45_000) });
    if (!dl.ok) throw new Error(`下载重绘图片失败（HTTP ${dl.status}）`);
    return { imageBytes: Buffer.from(await dl.arrayBuffer()), ext: "png" };
  }
  throw new Error("局部重绘接口未返回图片数据");
}
