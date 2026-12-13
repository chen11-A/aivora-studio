// Only this route's single-speaker Interactions schema has been checked.
// https://aistudio.google.com/docs/speech-generation
export const SPEECH_STYLE_MAX = 100;
export const SPEECH_STYLE_SKIPPED = "当前模型不支持「怎么说」，本次只读台词。";

export function supportsSpeechStyle(route: { protocol: string; modelId: string; baseUrl: string }): boolean {
  return route.protocol === "gemini-official" && route.modelId === "gemini-3.8-flash-tts" &&
    /^https:\/\/generativelanguage\.googleapis\.com(?:\/v1beta)?\/?$/.test(route.baseUrl.trim());
}
