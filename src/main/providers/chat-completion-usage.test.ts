import { expect, it } from "vitest";
import { readChatCompletion } from "./chat-completion-usage";
import { runOpenAiChatCompletion } from "./openai-compat-adapter";
import { directorCatalog } from "../skills/director-outbound";
import type { ModelCenterSnapshot } from "../../shared/types/provider";

const choices = [{ message: { content: "剧本" }, finish_reason: "stop" }];
const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20,
  completion_tokens_details: { reasoning_tokens: 3 } };

it.each([
  ["https://api.openai.com/v1", "max_completion_tokens", "max_tokens"],
  ["https://example.invalid/v1", "max_tokens", "max_completion_tokens"],
])("bounds the outgoing request once at %s", async (baseUrl, key, other) => {
  const requests: Record<string, unknown>[] = [];
  const result = await runOpenAiChatCompletion({ baseUrl, apiKey: "test-only", modelId: "gpt-4o",
    systemPrompt: "导演", userPrompt: "拆镜", maxOutputTokens: 8192 }, async (_, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ choices, usage });
    });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.[key]).toBe(8192);
  expect(requests[0]?.[other]).toBeUndefined();
  expect(result.usage).toMatchObject({ inputTokens: 12, outputTokens: 5, thoughtTokens: 3, totalTokens: 20 });
});

it("validates unknown reply shapes and never settles malformed usage", () => {
  for (const value of [null, { choices: {} }, { choices: [{ message: { content: [1] } }] }]) {
    expect(() => readChatCompletion(value, 8)).toThrow(/文本结构/);
  }
  for (const detail of [null, [], "invalid", { reasoning_tokens: -1 }]) {
    expect(readChatCompletion({ choices, usage: { ...usage, completion_tokens_details: detail } }, 8).usage).toBeNull();
  }
});

it("does not invent usage or accept a truncated proposal", () => {
  expect(readChatCompletion({ choices }, 10).usage).toBeNull();
  expect(readChatCompletion({ choices, usage: { ...usage, total_tokens: 19 } }, 10).usage).toBeNull();
  expect(readChatCompletion({ choices, usage }, 7)).toMatchObject({ usage: null, incomplete: true });
  expect(readChatCompletion({ choices: [{ ...choices[0]!, finish_reason: "length" }], usage }, 8).incomplete).toBe(true);
});

it("distinguishes the second scene after a same-model catalogue refresh", () => {
  const state = { vaultAvailable: true, routing: { script: { source: "provider", sourceId: "p", modelId: "gpt-4o" } },
    providers: [{ id: "p", enabled: true, hasSecret: true, protocol: "openai-chat", baseUrl: "https://api.openai.com/v1",
      models: ["gpt-4o"], catalogModels: ["gpt-4o"], catalogCheckedAt: "2025-01-01T00:00:00.000Z" }],
  } as unknown as ModelCenterSnapshot;
  const sceneOne = directorCatalog(state);
  state.providers[0]!.catalogCheckedAt = "2025-01-01T00:01:00.000Z";
  expect(directorCatalog(state)).not.toEqual(sceneOne);
  state.providers[0]!.catalogError = "unavailable";
  expect(() => directorCatalog(state)).toThrow();
});
