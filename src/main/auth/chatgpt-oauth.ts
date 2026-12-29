import { checkedPlanScopes, validateChatGptIdentity } from "./chatgpt-identity";
import { sessionExpiry } from "./session-expiry";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { CHATGPT_MEDIA_UNSUPPORTED, isChatGptScriptModel, type AccountCatalog } from "../../shared/types/provider";
import { detectRasterImageMime } from "../providers/model-registry";

/**
 * Ported from aijian-studio/apps/desktop/src/chatgpt-auth-oauth.ts & chatgpt-auth-inference.ts.
 */
export const CHATGPT_ISSUER = "https://auth.openai.com";
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";
export const CHATGPT_AUTHORIZE = `${CHATGPT_ISSUER}/api/accounts/authorize`;
export const CHATGPT_TOKEN = `${CHATGPT_ISSUER}/api/accounts/oauth/token`;
export const CHATGPT_SCOPES =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export const CHATGPT_DYNAMIC_CLIENT = "dynamic_agent_client";
export const CHATGPT_CALLBACK_PATH = "/auth/callback";
export const CHATGPT_AUTH_TTL = 10 * 60 * 1000;
const TERMINAL_REFRESH_CODES = new Set([
  "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
  "refresh_token_invalidated", "refresh_token_reused",
]);

export class ChatGptAuthError extends Error {
  constructor(readonly code: string, message?: string) {
    super(message ?? code);
  }
}

function safeString(value: unknown, max = 200): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= max &&
    [...value].every((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 32 && code !== 127;
    })
  );
}

function issuedClient(value: unknown): value is string {
  return safeString(value) && value !== CHATGPT_DYNAMIC_CLIENT && /^[a-zA-Z0-9_-]+$/.test(value);
}

function equalSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export type ChatGptTokenSession = {
  planAccount?: string;
  subject?: string;
  scopes?: string[];
  accessToken: string;
  refreshToken: string | null;
  clientId: string;
  expiresAtMs: number;
  email: string | null;
};

export type ChatGptAuthAttempt = {
  url: string;
  consume(rawCallback: string): {
    code: string;
    clientId: string;
    verifier: string;
    nonce: string;
    redirectUri: string;
  };
  cancel(): void;
};

