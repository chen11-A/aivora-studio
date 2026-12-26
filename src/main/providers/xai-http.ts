import { isXaiApiBase, supportsXaiModel, XAI_API_BASE } from "../../shared/xai-api";
import { AmbiguousRemoteError } from "./video-task-runtime";
import { RemoteRequestRejectedError } from "./remote-rejection";

// https://docs.grok.com/developers/cost-tracking • $1 = 10^10 ticks.
// Keep the receipt in whole ticks. Never promote a fractional-cent rounded estimate to actual payment.
export type XaiReceipt = { actualCents?: number; reconciledEstimatedCents?: number; note: string };
export function xaiReceipt(body: { usage?: { cost_in_usd_ticks?: unknown } }): XaiReceipt | undefined {
  const ticks = body.usage?.cost_in_usd_ticks;
  if (typeof ticks !== "number" || !Number.isSafeInteger(ticks) || ticks < 0) return undefined;
  const cents = ticks / 100_000_000;
  const note = "xAI 回执 " + ticks + " USD ticks（1 美元为 100 亿 ticks）。";
  return Number.isInteger(cents) ? { actualCents: cents, note }
    : { reconciledEstimatedCents: Math.ceil(cents), note: note + "含小数美分，预算按整分向上估算。" };
}

type XaiAuth = { baseUrl: string; apiKey: string };

function xaiHeaders(auth: XaiAuth) {
  if (!isXaiApiBase(auth.baseUrl) || !auth.apiKey.trim() || /[\r\n]/.test(auth.apiKey))
    throw new Error("xAI API 需要独立的官方地址与有效密钥。");
  return { Authorization: "Bearer " + auth.apiKey.trim() };
}

/** No implicit discovery, transport switch, session cookies or POST retry. */
export async function xaiPost<T>(
  auth: XaiAuth, path: "chat/completions" | "images/generations" | "images/edits" | "videos/generations",
  body: object, fetcher: typeof fetch,
): Promise<T> {
  const headers = xaiHeaders(auth);
  // The queue can throw synchronously *before* dispatch (cancellation, rights or approval).
  const pending = fetcher(XAI_API_BASE + "/" + path, {
    method: "POST", redirect: "error", credentials: "omit",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body), signal: AbortSignal.timeout(120_000),
  });
  const res = await pending.catch(() => {
    throw new AmbiguousRemoteError("xAI 提交结果未知，请先核对原单，禁止自动重发。");
  });
  if (!res.ok) {
    if ([400, 401, 402, 403, 404, 405, 422].includes(res.status)) {
      throw new RemoteRequestRejectedError("xAI 拒绝请求（HTTP " + res.status + "），请检查选用的模型、权限和参数。");
    }
    throw new AmbiguousRemoteError("xAI 提交状态待核（HTTP " + res.status + "），禁止自动重发。");
  }
  return res.json().catch(() => {
    throw new AmbiguousRemoteError("xAI 返回结果无法解析，费用待核，禁止自动重发。");
  }) as Promise<T>;
}

export async function xaiGet<T>(auth: XaiAuth, path: "models" | `videos/${string}`, fetcher: typeof fetch): Promise<T> {
  const res = await fetcher(XAI_API_BASE + "/" + path, {
    method: "GET", redirect: "error", credentials: "omit",
    headers: xaiHeaders(auth), signal: AbortSignal.timeout(20_000),
  }).catch(() => { throw new Error("xAI 查询网络中断，请稍后重查。"); });
  if (!res.ok) throw new Error("xAI 查询未成功（HTTP " + res.status + "）。");
  return res.json().catch(() => { throw new Error("xAI 查询返回格式异常。"); }) as Promise<T>;
}

/** Keep all returned IDs visible, including unsupported IDs. No suggestions masquerading as evidence. */
export async function listXaiModels(auth: XaiAuth, fetcher: typeof fetch = fetch): Promise<string[]> {
  const result = await xaiGet<{ data?: { id?: unknown }[] }>(auth, "models", fetcher);
  if (!Array.isArray(result?.data)) throw new Error("xAI 模型目录无法解析，未确认任何可用模型。");
  const ids = result.data.map(row => row?.id);
  if (!ids.every((s): s is string => typeof s === "string" && /^[A-Za-z0-9][\w.:-]{0,159}$/.test(s)))
    throw new Error("xAI 模型目录包含异常标识，请重新获取。");
  return Array.from(new Set(ids));
}

export async function runXaiText(input: XaiAuth & {
  modelId: string; systemPrompt: string; userPrompt: string; maxOutputTokens: number;
}, fetcher: typeof fetch): Promise<{ text: string; receipt?: XaiReceipt }> {
  if (!supportsXaiModel("script", input.modelId) || !Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens < 1)
    throw new Error("所选 xAI 模型或文字输出上限未获支持。");
  const result = await xaiPost<{
    usage?: { cost_in_usd_ticks?: unknown };
    choices?: Array<{ finish_reason?: string; message?: { content?: unknown } }>;
  }>(input, "chat/completions", {
    model: input.modelId, stream: false, max_completion_tokens: input.maxOutputTokens,
    messages: [
      { role: "system", content: input.systemPrompt },
      { role: "user", content: input.userPrompt },
    ],
  }, fetcher);
  const choice = result?.choices?.[0];
  const text = choice?.message?.content;
  if (choice?.finish_reason !== "stop" || typeof text !== "string" || !text.trim())
    throw new AmbiguousRemoteError("xAI 未返回完整文字，请先核账再决定是否重新生成。");
  return { text, receipt: xaiReceipt(result) };
}
