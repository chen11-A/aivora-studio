import { requestedSeconds } from "./plan-duration-note";
import { dispatchXaiMedia, downloadXaiVideo, queryXaiVideo } from "../providers/xai-official-adapter";
import { googleVideoProof } from "./video-control-proof";
import type { XaiReceipt } from "../providers/xai-http";
import { buildSpeechSnapshot } from "../../shared/media-selection";
import type { GenerationPlan } from "../../shared/types/jobs";
import { CHATGPT_MEDIA_UNSUPPORTED } from "../../shared/types/provider";
import {
  downloadVerifiedComfyVideo,
  pollAndDownloadComfyWorkerVideo,
  queryComfyWorkerVideo,
  runComfyWorkerImage,
  submitComfyWorkerVideo,
} from "../providers/comfy-worker-adapter";
import {
  downloadVerifiedGeminiVideo,
  pollAndDownloadGeminiVideo,
  queryGeminiVideoTask,
  runGeminiImageGeneration,
  runGeminiSpeechSynthesis,
  submitGeminiVideoTask,
} from "../providers/gemini-official-adapter";
import {
  queryGrokVideoTask,
} from "../providers/grok-video-adapter";
import {
  downloadVerifiedKlingMp4,
  pollAndDownloadKlingVideo,
  queryKlingVideoTask,
  submitKlingVideoTask,
} from "../providers/kling-adapter";
import {
  runOpenAiImageGeneration,
  runOpenAiSpeechSynthesis,
} from "../providers/openai-compat-adapter";
import {
  synthesizeElevenLabsTts,
  synthesizeFishAudioTts,
} from "../providers/dialogue-media-adapters";
import { saveContentAddressedBytes } from "../storage/cas-file";
import { workerVideoCapabilityError } from "../providers/worker-capabilities";
import {
  isSeedanceExtendedModel, pollAndDownloadSeedanceVideo,
  querySeedanceVideoTask,
  submitSeedanceVideoTask,
} from "../providers/seedance-adapter";
import {
  loadKlingInputs, loadLockedLastFrameImage,
  loadLockedReferenceImage,
  loadLockedReferenceImages,
  loadLockedReferenceVideo,
} from "./dispatch-media-loader";
import type { LockedProviderSnapshot } from "./job-persistence";

export type ResolvedCredentials = {
  apiKey: string;
  secondaryKey: string | null;
  trustedBaseUrl: string;
};

export type DispatchedJobOutcome = { receipt?: XaiReceipt } & (
  | { target: "asset-portrait"; media: { mediaPath: string; mediaSha256: string }; message: string }
  | { target: "shot-end-frame"; media: { mediaPath: string; mediaSha256: string }; message: string }
  | {
      target: "shot-take";
      kind: "image" | "video" | "speech";
      media: { mediaPath: string; mediaSha256: string };
      message: string;
      promptSnapshotOverride?: string;
    });

