import { saveContentAddressedBytes } from "../storage/cas-file";
import { synthesizeElevenLabsTts, synthesizeFishAudioTts } from "./dialogue-media-adapters";
import { runGeminiSpeechSynthesis } from "./gemini-official-adapter";
import { runOpenAiSpeechSynthesis } from "./openai-compat-adapter";

export async function runProviderSpeech(input: {
  protocol: string; baseUrl: string; apiKey: string; modelId: string; text: string; voice: string; projectDir: string; speechStyle?: string;
}, fetcher: typeof fetch): Promise<{ mediaPath: string; mediaSha256: string }> {
  if (input.protocol === "gemini-official") return runGeminiSpeechSynthesis(input, fetcher);
  if (input.protocol === "openai-tts") return runOpenAiSpeechSynthesis(input, fetcher);
  if (!input.voice.trim()) throw new Error("该服务要求明确选择音色 ID");
  const result = input.protocol === "fish-tts"
    ? await synthesizeFishAudioTts({ ...input, referenceId: input.voice }, fetcher)
    : input.protocol === "elevenlabs-tts"
      ? await synthesizeElevenLabsTts({ ...input, voiceId: input.voice }, fetcher)
      : null;
  if (!result) throw new Error("此配音协议尚未验证，请选择已接通的配音服务。");
  if (result.audioBytes.length < 128) throw new Error("配音服务返回音频为空或不完整");
  return saveContentAddressedBytes(input.projectDir, result.audioBytes, `.${result.ext}`);
}
