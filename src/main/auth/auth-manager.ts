import { RefreshInProgress } from "./chatgpt-operations";
import type { OAuthLoginResult } from "../../shared/types/jobs";
import type { OAuthProviderId } from "../../shared/types/provider";
import type { GlobalConfigStore } from "../storage/global-store";
import {
  CHATGPT_CALLBACK_PATH,
  ChatGptAuthError,
  createChatGptAuthAttempt,
  exchangeChatGptToken,
  fetchChatGptAccountCatalog,
  refreshChatGptToken,
  type ChatGptImageInputs,
  type ChatGptTokenSession,
} from "./chatgpt-oauth";
import type { GrokTokenSession } from "./grok-oauth";
import { startLoopbackCallback } from "./oauth-loopback";

export class OAuthManager {

  private catalogSequence = 0;

  private refreshingChatGpt?: { token: string; promise: Promise<string> };

  private refreshCurrentSession(session: ChatGptTokenSession): Promise<string> {
    const pending = this.refreshingChatGpt;
    if (pending?.token === session.accessToken) return pending.promise;
    const promise = this.refreshAndSaveChatGpt(session).finally(() => {
      if (this.refreshingChatGpt?.promise === promise) this.refreshingChatGpt = undefined;
    });
    this.refreshingChatGpt = { token: session.accessToken, promise };
    return promise;
  }

