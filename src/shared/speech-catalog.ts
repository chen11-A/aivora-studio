import type { LockedGenerationInput } from "./types/jobs";
import type { ModelCenterSnapshot } from "./types/provider";

export function dedicatedSpeech(protocol: string) {
  return protocol === "elevenlabs-tts" || protocol === "fish-tts";
}

export function speechCatalogProblem(center: ModelCenterSnapshot, route: { sourceId: string; protocol: string },
  input: Pick<LockedGenerationInput, "speechVoice" | "speechTurns">): string | null {
  if (route.protocol === "cosyvoice-worker") return "CosyVoice 暂未接通。";
  if (!dedicatedSpeech(route.protocol)) return null;
  const service = center.providers.find(p => p.id === route.sourceId && p.protocol === route.protocol);
  const ids = new Set(service?.voiceIds ?? []);
  const requested = input.speechTurns?.length ? input.speechTurns.map(t => t.voiceId) : [input.speechVoice];
  const index = requested.findIndex(v => !v || !ids.has(v));
  return index < 0 ? null : `第 ${index + 1} 句声线未在当前服务目录确认。请刷新目录并为角色选择已获许可的音色。`;
}
