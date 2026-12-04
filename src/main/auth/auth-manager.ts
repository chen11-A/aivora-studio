import { randomUUID } from "node:crypto";
import type { OAuthLoginResult } from "../../shared/types/jobs";
import type { OAuthProviderId } from "../../shared/types/provider";
import type { GlobalConfigStore } from "../storage/global-store";
import {
  CHATGPT_CALLBACK_PATH,
  CHATGPT_DEFAULT_MODELS,
  createChatGptAuthAttempt,
  exchangeChatGptToken,
  refreshChatGptToken,
  type ChatGptTokenSession,
} from "./chatgpt-oauth";
import {
  createGrokAuthAttempt,
  exchangeGrokToken,
  GrokAuthError,
  GROK_CALLBACK_PATH,
  GROK_DEFAULT_MODELS,
  GROK_LOOPBACK_PORT,
  pollGrokDeviceToken,
  refreshGrokToken,
  requestGrokDeviceCode,
  type GrokTokenSession,
} from "./grok-oauth";
import { startLoopbackCallback } from "./oauth-loopback";

export class OAuthManager {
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

    if (providerId === "chatgpt-web") return this.loginChatGpt();
    return this.loginGrok();
  }

  private async loginChatGpt(): Promise<OAuthLoginResult> {
    const listener = await startLoopbackCallback(CHATGPT_CALLBACK_PATH, 0);
    const attempt = createChatGptAuthAttempt({
      hostId: `urn:uuid:${randomUUID()}`,
      redirectUri: listener.redirectUri,
    });
    try {
      await this.openExternal(attempt.url);
      const rawCallback = await listener.waitForCallback(180_000);
      const codeGrant = attempt.consume(rawCallback);
      const session = await exchangeChatGptToken(codeGrant, this.fetcher);
      const label = session.email || "ChatGPT 会员账号";
      this.globalConfig.saveOAuthSession({
        providerId: "chatgpt-web",
        status: "connected",
        accountLabel: label,
        models: CHATGPT_DEFAULT_MODELS,
        sessionPayload: session,
      });
      return {
        ok: true,
        providerId: "chatgpt-web",
        status: "connected",
        accountLabel: label,
        message: `ChatGPT 账号已授权（${label}）`,
      };
    } catch (err) {
      attempt.cancel();
      listener.close();
      const message = err instanceof Error ? err.message : "ChatGPT 授权未完成";
      return { ok: false, providerId: "chatgpt-web", status: "disconnected", message };
    }
  }

  private async loginGrok(): Promise<OAuthLoginResult> {
    let loopbackErr: unknown = null;
    try {
      const listener = await startLoopbackCallback(GROK_CALLBACK_PATH, GROK_LOOPBACK_PORT);
      const attempt = createGrokAuthAttempt({ redirectUri: listener.redirectUri });
      try {
        await this.openExternal(attempt.url);
        const rawCallback = await listener.waitForCallback(180_000);
        const { code } = attempt.consume(rawCallback);
        const session = await exchangeGrokToken(
          { code, verifier: attempt.verifier, redirectUri: attempt.redirectUri },
          this.fetcher,
        );
        return this.commitGrokSession(session);
      } catch (err) {
        attempt.cancel();
        listener.close();
        throw err;
      }
    } catch (err) {
      if (err instanceof GrokAuthError && err.code === "AUTH_DENIED") {
        return { ok: false, providerId: "grok-web", status: "disconnected", message: err.message };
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
      return this.commitGrokSession(session);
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

  private commitGrokSession(session: GrokTokenSession): OAuthLoginResult {
    const label = session.email || "Grok (xAI) 账号";
    this.globalConfig.saveOAuthSession({
      providerId: "grok-web",
      status: "connected",
      accountLabel: label,
      models: GROK_DEFAULT_MODELS,
      sessionPayload: session,
    });
    return {
      ok: true,
      providerId: "grok-web",
      status: "connected",
      accountLabel: label,
      message: `Grok 账号已授权（${label}）`,
    };
  }

  disconnect(providerId: OAuthProviderId): { ok: boolean; message: string } {
    this.globalConfig.clearOAuthSession(providerId);
    const label = providerId === "chatgpt-web" ? "ChatGPT" : "Grok";
    return { ok: true, message: `已断开 ${label} 网页授权` };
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
      if (Date.now() < payload.expiresAtMs - 60_000) return payload.accessToken;
      try {
        const refreshed = await refreshChatGptToken(payload, this.fetcher);
        this.globalConfig.saveOAuthSession({
          providerId,
          status: "connected",
          accountLabel: refreshed.email || "ChatGPT 会员账号",
          models: CHATGPT_DEFAULT_MODELS,
          sessionPayload: refreshed,
        });
        return refreshed.accessToken;
      } catch (err) {
        this.globalConfig.saveOAuthSession({
          providerId,
          status: "expired",
          accountLabel: payload.email,
          models: CHATGPT_DEFAULT_MODELS,
          sessionPayload: null,
        });
        throw err;
      }
    }

    const { status, payload } = this.globalConfig.loadOAuthSession<GrokTokenSession>(providerId);
    if (status !== "connected" || !payload?.accessToken) {
      throw new Error("Grok 账号尚未登录，请在模型中心完成授权或改用自定义 API。");
    }
    if (Date.now() < payload.expiresAtMs - 60_000) return payload.accessToken;
    try {
      const refreshed = await refreshGrokToken(payload, this.fetcher);
      this.globalConfig.saveOAuthSession({
        providerId,
        status: "connected",
        accountLabel: refreshed.email || "Grok (xAI) 账号",
        models: GROK_DEFAULT_MODELS,
        sessionPayload: refreshed,
      });
      return refreshed.accessToken;
    } catch (err) {
      this.globalConfig.saveOAuthSession({
        providerId,
        status: "expired",
        accountLabel: payload.email,
        models: GROK_DEFAULT_MODELS,
        sessionPayload: null,
      });
      throw err;
    }
  }
}