export function createChatGptAuthAttempt(
  input: { hostId: string; redirectUri: string; clientId?: string },
  now: () => number = Date.now,
): ChatGptAuthAttempt {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/auth\/callback$/.test(input.redirectUri)) {
    throw new ChatGptAuthError("INVALID_CALLBACK_URI", "回调地址仅允许 127.0.0.1 本地回环");
  }
  const redirect = new URL(input.redirectUri);
  const state = randomBytes(32).toString("base64url");
  const nonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(64).toString("base64url");
  const expires = now() + CHATGPT_AUTH_TTL;
  let consumed = false;

  const url = new URL(CHATGPT_AUTHORIZE);
  url.search = new URLSearchParams({
    client_id: input.clientId ?? CHATGPT_DYNAMIC_CLIENT,
    ...(input.clientId ? {} : { agent_name_hint: "AIVORA Studio" }),
    ext_agent_host_id: input.hostId,
    response_type: "code",
    redirect_uri: input.redirectUri,
    scope: CHATGPT_SCOPES,
    resource: CHATGPT_RESOURCE,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();

  return {
    url: url.href,
    cancel() {
      consumed = true;
    },
    consume(rawCallback) {
      if (consumed || now() >= expires) {
        throw new ChatGptAuthError("AUTH_ATTEMPT_EXPIRED", "登录会话已过期");
      }
      const callback = new URL(rawCallback);
      if (
        callback.origin !== redirect.origin ||
        callback.pathname !== redirect.pathname ||
        callback.hash
      ) {
        throw new ChatGptAuthError("CALLBACK_REJECTED", "回调来源无效");
      }
      if (!equalSecret(callback.searchParams.get("state") ?? "", state)) {
        throw new ChatGptAuthError("AUTH_STATE_MISMATCH", "授权 state 校验失败");
      }
      consumed = true;
      if (callback.searchParams.has("error")) {
        const err = callback.searchParams.get("error");
        throw new ChatGptAuthError(
          err === "access_denied" ? "AUTH_DENIED" : "AUTH_FAILED",
          err === "access_denied" ? "已拒绝 ChatGPT 授权" : `ChatGPT 授权失败：${err}`,
        );
      }
      const clientId = callback.searchParams.get("client_id") ?? input.clientId;
      if (!issuedClient(clientId) || (input.clientId && clientId !== input.clientId)) {
        throw new ChatGptAuthError("REGISTRATION_MISMATCH", "未获取到有效的 client_id");
      }
      const code = callback.searchParams.get("code");
      if (!safeString(code, 4096)) {
        throw new ChatGptAuthError("AUTH_CODE_MISSING", "回调缺少授权码");
      }
      return { code, clientId, verifier, nonce, redirectUri: input.redirectUri };
    },
  };
}

export async function exchangeChatGptToken(
  input: { code: string; clientId: string; verifier: string; redirectUri: string; nonce?: string; subject?: string },
  fetcher: typeof fetch = fetch,
): Promise<ChatGptTokenSession> {
  const res = await fetcher(CHATGPT_TOKEN, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: input.clientId,
      code: input.code,
      code_verifier: input.verifier,
      redirect_uri: input.redirectUri,
      resource: CHATGPT_RESOURCE,
    }).toString(),
  });
  if (!res.ok) {
    throw new ChatGptAuthError("TOKEN_EXCHANGE_FAILED", `ChatGPT 令牌换取失败 (HTTP ${res.status})`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  if (typeof data.scope !== "string" || !data.scope.split(/\s+/).includes("chatgpt.tokens.use.direct"))
    throw new ChatGptAuthError("PLAN_ACCESS_DENIED", "登录授权未包含 ChatGPT 用量权限，无法启用账号模型。");
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  if (!accessToken) throw new ChatGptAuthError("TOKEN_MISSING", "响应中缺少 access_token");
  if (!input.nonce || !issuedClient(input.clientId)) throw new ChatGptAuthError("AUTH_ATTEMPT_EXPIRED", "请重新发起登录。");
  const scopes = checkedPlanScopes(data.scope);
  const identity = await validateChatGptIdentity(data.id_token, input.clientId, fetcher, { nonce: input.nonce, subject: input.subject });
  return {
    accessToken,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : null,
    clientId: input.clientId,
    expiresAtMs: sessionExpiry(data.expires_in),
    ...identity, scopes,
  };
}

export async function refreshChatGptToken(
  session: ChatGptTokenSession,
  fetcher: typeof fetch = fetch,
): Promise<ChatGptTokenSession> {
  if (!session.refreshToken || !session.subject || !session.scopes?.length) {
    throw new ChatGptAuthError("REAUTH_REQUIRED", "ChatGPT 会话已过期，请重新网页授权登录");
  }
  const res = await fetcher(CHATGPT_TOKEN, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: session.clientId,
      refresh_token: session.refreshToken,
      resource: CHATGPT_RESOURCE,
    }).toString(),
  });
  if (!res.ok) {
    const failure = await res.json().catch(() => null) as { error?: string | { code?: string } } | null;
    const code = typeof failure?.error === "string" ? failure.error : failure?.error?.code;
    if (code && TERMINAL_REFRESH_CODES.has(code)) {
      throw new ChatGptAuthError("REAUTH_REQUIRED", "ChatGPT 登录已失效，请重新授权。");
    }
    throw new ChatGptAuthError("REFRESH_UNAVAILABLE", `ChatGPT 授权刷新失败 (HTTP ${res.status})，已保留原会话，请稍后重试。`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  if (typeof data.scope === "string" && !data.scope.split(/\s+/).includes("chatgpt.tokens.use.direct"))
    throw new ChatGptAuthError("PLAN_ACCESS_DENIED", "当前授权未包含 ChatGPT 用量权限，请核对账号授权。");
  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  if (!accessToken) throw new ChatGptAuthError("INVALID_REFRESH_RESPONSE", "刷新响应缺少令牌，已保留原会话。");
  const scopes = data.scope === undefined ? session.scopes : checkedPlanScopes(data.scope);
  if (data.id_token !== undefined) {
    const current = await validateChatGptIdentity(data.id_token, session.clientId, fetcher, { subject: session.subject });
    if (session.planAccount !== current.planAccount)
      throw new ChatGptAuthError("REAUTH_REQUIRED", "授权账号标识已变化，请核对工作区并重新登录。");
  }
  return {
    accessToken,
    refreshToken:
      typeof data.refresh_token === "string" ? data.refresh_token : session.refreshToken,
    clientId: session.clientId,
    ...(session.planAccount ? { planAccount: session.planAccount } : {}),
    subject: session.subject, scopes,
    expiresAtMs: sessionExpiry(data.expires_in),
    email: session.email,
  };
}

type ChatGptInput = { model: string; text: string; instructions?: string; accessToken: string };
export type ChatGptImageInputs = NonNullable<AccountCatalog["imageInputs"]>;
type ChatGptCatalog = { models: string[]; catalog: AccountCatalog; imageInputs: ChatGptImageInputs };

export async function completeChatGptResponsesText(
  input: ChatGptInput,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  return completeResponse(input, fetcher);
}

/** Separate from text calls, never accepts media URLs or filesystem paths.
 * The caller must bind the confirmed prompt, selected account and exact image
 * digest to its live approval and provide the budget-controlled transport.
 */
export async function completeChatGptResponsesStill(
  input: ChatGptInput & {
    directory: ChatGptCatalog;
    frame: Uint8Array;
    isApproved: (model: string, text: string, frameSha256: string, instructions?: string) => boolean;
  },
  fetcher: typeof fetch,
): Promise<string> {
  if (!input.directory.models.includes(input.model) || input.directory.imageInputs[input.model] !== "declared")
    throw new ChatGptAuthError("IMAGE_INPUT_UNVERIFIED", "当前账号目录尚未确认该模型支持图片输入，未发送画面。");
  if (!(input.frame instanceof Uint8Array) || input.frame.byteLength > 8 * 1024 * 1024)
    throw new ChatGptAuthError("INVALID_FRAME", "请选择 8 MiB 以内的 PNG 或 JPEG 静帧。");
  const bytes = Buffer.from(input.frame);
  const mime = detectRasterImageMime(bytes)?.mime;
  if (mime !== "image/jpeg" && mime !== "image/png")
    throw new ChatGptAuthError("INVALID_FRAME", "图片审片仅接受本地 PNG 或 JPEG 静帧。");
  const { model, text, accessToken, instructions } = input;
  if (input.isApproved(model, text, createHash("sha256").update(bytes).digest("hex"), instructions) !== true)
    throw new ChatGptAuthError("APPROVAL_REQUIRED", "账号、画面或指令未经确认，未发送画面。");
  return completeResponse({ model, text, accessToken, instructions }, fetcher, `data:${mime};base64,${bytes.toString("base64")}`);
}

const planErrors = new Map<string, string>([
  ["subscription_sharing_usage_limit_exceeded", "当前应用或账号的可用额度受限，请在 ChatGPT 设置中核对用量。"],
  ["subscription_sharing_usage_unavailable", "暂时无法核对 ChatGPT 可用额度，请稍后重试。"],
  ["subscription_sharing_user_unavailable", "暂时无法核对账号或工作区，请稍后重试。"],
  ["subscription_sharing_user_not_eligible", "当前账号或工作区未开放 ChatGPT 计划用量。"],
  ["subscription_sharing_unsupported_capability", "当前账号或模型不支持所选输入或功能，请检查模型和输入。"],
  ["subscription_sharing_route_not_supported", "当前授权不支持所选接口。"],
  ["chatpass_v2_scope_not_authorized", "当前账号没有授予所需的 ChatGPT 权限。"],
]);

function planError(code: unknown): ChatGptAuthError | undefined {
  if (typeof code !== "string" || !planErrors.has(code)) return;
  return new ChatGptAuthError(code, `${planErrors.get(code)}（${code}）`);
}

async function completeResponse(input: ChatGptInput, fetcher: typeof fetch, imageUrl?: string): Promise<string> {
  if (!isChatGptScriptModel(input.model)) throw new ChatGptAuthError("UNSUPPORTED_MODEL", CHATGPT_MEDIA_UNSUPPORTED);
  const res = await fetcher(`${CHATGPT_RESOURCE}/responses`, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${input.accessToken}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify({
      model: input.model,
      input: [{ role: "user", content: imageUrl ? [
        { type: "input_text", text: input.text },
        { type: "input_image", image_url: imageUrl },
      ] : input.text }],
      ...(input.instructions ? { instructions: input.instructions } : {}),
      store: false,
      stream: true,
    }),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => null) as { error?: { code?: unknown } } | null;
    const specific = planError(error?.error?.code);
    if (specific) throw specific;
    throw new ChatGptAuthError(
      res.status === 401 ? "REAUTH_REQUIRED" : "OPENAI_REQUEST_FAILED",
      res.status === 401
        ? "ChatGPT 授权已过期，请在模型中心重新登录"
        : `ChatGPT 请求失败 (HTTP ${res.status})`,
    );
  }
  if (!res.body) throw new ChatGptAuthError("STREAM_INTERRUPTED", "ChatGPT 响应流中断，未收到完成事件");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", output = "", completed = false;
  const consume = (frame: string) => {
    const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") return;
    let event: { type?: string; delta?: string; response?: { error?: { code?: string }; output?: Array<{ content?: Array<{ type?: string; text?: string }> }> }; error?: { code?: string } };
    try { event = JSON.parse(data); } catch { throw new ChatGptAuthError("INVALID_STREAM", "ChatGPT 响应流格式无效"); }
    if (event.type === "response.output_text.delta" && typeof event.delta === "string") output += event.delta;
    if (event.type === "response.failed" || event.type === "response.incomplete" || event.type === "error") {
      const code = event.response?.error?.code ?? event.error?.code ?? event.type;
      throw planError(code) ?? new ChatGptAuthError(event.type, `ChatGPT 响应未完成：${event.type}`);
    }
    if (event.type === "response.completed") {
      completed = true;
      if (!output) output = (event.response?.output ?? []).flatMap((item) => item.content ?? []).filter((item) => item.type === "output_text").map((item) => item.text ?? "").join("");
    }
  };
  try {
    for (;;) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      if (buffer.length > 10_000_000 || output.length > 10_000_000) throw new ChatGptAuthError("STREAM_TOO_LARGE", "ChatGPT 响应过大");
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) consume(frame);
      if (chunk.done) break;
    }
    if (buffer.trim()) consume(buffer);
  } finally { reader.releaseLock(); }
  if (!completed) throw new ChatGptAuthError("STREAM_INTERRUPTED", "ChatGPT 响应流中断，未收到完成事件");
  if (!output.trim()) throw new ChatGptAuthError("EMPTY_RESPONSE", "ChatGPT 未返回文本内容");
  return output;
}

