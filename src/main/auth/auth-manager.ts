import { customGrokModels, fetchGrokCatalog } from "./grok-models";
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
import {
  createGrokAuthAttempt,
  exchangeGrokToken,
  GrokAuthError,
  GROK_CALLBACK_PATH,
  GROK_LOOPBACK_PORT,
  pollGrokDeviceToken,
  refreshGrokToken,
  requestGrokDeviceCode,
  type GrokTokenSession,
} from "./grok-oauth";
import { startLoopbackCallback } from "./oauth-loopback";

export class OAuthManager {
  private grokSequence = 0;
  private catalogSequence = 0;
  private refreshingGrok?: { token: string; promise: Promise<string> };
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
    const stillCurrent = () => {
      const current = this.globalConfig.loadOAuthSession<ChatGptTokenSession>(providerId);
      return current.status === "connected" && JSON.stringify(current.payload) === JSON.stringify(payload);
    };
    try {
      const refreshed = await refreshChatGptToken(payload, this.fetcher);
      if (!stillCurrent()) throw new Error("账号已断开或更换，请重新执行操作。");
      const account = this.globalConfig.getSnapshot().oauthAccounts.find((item) => item.providerId === providerId);
      this.globalConfig.saveOAuthSession({
        providerId, status: "connected", accountLabel: account?.accountLabel || refreshed.email || "ChatGPT 会员账号",
        models: account?.models ?? [], catalog: account?.catalog, sessionPayload: refreshed, refreshOnly: true,
      });
      return refreshed.accessToken;
    } catch (err) {
      // Only terminal grant errors invalidate the encrypted session. A failed network
      // check must leave the current login and its last verified catalog untouched.
      if (err instanceof ChatGptAuthError && err.code === "REAUTH_REQUIRED" && stillCurrent()) {
        this.globalConfig.saveOAuthSession({
          providerId, status: "expired", accountLabel: payload.email, models: [], sessionPayload: null,
        });
      }
      throw err;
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
    return this.loginGrok();
  }

