import type { CustomProviderProtocol } from "@shared/types/provider";

export type ProviderProtocolPreset = {
  id: CustomProviderProtocol;
  label: string;
  defaultUrl: string;
  defaultModels: string;
  keyPlaceholder: string;
  hint: string;
  presetEndpoint: boolean;
};

export const V3_DIALOGUE_PROVIDER_PROTOCOLS: ProviderProtocolPreset[] = [
  {
    id: "fish-tts",
    label: "Fish Audio 情感与多语种克隆 TTS（Drama-3 / S2.1）",
    defaultUrl: "https://api.fish.audio",
    defaultModels: "s2.1-pro, drama-3",
    keyPlaceholder: "粘贴 Fish Audio API Key",
    hint: "支持方括号副语言标签 [sighs] [whispers] [sneering] 与多语种零样本克隆（注意勿用旧版圆括号）。",
    presetEndpoint: true,
  },
  {
    id: "elevenlabs-tts",
    label: "ElevenLabs v3 戏剧对话配音（支持内联舞台指令）",
    defaultUrl: "https://api.elevenlabs.io",
    defaultModels: "eleven_v3, eleven_multilingual_v2",
    keyPlaceholder: "粘贴 ElevenLabs xi-api-key",
    hint: "默认使用低稳定度表达档（stability=0.38）以充分激活 [sighs] [laughs] [whispers] 演技。",
    presetEndpoint: true,
  },
  {
    id: "cosyvoice-worker",
    label: "本地 / Colab CosyVoice 2 / IndexTTS2 配音服务",
    defaultUrl: "http://127.0.0.1:9880",
    defaultModels: "cosyvoice-2, indextts-2",
    keyPlaceholder: "可选 Worker Bearer Token（无鉴权填 local）",
    hint: "零抽卡费本地中文情感与时长精确控长配音，支持上传参考干声克隆角色音色。",
    presetEndpoint: false,
  },
  {
    id: "lipsync-cloud",
    label: "通用云端 Lip-Sync（需兼容 /v1/lipsync）",
    defaultUrl: "https://api.sync.so",
    defaultModels: "lipsync-2, kling-lipsync",
    keyPlaceholder: "粘贴 Lip-Sync 服务 API Key",
    hint: "严禁对已开口视频二次叠嘴型；建议用「relaxed lips at rest」静默底板配音后执行唯一一次口型同步。",
    presetEndpoint: false,
  },
  {
    id: "lipsync-worker",
    label: "通用本地对口型 Worker（/v1/lipsync）",
    defaultUrl: "http://127.0.0.1:8188",
    defaultModels: "latentsync-1.6, sonic-1024",
    keyPlaceholder: "可选 Worker Bearer Token（无鉴权填 local）",
    hint: "需要服务端实现 /v1/lipsync；请先核实自己的 Worker 协议。",
    presetEndpoint: false,
  },
  {
    id: "sts-elevenlabs",
    label: "ElevenLabs STS 换声保口型（原生音画声纹统一）",
    defaultUrl: "https://api.elevenlabs.io",
    defaultModels: "eleven_multilingual_sts_v2",
    keyPlaceholder: "粘贴 ElevenLabs xi-api-key",
    hint: "提取原生视频人声后替换为锁定角色音色，100% 保留哭笑气口与原视频唇动对齐。",
    presetEndpoint: true,
  },
  {
    id: "sts-seedvc-worker",
    label: "本地 / Colab Seed-VC 零样本换声（0 采样误差保口型）",
    defaultUrl: "http://127.0.0.1:8188",
    defaultModels: "seed-vc-dit-25",
    keyPlaceholder: "可选 Worker Bearer Token（无鉴权填 local）",
    hint: "仅需 5–25s 干净角色干声即可把原生视频人声无损重铸为目标角色音色，显存仅 ~1.5GB。",
    presetEndpoint: false,
  },
];
