// Project presets stay stable. Resolve their wire names only at the provider boundary.
// https://aistudio.google.com/docs/speech-generation#prebuilt-voices
// https://developers.openai.com/api/docs/guides/text-to-speech#voice-options
const speechPresets = new Map([
  ["zh_female_warm", { gemini: "Sulafat", openai: "nova" }],
  ["zh_female_crisp", { gemini: "Zephyr", openai: "shimmer" }],
  ["zh_male_elder", { gemini: "Charon", openai: "onyx" }],
  ["zh_male_calm", { gemini: "Algieba", openai: "echo" }],
  ["zh_narrator", { gemini: "Kore", openai: "alloy" }],
]);

export function mapGeminiVoice(rawVoice: string): string {
  const voice = rawVoice.trim();
  if (/^[A-Z][a-z]+$|^voice_[a-zA-Z0-9_-]+$/.test(voice)) return voice;
  const id = voice.toLowerCase();
  const preset = speechPresets.get(id);
  if (preset) return preset.gemini;
  // Legacy aliases are whole IDs, never substrings ("female" also contains "male").
  if (["male", "elder", "onyx"].includes(id)) return "Charon";
  if (["young", "puck", "echo"].includes(id)) return "Puck";
  if (["soft", "zephyr"].includes(id)) return "Zephyr";
  return "Kore";
}

export function mapOpenAiVoice(baseUrl: string, voice: string): string {
  // Third-party compatibility endpoints can have their own voice catalog.
  if (new URL(baseUrl).origin !== "https://api.openai.com") return voice || "alloy";
  return speechPresets.get(voice.trim().toLowerCase())?.openai ?? (voice || "alloy");
}