export async function dispatchGenerationJob(ctx: {
  plan: GenerationPlan;
  projectDir: string;
  snapshot: LockedProviderSnapshot;
  creds: ResolvedCredentials;
  fetcher: typeof fetch;
  pollIntervalMs: number;
  maxPollRounds: number;
  onUpdateJob: (patch: {
    remoteTaskId?: string;
    providerSnapshot?: string;
    progress?: number;
  }) => void;
  onRemoteImageUrl?: (url: string) => void;
}): Promise<DispatchedJobOutcome> {
  const { plan, projectDir, snapshot, creds, fetcher, pollIntervalMs, maxPollRounds, onUpdateJob } = ctx;
  if (snapshot.protocol === "oauth-chatgpt" || (snapshot.source === "oauth" && snapshot.sourceId === "chatgpt-web")) {
    throw new Error(CHATGPT_MEDIA_UNSUPPORTED);
  }
  if (snapshot.protocol === "oauth-grok" || snapshot.source === "oauth") throw new Error("历史账号连接不能发起新媒体任务。");
  if (snapshot.protocol === "xai-official") return dispatchXaiMedia(ctx);
  const locked = plan.lockedInput;

  // 1. Asset portrait candidate generation
  if (plan.assetId && plan.kind === "image") {
    const baseInput = {
      baseUrl: creds.trustedBaseUrl,
      apiKey: creds.apiKey,
      modelId: snapshot.modelId,
      prompt: locked.finalPrompt,
      aspectRatio: locked.aspectRatio,
      projectDir,
    };
    const media =
      snapshot.protocol === "gemini-official"
        ? await runGeminiImageGeneration({ ...baseInput, onRemoteImageUrl: ctx.onRemoteImageUrl } as Parameters<typeof runGeminiImageGeneration>[0], fetcher)
        : snapshot.protocol === "comfy-worker"
          ? await runComfyWorkerImage({ ...baseInput, onRemoteImageUrl: ctx.onRemoteImageUrl } as Parameters<typeof runComfyWorkerImage>[0], fetcher)
          : await runOpenAiImageGeneration({ ...baseInput, onRemoteImageUrl: ctx.onRemoteImageUrl } as Parameters<typeof runOpenAiImageGeneration>[0], fetcher);
    return {
      target: "asset-portrait",
      media,
      message: "定妆候选图已生成（未替换已确认参考，确认满意后再点「确认采用」）",
    };
  }

  // 2. Kling official async video (supports optional image_tail for first_last mode)
  if (plan.kind === "video" && snapshot.protocol === "kling-video") {
    const inputs = await loadKlingInputs(projectDir, locked, snapshot.modelId);
    const submitted = await submitKlingVideoTask(
      {
        baseUrl: creds.trustedBaseUrl,
        accessKey: creds.apiKey,
        secretKey: creds.secondaryKey ?? "",
        modelId: snapshot.modelId,
        prompt: locked.finalPrompt,
        negativePrompt: locked.negativePrompt,
        durationSec: requestedSeconds(snapshot.protocol, snapshot.modelId, locked.durationSec),
        aspectRatio: locked.aspectRatio,
        ...inputs,
        audio: locked.nativeAudioEnabled === undefined ? undefined : locked.nativeAudioEnabled ? "native" : "off",
        qualityMode: locked.qualityTier === "draft" ? "std" : undefined,
      },
      fetcher,
    );
    const updatedSnap: LockedProviderSnapshot = { ...snapshot, baseUrl: creds.trustedBaseUrl, klingMode: submitted.mode };
    onUpdateJob({ remoteTaskId: submitted.taskId, providerSnapshot: JSON.stringify(updatedSnap), progress: 35 });
    const media = await pollAndDownloadKlingVideo(
      {
        baseUrl: creds.trustedBaseUrl,
        accessKey: creds.apiKey,
        secretKey: creds.secondaryKey ?? "",
        taskId: submitted.taskId,
        mode: submitted.mode,
        projectDir,
        pollIntervalMs,
        maxPollRounds,
        onProgress: (progress) => onUpdateJob({ progress }),
      },
      fetcher,
    );
    return { target: "shot-take", kind: "video", media, message: "视频生成成功并已自动拉回本地保存" };
  }

  // 3. Volcengine Ark Seedance 2.0 / 2.5 official async video (first_frame / first_last / multimodal_ref)
  if (plan.kind === "video" && snapshot.protocol === "seedance-video") {
    const mode = locked.videoGenMode ?? "first_frame";
    const refImg = mode !== "multimodal_ref" ? await loadLockedReferenceImage(projectDir, locked) : null;
    const lastImg = mode === "first_last" ? await loadLockedLastFrameImage(projectDir, locked) : null;
    const multiRefs =
      mode === "multimodal_ref" ? await loadLockedReferenceImages(projectDir, locked) : [];
    const refVideo =
      mode === "multimodal_ref" ? loadLockedReferenceVideo(projectDir, locked) : null;

    const submitted = await submitSeedanceVideoTask(
      {
        baseUrl: creds.trustedBaseUrl,
        apiKey: creds.apiKey,
        modelId: snapshot.modelId,
        prompt: locked.finalPrompt,
        durationSec: requestedSeconds(snapshot.protocol, snapshot.modelId, locked.durationSec),
        aspectRatio: locked.aspectRatio,
        videoGenMode: mode,
        imageBase64: refImg?.base64 ?? null,
        imageMime: refImg?.mime ?? "image/jpeg",
        lastFrameBase64: lastImg?.base64 ?? null,
        lastFrameMime: lastImg?.mime ?? "image/jpeg",
        referenceImages: multiRefs.map((r) => ({ base64: r.base64, mime: r.mime })),
        referenceVideoBase64: refVideo?.base64 ?? null,
        referenceVideoMime: refVideo?.mime ?? "video/mp4",
        generateAudio: locked.nativeAudioEnabled,
        resolution: locked.qualityTier === "draft" ? "480p" : undefined,
        draft: locked.qualityTier === "draft" && isSeedanceExtendedModel(snapshot.modelId) && !locked.draftSourceTaskId,
        draftTaskId: locked.draftSourceTaskId, returnLastFrame: locked.returnLastFrame,
      },
      fetcher,
    );
    onUpdateJob({ remoteTaskId: submitted.taskId, progress: 35 });
    const media = await pollAndDownloadSeedanceVideo(
      {
        baseUrl: creds.trustedBaseUrl,
        apiKey: creds.apiKey,
        taskId: submitted.taskId,
        projectDir,
        pollIntervalMs,
        maxPollRounds,
        onProgress: (progress) => onUpdateJob({ progress }),
      },
      fetcher,
    );
    return { target: "shot-take", kind: "video", media, message: "即梦 Seedance 视频生成成功并已自动拉回本地保存" };
  }

  // 4. Google Gemini Official async video (Interactions API: first/last frame or multi-subject refs)
  if (plan.kind === "video" && snapshot.protocol === "gemini-official") {
    const mode = locked.videoGenMode ?? "first_frame";
    // Match the quoted whole-second duration without rounding a sub-minimum shot up to 3s.
    const durationSec = requestedSeconds(snapshot.protocol, snapshot.modelId, locked.durationSec);
    const refImg = mode !== "multimodal_ref" ? await loadLockedReferenceImage(projectDir, locked) : null;
    const lastImg = mode === "first_last" ? await loadLockedLastFrameImage(projectDir, locked) : null;
    const multiRefs =
      mode === "multimodal_ref" ? await loadLockedReferenceImages(projectDir, {
        ...locked, referenceItems: locked.referenceItems?.slice(0, 6),
      }) : [];
    const controls = googleVideoProof(plan, snapshot, refImg, lastImg, multiRefs, fetcher);
    const submitted = await submitGeminiVideoTask(
      {
        baseUrl: creds.trustedBaseUrl,
        apiKey: creds.apiKey,
        modelId: snapshot.modelId,
        prompt: locked.finalPrompt,
        aspectRatio: locked.aspectRatio,
        durationSec,
        qualityTier: locked.qualityTier,
        imageBase64: refImg?.base64 ?? null,
        imageMime: refImg?.mime ?? "image/jpeg",
        lastFrameBase64: lastImg?.base64 ?? null,
        lastFrameMime: lastImg?.mime ?? "image/jpeg",
        referenceImages:
          multiRefs.length > 0 ? multiRefs.map((r) => ({ base64: r.base64, mime: r.mime })) : undefined,
      } as Parameters<typeof submitGeminiVideoTask>[0],
      controls.fetcher,
    );
    onUpdateJob({ remoteTaskId: submitted.taskId, progress: 35,
      providerSnapshot: JSON.stringify({ ...snapshot, googleControlReceipt: controls.receipt() }) });
    const media = await pollAndDownloadGeminiVideo(
      {
        baseUrl: creds.trustedBaseUrl,
        apiKey: creds.apiKey,
        taskId: submitted.taskId,
        projectDir,
        pollIntervalMs,
        maxPollRounds,
        onProgress: (progress) => onUpdateJob({ progress }),
      },
      fetcher,
    );
    return { target: "shot-take", kind: "video", media, message: "Google Gemini 视频生成成功并已自动拉回本地保存" };
  }

  // 5. Google Colab / Local ComfyUI Worker async video (supports first_frame & multimodal_ref 3D/Depth video)
  if (plan.kind === "video" && snapshot.protocol === "comfy-worker") {
    const mode = locked.videoGenMode ?? "first_frame";
    const capabilityError = workerVideoCapabilityError(creds.trustedBaseUrl, creds.apiKey, snapshot.modelId, locked);
    if (capabilityError) throw new Error(capabilityError);
    const refImg = await loadLockedReferenceImage(projectDir, locked);
    const multiRefs = mode === "multimodal_ref" ? await loadLockedReferenceImages(projectDir, locked) : [];
    const refVideo = mode === "multimodal_ref" ? loadLockedReferenceVideo(projectDir, locked) : null;
    // Conversion awaits across slots. Recheck the declared contract against the actual
    // outgoing arrays, not only the files available before the conversion started.
    const finalError = workerVideoCapabilityError(creds.trustedBaseUrl, creds.apiKey, snapshot.modelId, {
      videoGenMode: mode, referenceItems: multiRefs, referenceVideoMediaPath: refVideo ? locked.referenceVideoMediaPath : null,
    });
    if (finalError) throw new Error(finalError);
    const confirmedSlots = snapshot.requestSnapshot?.sentReferenceItems;
    const actualSlots = (locked.referenceItems ?? []).slice(0, mode === "multimodal_ref" ? multiRefs.length : Number(!!refImg));
    if (!confirmedSlots || actualSlots.length !== confirmedSlots.length ||
        actualSlots.length !== (mode === "multimodal_ref" ? multiRefs.length : Number(!!refImg)) ||
        actualSlots.some((r, i) => r.mediaSha256 !== confirmedSlots[i]?.mediaSha256 ||
          r.mediaPath !== confirmedSlots[i]?.mediaPath || r.role !== confirmedSlots[i]?.role ||
          r.assetId !== confirmedSlots[i]?.assetId || r.slotIndex !== confirmedSlots[i]?.slotIndex) ||
        (!!refImg && (actualSlots[0]?.mediaSha256 !== locked.referenceMediaSha256 ||
          actualSlots[0]?.mediaPath !== locked.referenceMediaPath)) ||
        !!refVideo !== !!locked.referenceVideoMediaPath)
      throw new Error("Worker 实际图片或运动参考与已确认槽位不同，请重新准备。");
    const submitted = await submitComfyWorkerVideo(
      {
        baseUrl: creds.trustedBaseUrl,
        apiKey: creds.apiKey,
        modelId: snapshot.modelId,
        prompt: locked.finalPrompt,
        negativePrompt: locked.negativePrompt,
        durationSec: requestedSeconds(snapshot.protocol, snapshot.modelId, locked.durationSec),
        aspectRatio: locked.aspectRatio,
        imageBase64: refImg?.base64 ?? multiRefs[0]?.base64 ?? null,
        referenceVideoBase64: refVideo?.base64 ?? null,
        referenceImages: multiRefs.map((r) => ({ base64: r.base64, mime: r.mime })),
      },
      fetcher,
    );
    onUpdateJob({ remoteTaskId: submitted.taskId, progress: 30,
      providerSnapshot: JSON.stringify({ ...snapshot, workerReceipt: submitted.receipt }) });
    const media = await pollAndDownloadComfyWorkerVideo(
      {
        baseUrl: creds.trustedBaseUrl,
        apiKey: creds.apiKey,
        taskId: submitted.taskId,
        projectDir,
        pollIntervalMs,
        maxPollRounds,
        onProgress: (progress) => onUpdateJob({ progress }),
      },
      fetcher,
    );
    return { target: "shot-take", kind: "video", media, message: "ComfyUI 算力视频生成成功并已自动拉回本地保存" };
  }

  // 7. Shot first-frame image generation (Gemini Official, ComfyUI Worker, or OpenAI-compat)
  if (plan.kind === "image") {
    const refImgs = await loadLockedReferenceImages(projectDir, locked);
    const primaryRef = refImgs[0] ?? null;
    const media =
      snapshot.protocol === "gemini-official"
        ? await runGeminiImageGeneration(
            {
              baseUrl: creds.trustedBaseUrl,
              apiKey: creds.apiKey,
              modelId: snapshot.modelId,
              prompt: locked.finalPrompt,
              aspectRatio: locked.aspectRatio,
              projectDir,
              referenceImageBase64: primaryRef?.base64 ?? null,
              referenceImageMime: primaryRef?.mime ?? "image/jpeg",
              referenceImages: refImgs,
              onRemoteImageUrl: ctx.onRemoteImageUrl,
            } as Parameters<typeof runGeminiImageGeneration>[0],
            fetcher,
          )
        : snapshot.protocol === "comfy-worker"
          ? await runComfyWorkerImage(
              {
                baseUrl: creds.trustedBaseUrl,
                apiKey: creds.apiKey,
                modelId: snapshot.modelId,
                prompt: locked.finalPrompt,
                negativePrompt: locked.negativePrompt,
                aspectRatio: locked.aspectRatio,
                projectDir,
                referenceImageBase64: primaryRef?.base64 ?? null,
                onRemoteImageUrl: ctx.onRemoteImageUrl,
              } as Parameters<typeof runComfyWorkerImage>[0],
              fetcher,
            )
          : await runOpenAiImageGeneration(
              {
                baseUrl: creds.trustedBaseUrl,
                apiKey: creds.apiKey,
                modelId: snapshot.modelId,
                prompt: locked.finalPrompt,
                aspectRatio: locked.aspectRatio,
                projectDir,
                referenceImageBase64: primaryRef?.base64 ?? null,
                referenceImages: refImgs,
                onRemoteImageUrl: ctx.onRemoteImageUrl,
              } as Parameters<typeof runOpenAiImageGeneration>[0],
              fetcher,
            );
    if ((plan.targetRole ?? locked.targetRole) === "end_frame") {
      return {
        target: "shot-end-frame",
        media,
        message: "已生成尾帧候选，请在镜头下方选作尾帧。原绑定与模式未变。",
      };
    }
    return {
      target: "shot-take",
      kind: "image",
      media,
      message: "首帧候选图已生成（未覆盖当前定稿，确认满意后再点「采用」）",
    };
  }

  // 8. Speech TTS synthesis (Gemini Official, OpenAI-compat, Fish Audio, or ElevenLabs)
  if (plan.kind === "speech") {
    const voice = locked.speechVoice || "alloy";
    const ttsInput = {
      baseUrl: creds.trustedBaseUrl,
      apiKey: creds.apiKey,
      modelId: snapshot.modelId,
      text: locked.finalPrompt,
      voice,
      projectDir,
    };
    let media: { mediaPath: string; mediaSha256: string };
    if (snapshot.protocol === "gemini-official") {
      media = await runGeminiSpeechSynthesis({ ...ttsInput, speechStyle: locked.speechStyle }, fetcher);
    } else if (snapshot.protocol === "openai-tts") {
      media = await runOpenAiSpeechSynthesis(ttsInput, fetcher);
    } else if (snapshot.protocol === "fish-tts" || snapshot.protocol === "elevenlabs-tts") {
      if (!locked.speechVoice.trim()) throw new Error("该服务要求明确选择音色 ID");
      const result = snapshot.protocol === "fish-tts"
        ? await synthesizeFishAudioTts({ ...ttsInput, referenceId: locked.speechVoice }, fetcher)
        : await synthesizeElevenLabsTts({ ...ttsInput, voiceId: locked.speechVoice }, fetcher);
      if (result.audioBytes.length < 128) throw new Error("配音服务返回音频为空或不完整");
      media = saveContentAddressedBytes(projectDir, result.audioBytes, `.${result.ext}`);
    } else {
      throw new Error("此配音协议尚未验证，请选择已接通的配音服务。");
    }
    return {
      target: "shot-take",
      kind: "speech",
      media,
      message: "对白配音候选已生成（未覆盖当前定稿，确认后再采用）",
      promptSnapshotOverride: buildSpeechSnapshot(locked.finalPrompt, voice, locked.speechStyle, locked.speechOwner),
    };
  }

  throw new Error(`当前协议（${snapshot.protocol}）暂不支持此生成类型，请在模型中心切换协议。`);
}

