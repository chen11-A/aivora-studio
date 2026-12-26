import type { GeminiTokenUsage } from "./gemini-official-adapter";

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readChatCompletion(data: unknown, limit: number) {
  const choice: unknown = object(data) && Array.isArray(data.choices) ? data.choices[0] : undefined;
  if (!object(data) || !object(choice) || !object(choice.message) || typeof choice.message.content !== "string") {
    throw Error("模型返回的文本结构无效，请先核对原请求与费用。");
  }
  const text = choice.message.content.trim();
  if (!text) throw Error("模型未返回文本内容，请核对原请求。");
  const receipt = object(data.usage) ? data.usage : undefined;
  function subset(detail: unknown, key: string) {
    if (detail === undefined) return 0;
    if (!object(detail)) return null;
    return key in detail ? detail[key] : 0;
  }
  const input = receipt?.prompt_tokens;
  const output = receipt?.completion_tokens;
  const total = receipt?.total_tokens;
  const cached = subset(receipt?.prompt_tokens_details, "cached_tokens");
  const reasoning = subset(receipt?.completion_tokens_details, "reasoning_tokens");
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
