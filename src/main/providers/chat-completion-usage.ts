import type { GeminiTokenUsage } from "./gemini-official-adapter";

export function readChatCompletion(data: {
  choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
  usage?: {
    prompt_tokens?: number; completion_tokens?: number; total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
}, limit: number) {
  const choice = data.choices?.[0];
  const text = choice?.message?.content?.trim();
  if (!text) throw Error("模型未返回文本内容，请核对原请求。");
  const receipt = data.usage;
  const input = receipt?.prompt_tokens;
  const output = receipt?.completion_tokens;
  const total = receipt?.total_tokens;
  const cached = receipt?.prompt_tokens_details?.cached_tokens ?? 0;
  const reasoning = receipt?.completion_tokens_details?.reasoning_tokens ?? 0;
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  let usage: GeminiTokenUsage | null = null;
  // Both details are subsets. Do not charge reasoning twice or apply a vendor-specific cache discount.
  if (count(input) && input > 0 && count(output) && output > 0 && output <= limit &&
      count(total) && total === input + output && count(cached) && cached <= input &&
      count(reasoning) && reasoning <= output) {
    usage = { inputTokens: input, outputTokens: output - reasoning, thoughtTokens: reasoning,
      cachedInputTokens: cached, totalTokens: total };
  }
  return { text, usage, incomplete: (choice?.finish_reason != null && choice.finish_reason !== "stop") ||
    (count(output) && output > limit) };
}