export type RecoveredVideoQuery = {
  status: "succeed" | "failed" | "pending" | "missing_media";
  downloadUrl: string | null;
  inlineBase64?: string | null;
  downloadAuth: "none" | "bearer" | "gemini" | "xai";
  receipt?: XaiReceipt;
  errorMessage: string | null;
  rawStatusLabel: string;
};

export function supportsAsyncRecovery(protocol: LockedProviderSnapshot["protocol"]): boolean {
  return (
    protocol === "kling-video" ||
    protocol === "seedance-video" ||
    protocol === "gemini-official" ||
    protocol === "comfy-worker" ||
    protocol === "xai-official" || protocol === "oauth-grok"
  );
}

export async function queryRecoverableVideoTask(
  snapshot: LockedProviderSnapshot,
  creds: ResolvedCredentials,
  taskId: string,
  fetcher: typeof fetch,
): Promise<RecoveredVideoQuery> {
  if (snapshot.protocol === "xai-official") return queryXaiVideo(snapshot, creds, taskId, fetcher);
  if (snapshot.protocol === "kling-video") {
    const res = await queryKlingVideoTask(
      { baseUrl: creds.trustedBaseUrl, accessKey: creds.apiKey, secretKey: creds.secondaryKey ?? "", taskId, mode: snapshot.klingMode ?? "text2video" },
      fetcher,
    );
    return { status: res.status === "succeed" ? "succeed" : res.status === "failed" ? "failed" : "pending", downloadUrl: res.videoUrl, downloadAuth: "none", errorMessage: res.errorMessage, rawStatusLabel: res.status };
  }
  if (snapshot.protocol === "seedance-video") {
    const res = await querySeedanceVideoTask({ baseUrl: creds.trustedBaseUrl, apiKey: creds.apiKey, taskId }, fetcher);
    return { status: res.status === "succeeded" ? "succeed" : res.status === "failed" ? "failed" : "pending", downloadUrl: res.videoUrl, downloadAuth: "none", errorMessage: res.errorMessage, rawStatusLabel: res.status };
  }
  if (snapshot.protocol === "gemini-official") {
    const res = await queryGeminiVideoTask({ baseUrl: creds.trustedBaseUrl, apiKey: creds.apiKey, taskId }, fetcher);
    return { status: res.status === "succeeded" ? "succeed" : res.status, downloadUrl: res.videoUri, inlineBase64: res.videoBase64, downloadAuth: "gemini", errorMessage: res.errorMessage, rawStatusLabel: res.rawStatus };
  }
  if (snapshot.protocol === "comfy-worker") {
    const res = await queryComfyWorkerVideo({ baseUrl: creds.trustedBaseUrl, apiKey: creds.apiKey, taskId }, fetcher);
    return { status: res.status === "succeeded" ? "succeed" : res.status === "failed" ? "failed" : "pending", downloadUrl: res.downloadUrl, downloadAuth: "bearer", errorMessage: res.errorMessage, rawStatusLabel: res.status };
  }
  if (snapshot.protocol !== "oauth-grok" || snapshot.source !== "oauth" || snapshot.sourceId !== "grok-web")
    throw new Error("未知的查单来源，未发送。");
  const res = await queryGrokVideoTask({ baseUrl: creds.trustedBaseUrl, accessToken: creds.apiKey, taskId }, fetcher);
  return { status: res.status === "succeed" ? "succeed" : res.status === "failed" ? "failed" : "pending", downloadUrl: res.videoUrl, downloadAuth: "none", errorMessage: res.errorMessage, rawStatusLabel: res.status };
}

export async function downloadRecoveredVideo(
  query: RecoveredVideoQuery,
  creds: ResolvedCredentials,
  projectDir: string,
  fetcher: typeof fetch,
): Promise<{ mediaPath: string; mediaSha256: string }> {
  if (query.downloadAuth === "gemini") {
    return downloadVerifiedGeminiVideo(
      {
        baseUrl: creds.trustedBaseUrl,
        apiKey: creds.apiKey,
        videoUri: query.downloadUrl,
        videoBase64: query.inlineBase64 ?? null,
        projectDir,
      },
      fetcher,
    );
  }
  if (!query.downloadUrl) throw new Error("远端未提供可下载的视频地址");
  if (query.downloadAuth === "xai") return downloadXaiVideo(query.downloadUrl, projectDir, fetcher);
  if (query.downloadAuth === "bearer") {
    return downloadVerifiedComfyVideo({ downloadUrl: query.downloadUrl, apiKey: creds.apiKey, projectDir }, fetcher);
  }
  return downloadVerifiedKlingMp4({ videoUrl: query.downloadUrl, projectDir }, fetcher);
}
