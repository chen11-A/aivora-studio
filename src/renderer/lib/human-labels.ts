import type { AssetKind, Job } from "@shared/types/domain";
import type { CustomProviderProtocol } from "@shared/types/provider";

export const VOICE_PRESETS = [
  { id: "", label: "暂未指定声线" },
  { id: "zh_female_warm", label: "女声 · 温柔叙事" },
  { id: "zh_female_crisp", label: "女声 · 清亮灵动" },
  { id: "zh_male_elder", label: "男声 · 沉稳长者" },
  { id: "zh_male_calm", label: "男声 · 磁性青年" },
  { id: "zh_narrator", label: "旁白 · 纪录片质感" },
] as const;

export function getVoicePresetLabel(voiceId: string | null | undefined): string {
  if (!voiceId) return "未设置";
  return VOICE_PRESETS.find((v) => v.id === voiceId)?.label ?? voiceId;
}

export function getAssetKindLabel(kind: AssetKind): string {
  if (kind === "character") return "角色";
  if (kind === "scene") return "场景";
  if (kind === "prop") return "道具";
  return "配乐";
}

export function getProtocolBadgeLabel(protocol: CustomProviderProtocol): string {
  switch (protocol) {
    case "gemini-official":
      return "Gemini 全家桶";
    case "seedance-video":
      return "即梦视频";
    case "kling-video":
      return "可灵视频";
    case "comfy-worker":
      return "ComfyUI 算力";
    case "fal-3d":
      return "fal 3D/真深度";
    case "tripo-3d":
      return "Tripo 3D";
    case "hunyuan-3d":
      return "腾讯混元 3D";
    case "xai-official": return "xAI API";
    case "openai-chat":
      return "对话拆镜";
    case "openai-image":
      return "生图接口";
    case "openai-tts":
      return "配音接口";
    case "fish-tts":
      return "Fish 配音/克隆";
    case "elevenlabs-tts":
      return "ElevenLabs 配音";
    case "cosyvoice-worker":
      return "CosyVoice 本地";
    case "lipsync-cloud":
      return "云端对口型";
    case "lipsync-worker":
      return "本地对口型";
    case "sts-elevenlabs":
      return "ElevenLabs 换声";
    case "sts-seedvc-worker":
      return "Seed-VC 换声";
  }
}

export function getProtocolDefaultName(protocol: CustomProviderProtocol): string {
  switch (protocol) {
    case "gemini-official":
      return "Google Gemini 官方";
    case "seedance-video":
      return "即梦 Seedance 官方";
    case "kling-video":
      return "可灵 Kling 官方";
    case "comfy-worker":
      return "ComfyUI 远程算力";
    case "fal-3d":
      return "fal.ai 3D 与真深度网关";
    case "tripo-3d":
      return "Tripo3D 官方";
    case "hunyuan-3d":
      return "腾讯混元 3D";
    case "xai-official": return "xAI API";
    case "openai-chat":
      return "自定义对话模型";
    case "openai-image":
      return "自定义生图模型";
    case "openai-tts":
      return "自定义配音模型";
    case "fish-tts":
      return "Fish Audio 情感配音";
    case "elevenlabs-tts":
      return "ElevenLabs v3 配音";
    case "cosyvoice-worker":
      return "CosyVoice 2 本地配音";
    case "lipsync-cloud":
      return "云端 Lip-Sync 口型同步";
    case "lipsync-worker":
      return "ComfyUI 本地对口型";
    case "sts-elevenlabs":
      return "ElevenLabs STS 换声";
    case "sts-seedvc-worker":
      return "Seed-VC 零样本换声";
  }
}

export function getJobKindLabel(kind: Job["kind"]): string {
  if (kind === "image") return "首帧生图";
  if (kind === "video") return "镜头视频";
  if (kind === "speech") return "角色配音";
  return "AI 生成";
}