export async function fetchChatGptAccountCatalog(accessToken: string, fetcher: typeof fetch = fetch):
  Promise<ChatGptCatalog> {
  const res = await fetcher(`${CHATGPT_RESOURCE}/models`, {
    headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(15_000), redirect: "error",
  });
  if (!res.ok) {
    const error = await res.json().catch(() => null) as { error?: { code?: unknown } } | null;
    const hint = res.status === 401 ? "请核对当前登录和授权。" :
      res.status === 403 ? "请核对账号或工作区权限。" : "请稍后重试。";
    throw planError(error?.error?.code) ?? new ChatGptAuthError(res.status === 401 ? "REAUTH_REQUIRED" : "MODEL_CATALOG_FAILED",
      `无法读取 ChatGPT 模型目录 (HTTP ${res.status})，${hint}`);
  }
  const data = await res.json() as { models?: Array<{ slug?: unknown; visibility?: unknown; display_name?: unknown; input_modalities?: unknown }> };
  if (!Array.isArray(data?.models)) throw new ChatGptAuthError("MODEL_CATALOG_INVALID", "ChatGPT 模型目录格式无效");
  const listed = new Map<string, string>();
  const support = new Map<string, ChatGptImageInputs[string]>();
  for (const item of data.models) {
    if (item?.visibility !== "list") continue;
    const id = typeof item.slug === "string" ? item.slug.trim() : "";
    if (!id || listed.has(id)) continue;
    const name = typeof item.display_name === "string" ? item.display_name.trim() : "";
    listed.set(id, name || id);
    // A listable slug alone does not establish image support or plan entitlement.
    const modes = item.input_modalities;
    support.set(id, Array.isArray(modes) && modes.length && modes.every((v) => typeof v === "string")
      ? (modes.includes("image") ? "declared" : "unsupported") : "unknown");
  }
  const models = [...listed.keys()].filter(isChatGptScriptModel);
  const imageInputs = Object.fromEntries(models.map((id) => [id, support.get(id)!]));
  return {
    models,
    imageInputs,
    catalog: {
      listedCount: listed.size, fetchedAt: new Date().toISOString(),
      names: Object.fromEntries(models.map((id) => [id, listed.get(id)!])),
      excludedNames: Object.fromEntries([...listed].filter(([id]) => !isChatGptScriptModel(id))),
      imageInputs,
    },
  };
}

export async function fetchChatGptModelCatalog(accessToken: string, fetcher: typeof fetch = fetch): Promise<string[]> {
  return (await fetchChatGptAccountCatalog(accessToken, fetcher)).models;
}
