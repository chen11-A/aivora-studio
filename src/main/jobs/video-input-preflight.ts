import type { VideoGenMode } from "../../shared/types/domain";
import type { GlobalConfigStore } from "../storage/global-store";
import { getWorkerCapabilities } from "../providers/worker-capabilities";
import { runLiveVideoProviderPreflight } from "./live-preprod-gate";

export function videoInputBlockingReason(input: { mode: VideoGenMode; hasFirst: boolean; hasReference: boolean; endPath: string | null; endHash: string | null; referenceVideoPath: string | null; referenceVideoHash: string | null }): string | null {
  if (input.mode === "first_last") {
    if (!input.hasFirst && !input.hasReference) return "首尾帧桥接模式需要先确认本镜首帧（可先 AI 生首帧或抽取上镜尾帧）。";
    if (!input.endPath || !input.endHash) return "首尾帧桥接模式缺少有效尾帧图，请先在分镜属性中导入或 AI 生成目标尾帧，或切回「首帧图生」。";
  }
  if (input.mode === "multimodal_ref" && input.referenceVideoPath && !input.referenceVideoHash) return "当前镜头绑定的参考视频文件已丢失，请重新导入或清除参考视频。";
  return null;
}

export function preparedVideoPreflight(input: Omit<Parameters<typeof runLiveVideoProviderPreflight>[0], "subjectImageCount" | "workerCapability"> & { referenceRoles: string[]; providerId?: string; globalConfig: GlobalConfigStore }) {
  const creds = input.protocol === "comfy-worker" && input.providerId ? input.globalConfig.getProviderCredentials(input.providerId) : null;
  return runLiveVideoProviderPreflight({ ...input,
    workerCapability: creds ? getWorkerCapabilities(creds.view.baseUrl, creds.apiKey, input.modelId) : null,
    subjectImageCount: input.videoGenMode === "multimodal_ref" ? input.referenceRoles.length : input.referenceRoles.filter((role) => role !== "first_frame" && role !== "last_frame").length,
  });
}
