import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { OAuthAccountView, RouteBinding } from "../../shared/types/provider";
import type { OAuthManager } from "../auth/auth-manager";
import { CHATGPT_RESOURCE, completeChatGptResponsesStill } from "../auth/chatgpt-oauth";
import type { consumeAuxiliaryApproval } from "../jobs/auxiliary-approval";
import { budgetedTextFetch, runMemberVision } from "../jobs/budgeted-fetch";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";

/** A review uses only the chosen route. Loss of a connection must not select a paid substitute. */
export function resolveVisualReviewConnection(
  binding: RouteBinding | null,
  chatGptAccount: OAuthAccountView | null,
  creds: ReturnType<GlobalConfigStore["getProviderCredentials"]>,
  oauth?: OAuthManager,
) {
  if (!binding) return null;
  if (
    binding.source === "oauth" &&
    binding.sourceId === "chatgpt-web" &&
    oauth &&
    chatGptAccount?.status === "connected" &&
    chatGptAccount.models.includes(binding.modelId) &&
    chatGptAccount.catalog?.imageInputs?.[binding.modelId] === "declared"
  ) {
    return {
      kind: "chatgpt" as const,
      binding,
      providerName: `ChatGPT (${chatGptAccount.accountLabel || "会员账号"})`,
      oauth,
      directory: {
        models: chatGptAccount.models,
        catalog: chatGptAccount.catalog,
        imageInputs: chatGptAccount.catalog.imageInputs,
      },
    };
  }
  if (
    binding.source === "provider" &&
    creds?.view.enabled &&
    creds.apiKey.trim() && creds.view.models.includes(binding.modelId) &&
    (creds.view.protocol === "openai-chat" || creds.view.protocol === "gemini-official")
  ) {
    return { kind: "provider" as const, binding, providerName: creds.view.name, creds };
  }
  return null;
}

export async function requestApprovedVisualReview(input: {
  projects: ProjectStore;
  globalConfig: GlobalConfigStore;
  projectId: string;
  shotId: string;
  fetcher?: typeof fetch;
  approvalId: string;
  assertApproval: ReturnType<typeof consumeAuxiliaryApproval>;
  assertReviewCurrent: (phase: "before" | "after") => void;
  connection: NonNullable<ReturnType<typeof resolveVisualReviewConnection>>;
  identity: string;
  prompt: string;
  reviewImgAbs: string;
  reviewMime: string;
  uploadSha: string;
}): Promise<string> {
  const { connection, assertApproval, assertReviewCurrent, prompt, reviewImgAbs, reviewMime, uploadSha } = input;
  const { binding } = connection;
  const request: Parameters<typeof budgetedTextFetch>[0] = {
    projects: input.projects,
    globalConfig: input.globalConfig,
    outbound: assertApproval.outbound,
    scope: { ...assertApproval.scope, digests: [...(assertApproval.scope.digests ?? []), uploadSha] },
    projectId: input.projectId,
    shotId: input.shotId,
    modelId: binding.modelId,
    providerLabel: connection.providerName,
    purpose: "视觉审片",
    prompt,
    identity: input.identity,
    fetcher: input.fetcher ?? fetch,
    approvalId: input.approvalId,
    assertCurrent: () => {
      try {
        assertReviewCurrent("before");
        assertApproval();
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(reason.includes("未发送") ? reason : "审片请求未发送。" + reason);
      }
    },
    rateLimit: connection.kind === "chatgpt"
      ? {
          protocol: "chatgpt-oauth",
          sourceId: "chatgpt-web",
          baseUrl: CHATGPT_RESOURCE,
          capability: "visual_qc",
        }
      : {
          protocol: connection.creds.view.protocol,
          sourceId: binding.sourceId,
          baseUrl: connection.creds.view.baseUrl,
          capability: "visual_qc",
        },
  };

  const fetcher: typeof fetch = async (url, init) => {
    if (String(url) !== assertApproval.endpoint) {
      throw new Error("审片服务地址与确认页不一致，未发送画面。");
    }
    return budgetedTextFetch(request)(url, init);
  };
  assertApproval();
  const frameBytes = readFileSync(reviewImgAbs);
  if (createHash("sha256").update(frameBytes).digest("hex") !== uploadSha) {
    throw new Error("审片图片与已确认的内容不一致，未发送画面。");
  }
  let rawReply = "";
  if (connection.kind === "chatgpt") {
    const { oauth, directory } = connection;
    const accessToken = await oauth.getValidAccessToken("chatgpt-web");
    if (assertApproval.endpoint !== CHATGPT_RESOURCE + "/responses") throw new Error("审片地址与授权不匹配。");
    rawReply = await runMemberVision(request, send => completeChatGptResponsesStill(
      {
        model: binding.modelId,
        text: prompt,
        accessToken,
        directory,
        frame: frameBytes,
        isApproved: (m, t, frameSha) => {
          assertReviewCurrent("before");
          assertApproval();
          return m === binding.modelId && t === prompt && frameSha === uploadSha;
        },
      },
      send,
    ));
  } else if (connection.creds.view.protocol === "gemini-official") {
    const imgBase64 = frameBytes.toString("base64");
    const cleanBase = connection.creds.view.baseUrl.replace(/\/+$/, "");
    const modelId = binding.modelId.replace(/^models\//, "");
    const res = await fetcher(
      `${cleanBase}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": connection.creds.apiKey },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                { text: prompt },
                { inlineData: { mimeType: reviewMime, data: imgBase64 } },
              ],
            },
          ],
          generationConfig: { temperature: 0.2 },
        }),
        signal: AbortSignal.timeout(45_000),
      },
    );
    if (!res.ok) throw new Error(`Gemini 视觉接口返回 HTTP ${res.status}`);
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    rawReply = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("\n") ?? "";
  } else {
    const imgBase64 = frameBytes.toString("base64");
    const cleanBase = connection.creds.view.baseUrl.replace(/\/+$/, "");
    const res = await fetcher(`${cleanBase}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${connection.creds.apiKey}`,
      },
      body: JSON.stringify({
        model: binding.modelId,
        temperature: 0.2,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: `data:${reviewMime};base64,${imgBase64}` } },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) throw new Error(`视觉审片接口返回 HTTP ${res.status}`);
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    rawReply = json.choices?.[0]?.message?.content ?? "";
  }

  if (!rawReply.trim()) throw new Error("视觉模型返回了空内容");
  return rawReply;
}

export function parseVisionJson(raw: string): { score: number | null; issues: string[]; summary: string } {
  const trimmed = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  const match = /\{[\s\S]*\}/.exec(trimmed);
  if (!match) {
    return { score: null, issues: [], summary: trimmed.slice(0, 320) };
  }
  try {
    const obj = JSON.parse(match[0]) as { score?: unknown; issues?: unknown; summary?: unknown };
    const score =
      typeof obj.score === "number" && Number.isFinite(obj.score)
        ? Math.max(0, Math.min(100, Math.round(obj.score)))
        : null;
    const issues = Array.isArray(obj.issues)
      ? obj.issues
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .slice(0, 8)
      : [];
    const summary =
      typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : "已完成画面审片";
    return { score, issues, summary };
  } catch {
    return { score: null, issues: [], summary: trimmed.slice(0, 320) };
  }
}