  private async refreshAndSaveChatGpt(payload: ChatGptTokenSession): Promise<string> {
    const providerId = "chatgpt-web";
    const operations = this.globalConfig.chatGptRegistrations.operations;
    const lease = operations.begin("refresh");
    const stillCurrent = () => {
      const current = this.globalConfig.loadOAuthSession<ChatGptTokenSession>(providerId);
      return current.status === "connected" && JSON.stringify(current.payload) === JSON.stringify(payload);
    };
    try {
      if (!stillCurrent()) throw new Error("账号已断开或更换，请重新执行操作。");
      const refreshed = await refreshChatGptToken(payload, this.fetcher);
      return operations.guarded(lease, () => {
        if (!stillCurrent()) throw new Error("账号已断开或更换，请重新执行操作。");
        const account = this.globalConfig.getSnapshot().oauthAccounts.find((item) => item.providerId === providerId);
        this.globalConfig.saveOAuthSession({
          providerId, status: "connected", accountLabel: account?.accountLabel || refreshed.email || "ChatGPT 会员账号",
          models: account?.models ?? [], catalog: account?.catalog, sessionPayload: refreshed, refreshOnly: true,
        });
        return refreshed.accessToken;
      });
    } catch (err) {
      // Only terminal grant errors invalidate the encrypted session. A failed network
      // check must leave the current login and its last verified catalog untouched.
      if (err instanceof ChatGptAuthError && err.code === "REAUTH_REQUIRED") {
        operations.guarded(lease, () => {
          if (stillCurrent()) this.globalConfig.saveOAuthSession({
            providerId, status: "expired", accountLabel: payload.email, models: [], sessionPayload: null,
          });
        });
      }
      throw err;
    } finally {
      operations.end(lease);
    }
  }
  constructor(
    private readonly globalConfig: GlobalConfigStore,
    private readonly openExternal: (url: string) => Promise<void>,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async startLogin(providerId: OAuthProviderId): Promise<OAuthLoginResult> {
    if (!this.globalConfig.getSnapshot().vaultAvailable) {
      return {
        ok: false,
        providerId,
        status: "error",
        message: "未登录／本机无法安全保存凭证：系统加密凭据库（DPAPI / Keychain / Secret Service）不可用，已拒绝明文保存账号会话。",
      };
    }

    if (providerId === "chatgpt-web") {
      try { return await this.loginChatGpt(); }
      catch { return { ok: false, providerId, status: "error", message: "无法读取账号注册或启动授权窗口，请检查系统凭据库与本机回调。" }; }
    }
    return { ok: false, providerId, status: "disconnected", message: "Grok 官方登录待核准，请使用独立 API 或暂不连接。" };
  }

  private async loginChatGpt(): Promise<OAuthLoginResult> {
    const sequence = ++this.catalogSequence;
    const operations = this.globalConfig.chatGptRegistrations.operations;
    const lease = operations.begin("login");
    const registration = await this.globalConfig.chatGptRegistrations.choose();
    if (registration === undefined || sequence !== this.catalogSequence) {
      return { ok: false, providerId: "chatgpt-web", status: "disconnected", message: "已取消登录，原账号未更改。" };
    }
    const hostId = this.globalConfig.identity.hostId();
    const listener = await startLoopbackCallback(CHATGPT_CALLBACK_PATH, 0);
    const attempt = createChatGptAuthAttempt({
      hostId, clientId: registration?.clientId,
      redirectUri: listener.redirectUri,
    });
    try {
      await this.openExternal(attempt.url);
      const rawCallback = await listener.waitForCallback(180_000);
      const codeGrant = attempt.consume(rawCallback);
      const session = await exchangeChatGptToken({ ...codeGrant, subject: registration?.subject }, this.fetcher);
      if (registration?.planAccount && registration.planAccount !== session.planAccount)
        throw new Error("本次签发的账号与原注册不符，请选择添加账号或工作区。");
      const label = session.email || "ChatGPT 会员账号";
      const { models, catalog } = await fetchChatGptAccountCatalog(session.accessToken, this.fetcher);
      if (sequence !== this.catalogSequence) throw new Error("登录请求已取消或账号已切换，请重新登录。");
      operations.guarded(lease, () => this.globalConfig.saveOAuthSession({
        providerId: "chatgpt-web",
        status: "connected",
        accountLabel: label,
        models,
        catalog,
        sessionPayload: session,
        note: session.planAccount ? "已记录签发账号标识，工作区和资费请另行核对。" : "未取得独立账号标识，工作区与资费待核。",
      }));
      return {
        ok: true,
        providerId: "chatgpt-web",
        status: "connected",
        accountLabel: label,
        message: `ChatGPT 已登录（${label}）${(models.length ? "，模型目录已加载" : "；该账号未返回可选模型")}`,
      };
    } catch (err) {
      attempt.cancel();
      listener.close();
      const message = err instanceof Error ? err.message : "ChatGPT 授权未完成";
      return { ok: false, providerId: "chatgpt-web", status: "disconnected", message };
    }
  }

  disconnect(providerId: OAuthProviderId): { ok: boolean; message: string } {
    if (providerId === "chatgpt-web") this.catalogSequence++;
    this.globalConfig.clearOAuthSession(providerId);
    const label = providerId === "chatgpt-web" ? "ChatGPT" : "Grok";
    return { ok: true, message: `已断开 ${label} 网页授权` };
  }

  async refreshOAuthModels(providerId: OAuthProviderId) {
    if (providerId === "chatgpt-web") return this.refreshChatGptModels();
    return { ok: false, models: [], message: "旧 Grok 授权仅供查询已受理任务或退出。" };
  }

  async refreshChatGptModels(): Promise<{ ok: boolean; models: string[]; message: string; imageInputs?: ChatGptImageInputs }> {
    const sequence = ++this.catalogSequence;
    const operations = this.globalConfig.chatGptRegistrations.operations;
    const lease = operations.begin("catalog");
    let token: string | undefined;
    const currentToken = () => this.globalConfig.loadOAuthSession<ChatGptTokenSession>("chatgpt-web").payload?.accessToken;
    try {
      token = currentToken();
      token = await this.getValidAccessToken("chatgpt-web");
      const { models, catalog, imageInputs } = await fetchChatGptAccountCatalog(token, this.fetcher);
      operations.guarded(lease, () => {
        if (sequence !== this.catalogSequence || currentToken() !== token) throw new Error("账号或刷新请求已变更，请重新刷新模型目录。");
        this.globalConfig.updateOAuthModels("chatgpt-web", models, catalog);
      });
      return { ok: true, models, imageInputs, message: models.length ? `已刷新 ${models.length} 个可选模型` : "账号未返回可选模型" };
    } catch (error) {
      if (sequence === this.catalogSequence && token && !(error instanceof RefreshInProgress)) {
        try {
          operations.guarded(lease, () => {
            if (currentToken() === token) this.globalConfig.updateOAuthModels("chatgpt-web", []);
          });
        } catch { /* Never clear another account's directory on a late error. */ }
      }
      return { ok: false, models: [], message: error instanceof Error ? error.message : String(error) };
    }
  }

  async getValidAccessToken(providerId: OAuthProviderId): Promise<string> {
    if (!this.globalConfig.getSnapshot().vaultAvailable) {
      throw new Error("未登录／本机无法安全保存凭证：系统加密凭据库不可用，无法读取登录凭据。");
    }

    if (providerId === "chatgpt-web") {
      const { status, payload } = this.globalConfig.loadOAuthSession<ChatGptTokenSession>(providerId);
      if (status !== "connected" || !payload?.accessToken) {
        throw new Error("ChatGPT 账号尚未登录，请在模型中心完成授权或改用自定义 API。");
      }
      if (!payload.subject || !this.globalConfig.chatGptRegistrations.matches(payload.clientId, payload.subject, payload.planAccount) ||
          !payload.scopes?.includes("chatgpt.tokens.use.direct") || !payload.scopes.includes("resource.invoke")) {
        throw new Error("旧版 ChatGPT 登录未完成身份复核，请在模型中心重新授权。");
      }
      if (Date.now() < payload.expiresAtMs - 60_000) return payload.accessToken;
      return this.refreshCurrentSession(payload);
    }

    throw new Error("旧 Grok 授权不可用于新请求。");
  }

  getAcceptedGrokQueryToken(): string {
    const { status, payload } = this.globalConfig.loadOAuthSession<GrokTokenSession>("grok-web");
    if (status !== "connected" || !payload?.accessToken || !(payload.expiresAtMs > Date.now() + 60_000))
      throw new Error("原 Grok 查询权限不可用，请保留受理记录并手动核账。");
    return payload.accessToken;
  }
}
