import type { VideoGenMode } from "../../shared/types/domain";
import type { GlobalConfigStore } from "../storage/global-store";
import { clampSeedanceDurationSec } from "../providers/seedance-adapter";
import { clampKlingDurationStr } from "../providers/kling-adapter";
import { getWorkerCapabilities } from "../providers/worker-capabilities";
import { runLiveVideoProviderPreflight } from "./live-preprod-gate";

export function videoInputBlockingReason(input: { mode: VideoGenMode; hasFirst: boolean; hasReference: boolean; endPath: string | null; endHash: string | null; referenceVideoPath: string | null; referenceVideoHash: string | null }): string | null {
  if (input.mode === "first_last") {
    if (!input.hasFirst) return "首尾帧桥接模式需要先确认本镜首帧（可先 AI 生首帧或抽取上镜尾帧）。";
    if (!input.endPath || !input.endHash) return "首尾帧桥接模式缺少有效尾帧图，请先在分镜属性中导入或 AI 生成目标尾帧，或切回「首帧图生」。";
  }
  if (input.mode === "multimodal_ref" && input.referenceVideoPath && !input.referenceVideoHash) return "当前镜头绑定的参考视频文件已丢失，请重新导入或清除参考视频。";
  return null;
}

export function preparedVideoPreflight(input: Omit<Parameters<typeof runLiveVideoProviderPreflight>[0], "subjectImageCount" | "workerCapability"> & { referenceRoles: string[]; providerId?: string; globalConfig: GlobalConfigStore }) {
  const mode = input.videoGenMode ?? "first_frame";
  if (!Number.isFinite(input.durationSec) || input.durationSec <= 0)
    return { ok: false as const, reason: "生成时长必须为正数。" };
  if (mode === "first_last" && (input.referenceRoles[0] !== "first_frame" ||
      input.referenceRoles[1] !== "last_frame"))
    return { ok: false as const, reason: "首帧和尾帧必须分别是有效图片，不能缺帧、共用文件或以普通参考图代替。" };
  if (mode === "multimodal_ref" && input.referenceRoles.length === 0 && !input.hasReferenceVideo)
    return { ok: false as const, reason: "多参考模式缺少可发送的图片或视频。请补齐，或主动改选首帧图生。" };
  if (input.protocol === "gemini-official" && mode === "multimodal_ref" && input.referenceRoles.length > 6)
    return { ok: false as const, reason: "当前 Google 接口最多提交 6 张参考图，请减少后重新确认。" };
  if (input.protocol === "comfy-worker") {
    if (mode === "first_last") return { ok: false as const, reason: "Worker 当前没有独立的尾帧槽，请明确改选后重新确认。" };
    if (mode === "multimodal_ref" && input.referenceRoles.length > 6)
      return { ok: false as const, reason: "当前 Worker 对接最多列明 6 张参考图，请减少后重新确认，不会自动截断。" };
    if (mode === "first_frame") return { ok: true as const, notice: "Worker 仅发送主图和文字，不发送其他图片或运动参考。" };
  }
  if (input.protocol === "seedance-video" && (input.durationSec > clampSeedanceDurationSec(input.modelId, input.durationSec) ||
      (mode === "multimodal_ref" && input.referenceRoles.length > 9)))
    return { ok: false as const, reason: "即梦生成时长或参考数量超出当前档位，请先拆镜或减少参考图。" };
  if (input.protocol === "kling-video" && input.durationSec > Number(clampKlingDurationStr(input.modelId, input.durationSec)))
    return { ok: false as const, reason: "可灵当前档位生成长度不足，请先拆镜或缩短时长。" };
  const creds = input.protocol === "comfy-worker" && input.providerId ? input.globalConfig.getProviderCredentials(input.providerId) : null;
  return runLiveVideoProviderPreflight({ ...input,
    workerCapability: creds ? getWorkerCapabilities(creds.view.baseUrl, creds.apiKey, input.modelId) : null,
    subjectImageCount: input.videoGenMode === "multimodal_ref" ? input.referenceRoles.length : input.referenceRoles.filter((role) => role !== "first_frame" && role !== "last_frame").length,
  });
}
