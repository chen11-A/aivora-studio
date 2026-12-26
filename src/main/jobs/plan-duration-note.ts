import type { Shot, VideoGenMode } from "../../shared/types/domain";
import type { GenerationPlan } from "../../shared/types/jobs";
import { clampKlingDurationStr } from "../providers/kling-adapter";
import { clampSeedanceDurationSec } from "../providers/seedance-adapter";
import { quotePaidAction } from "./budget-pricing";

export function buildPlanDurationNote(input: { shot: Shot | null; kind: GenerationPlan["kind"]; protocol: string; modelId: string; endFramePath: string | null; videoGenMode: VideoGenMode; nativeAudioEnabled: boolean; isEndFrameImage: boolean; hasFirstFrame: boolean; resolution?: Parameters<typeof quotePaidAction>[0]["resolution"] }): string | null {
  const { shot, kind, protocol, modelId } = input;
  if (protocol === "xai-official") {
    if (kind === "image") return "xAI 请求 1 张 1K 图像，使用已确认的单图时按编辑计价。";
    if (kind === "video" && shot) return `xAI 请求 ${Math.ceil(shot.durationSec)} 秒 · 剪辑计划 ${shot.durationSec} 秒 · ${input.resolution} · ${input.hasFirstFrame ? "首帧决定画幅" : "按项目画幅"} · ${input.nativeAudioEnabled ? "含原声" : "请求静音"}`;
  }
  if (!shot) return null;
  if (kind === "video" && protocol === "kling-video") return `可灵接口按 ${clampKlingDurationStr(modelId, shot.durationSec)}s 档计费生成${input.endFramePath ? "（含首尾帧闭环）" : ""}，成片将按本镜 ${shot.durationSec}s 区间裁切采用`;
  if (kind === "video" && protocol === "seedance-video") {
    const sec = clampSeedanceDurationSec(modelId, shot.durationSec);
    const mode = input.videoGenMode === "first_last" ? "首尾帧桥接" : input.videoGenMode === "multimodal_ref" ? "多模态参考" : "首帧图生";
    return `即梦 Seedance（${mode}）按 ${sec}s 整数档生成${input.nativeAudioEnabled ? "并请求原生音画同出" : ""}，成片将按本镜 ${shot.durationSec}s 区间裁切采用`;
  }
  if (kind === "video" && protocol === "gemini-official") {
    const quote = quotePaidAction({ kind: "video", durationSec: Math.ceil(shot.durationSec), modelId, resolution: input.resolution });
    return `Gemini 请求 ${Math.ceil(shot.durationSec)} 秒 · 剪辑计划 ${shot.durationSec} 秒 · ${quote.summary}`;
  }
  if (kind === "video" && protocol === "comfy-worker") return `将发送至已配置的 ComfyUI 算力 Worker（按 ${shot.durationSec}s 渲染）`;
  if (input.isEndFrameImage) return input.hasFirstFrame ? "将以当前确认首帧 + 锁定形象为参考生成目标尾帧，完成后自动绑定并切换「首尾帧桥接」" : "当前尚未确认首帧，将按锁定形象与收镜状态生成目标尾帧并自动绑定「首尾帧桥接」";
  return null;
}