  private async loginChatGpt(): Promise<OAuthLoginResult> {
    const sequence = ++this.catalogSequence;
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
      const label = session.email || "ChatGPT 会员账号";
      const { models, catalog } = await fetchChatGptAccountCatalog(session.accessToken, this.fetcher);
      if (sequence !== this.catalogSequence) throw new Error("登录请求已取消或账号已切换，请重新登录。");
      this.globalConfig.saveOAuthSession({
        providerId: "chatgpt-web",
        status: "connected",
        accountLabel: label,
        models,
        catalog,
        sessionPayload: session,
      });
      this.globalConfig.fillOAuthRoutes("chatgpt-web", models);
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

  private async loginGrok(): Promise<OAuthLoginResult> {
    const sequence = ++this.grokSequence;
    let listenerStarted = false;
    let loopbackErr: unknown = null;
    try {
      const listener = await startLoopbackCallback(GROK_CALLBACK_PATH, GROK_LOOPBACK_PORT);
      listenerStarted = true;
      const attempt = createGrokAuthAttempt({ redirectUri: listener.redirectUri });
      try {
        await this.openExternal(attempt.url);
        const rawCallback = await listener.waitForCallback(180_000);
        const { code } = attempt.consume(rawCallback);
        const session = await exchangeGrokToken(
          { code, verifier: attempt.verifier, redirectUri: attempt.redirectUri },
          this.fetcher,
        );
        return await this.commitGrokSession(session, sequence);
      } catch (err) {
        attempt.cancel();
        listener.close();
        throw err;
      }
    } catch (err) {
      if (listenerStarted) {
        return { ok: false, providerId: "grok-web", status: "disconnected", message: "Grok 授权未通过验证，请重新登录。" };
      }
      loopbackErr = err;
    }

    // Automatic Device Code fallback when loopback PKCE port or redirect is unavailable
    try {
      const prompt = await requestGrokDeviceCode(this.fetcher);
      await this.openExternal(prompt.verificationUrl);
      const session = await pollGrokDeviceToken(
        {
          deviceCode: prompt.deviceCode,
          intervalSec: prompt.intervalSec,
          expiresInSec: prompt.expiresInSec,
        },
        this.fetcher,
      );
      return await this.commitGrokSession(session, sequence);
    } catch (deviceErr) {
      const primary = loopbackErr instanceof Error ? loopbackErr.message : "浏览器回环回调失败";
      const fallback = deviceErr instanceof Error ? deviceErr.message : "设备码授权未完成";
      return {
        ok: false,
        providerId: "grok-web",
        status: "disconnected",
        message: `${primary}；设备码回退失败：${fallback}`,
      };
    }
  }

  private grokAccount() {
    return this.globalConfig.getSnapshot().oauthAccounts.find(a => a.providerId === "grok-web");
  }

  private async commitGrokSession(session: GrokTokenSession, sequence: number): Promise<OAuthLoginResult> {
    const label = session.email || "Grok (xAI) 账号";
    const fetched = await fetchGrokCatalog(session.accessToken, this.fetcher);
    if (sequence !== this.grokSequence) return { ok: false, providerId: "grok-web", status: "disconnected", message: "授权请求已取消" };
    const models = fetched.models;
    this.globalConfig.saveOAuthSession({
      providerId: "grok-web",
      status: "connected",
      accountLabel: label,
      models, catalog: fetched.catalog,
      sessionPayload: session,
    });
    this.globalConfig.fillOAuthRoutes("grok-web", fetched.models);
    return {
      ok: true,
      providerId: "grok-web",
      status: "connected",
      accountLabel: label,
      message: `Grok 账号已授权（${label}）`,
    };
  }

  disconnect(providerId: OAuthProviderId): { ok: boolean; message: string } {
    if (providerId === "chatgpt-web") this.catalogSequence++;
    else this.grokSequence++;
    this.globalConfig.clearOAuthSession(providerId);
    const label = providerId === "chatgpt-web" ? "ChatGPT" : "Grok";
    return { ok: true, message: `已断开 ${label} 网页授权` };
  }

  async refreshOAuthModels(providerId: OAuthProviderId) {
    if (providerId === "chatgpt-web") return this.refreshChatGptModels();
    if (providerId !== "grok-web") throw new Error("未知账号类型");
    const sequence = ++this.grokSequence;
    try {
      const token = await this.getValidAccessToken(providerId);
      const fetched = await fetchGrokCatalog(token, this.fetcher);
      const current = this.globalConfig.loadOAuthSession<GrokTokenSession>(providerId);
      if (sequence !== this.grokSequence || current.status !== "connected" || current.payload?.accessToken !== token)
        return { ok: false, models: [], message: "授权或刷新请求已变化，请重新刷新。" };
      const models = [...new Set([...fetched.models, ...customGrokModels(this.grokAccount())])];
      this.globalConfig.updateOAuthModels(providerId, models, fetched.catalog);
      return { ok: true, models, message: "已更新 Grok 账号目录" };
    } catch {
      return { ok: false, models: [], message: "刷新失败，请检查网络及授权。已保留原目录。" };
    }
  }

  async refreshChatGptModels(): Promise<{ ok: boolean; models: string[]; message: string; imageInputs?: ChatGptImageInputs }> {
    const sequence = ++this.catalogSequence;
    try {
      const token = await this.getValidAccessToken("chatgpt-web");
      const { models, catalog, imageInputs } = await fetchChatGptAccountCatalog(token, this.fetcher);
      const current = this.globalConfig.loadOAuthSession<ChatGptTokenSession>("chatgpt-web");
      if (sequence !== this.catalogSequence || current.status !== "connected" || current.payload?.accessToken !== token) throw new Error("账号或刷新请求已变更，请重新刷新模型目录。");
      this.globalConfig.updateOAuthModels("chatgpt-web", models, catalog);
      return { ok: true, models, imageInputs, message: models.length ? `已刷新 ${models.length} 个可选模型` : "账号未返回可选模型" };
    } catch (error) { return { ok: false, models: [], message: error instanceof Error ? error.message : String(error) }; }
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
      if (!payload.subject || !this.globalConfig.chatGptRegistrations.matches(payload.clientId, payload.subject) ||
          !payload.scopes?.includes("chatgpt.tokens.use.direct") || !payload.scopes.includes("resource.invoke")) {
        throw new Error("旧版 ChatGPT 登录未完成身份复核，请在模型中心重新授权。");
      }
      if (Date.now() < payload.expiresAtMs - 60_000) return payload.accessToken;
      return this.refreshCurrentSession(payload);
    }

    const { status, payload } = this.globalConfig.loadOAuthSession<GrokTokenSession>(providerId);
    if (status !== "connected" || !payload?.accessToken) {
      throw new Error("Grok 账号尚未登录，请在模型中心完成授权或改用自定义 API。");
    }
    if (Date.now() < payload.expiresAtMs - 60_000) return payload.accessToken;
    if (this.refreshingGrok?.token === payload.accessToken) return this.refreshingGrok.promise;
    const promise = this.refreshAndSaveGrok(payload).finally(() => {
      if (this.refreshingGrok?.promise === promise) this.refreshingGrok = undefined;
    });
    this.refreshingGrok = { token: payload.accessToken, promise };
    return promise;
  }

  private async refreshAndSaveGrok(payload: GrokTokenSession): Promise<string> {
    const providerId = "grok-web";
    const stillCurrent = () => {
      const current = this.globalConfig.loadOAuthSession<GrokTokenSession>(providerId);
      return current.status === "connected" && JSON.stringify(current.payload) === JSON.stringify(payload);
    };
    try {
      const refreshed = await refreshGrokToken(payload, this.fetcher);
      if (!stillCurrent()) throw new Error("账号已断开或更换，请重新执行操作。");
      const account = this.grokAccount();
      this.globalConfig.saveOAuthSession({
        providerId,
        status: "connected",
        accountLabel: account?.accountLabel || refreshed.email || "Grok (xAI) 账号",
        models: account?.models ?? [], catalog: account?.catalog,
        sessionPayload: refreshed, refreshOnly: true,
      });
      return refreshed.accessToken;
    } catch (err) {
      const account = this.grokAccount();
      if (err instanceof GrokAuthError && err.code === "REAUTH_REQUIRED" && stillCurrent()) this.globalConfig.saveOAuthSession({
        providerId,
        status: "expired",
        accountLabel: payload.email,
        models: account?.models ?? [], catalog: account?.catalog,
        sessionPayload: null,
      });
      throw err;
    }
  }
}
