import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  allowsProviderUse,
  GEMINI_OFFICIAL_BASE_URL,
  GEMINI_OMNI_VIDEO_MODEL,
  isChatGptScriptModel,
  isMusicProviderModel,
} from "../../shared/types/provider";
import { OAuthManager } from "../auth/auth-manager";
import { fetchRemoteProviderModels } from "../providers/openai-compat-adapter";
import { GlobalConfigStore } from "../storage/global-store";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "aivora-provider-scope-"));
  const globalConfig = new GlobalConfigStore(join(root, "config"), {
    isAvailable: () => true,
    encryptToBase64: (s) => Buffer.from(s).toString("base64"),
    decryptFromBase64: (s) => Buffer.from(s, "base64").toString(),
  });
  cleanups.push(() => {
    globalConfig.close();
    rmSync(root, { recursive: true, force: true });
  });
  const limited = globalConfig.saveProvider({
    name: "视频",
    protocol: "gemini-official",
    baseUrl: GEMINI_OFFICIAL_BASE_URL,
    purpose: "video-only",
    models: [GEMINI_OMNI_VIDEO_MODEL],
    enabled: true,
    apiKey: "test-omni",
  });
  return { globalConfig, limited };
}

async function refreshProviderCatalog(
  globalConfig: GlobalConfigStore,
  providerId: string,
  fetcher: typeof fetch,
) {
  const creds = globalConfig.getProviderCredentials(providerId, "catalog");
  if (!creds) return { ok: false, models: [] as string[], message: "找不到指定厂家配置" };
  const res = await fetchRemoteProviderModels(
    {
      protocol: creds.view.protocol,
      purpose: creds.view.purpose,
      baseUrl: creds.view.baseUrl,
      apiKey: creds.apiKey,
    },
    fetcher,
  );
  if (res.ok && res.models.length > 0 && !globalConfig.saveProviderModelsIfUnchanged(creds, res.models)) {
    return { ok: false, models: [] as string[], message: "连接配置已更改，已忽略旧目录，请重新刷新。" };
  }
  return res;
}

it("refreshes the single Omni model with GET and never saves failed or mismatched responses", async () => {
  const requests: string[] = [];
  let response = Response.json({ name: "models/" + GEMINI_OMNI_VIDEO_MODEL });
  const { globalConfig, limited } = setup();
  const fetcher: typeof fetch = async (url, init) => {
    requests.push(init?.method + " " + url);
    return response;
  };
  expect(await refreshProviderCatalog(globalConfig, limited.id, fetcher)).toMatchObject({
    ok: true,
    models: [GEMINI_OMNI_VIDEO_MODEL],
  });
  const confirmed = globalConfig.getSnapshot();
  for (response of [
    Response.json({ models: [{ name: "models/lyria-3.5" }] }),
    Response.json({ name: "models/gemini-2.5-pro" }),
    new Response("test-omni", { status: 403 }),
  ]) {
    const result = await refreshProviderCatalog(globalConfig, limited.id, fetcher);
    expect(result).toMatchObject({ ok: false, models: [] });
    expect(result.message).not.toContain("test-omni");
    expect(globalConfig.getSnapshot()).toEqual(confirmed);
  }
  expect(requests).toEqual(Array(4).fill("GET " + GEMINI_OFFICIAL_BASE_URL + "/v1beta/models/" + GEMINI_OMNI_VIDEO_MODEL));
});

it("does not revert a newer configuration or revive a removed connection when a refresh arrives late", async () => {
  let respond!: (response: Response) => void;
  const { globalConfig } = setup();
  const fetcher: typeof fetch = async () => new Promise((resolve) => { respond = resolve; });
  const provider = globalConfig.saveProvider({
    name: "通用",
    protocol: "gemini-official",
    baseUrl: GEMINI_OFFICIAL_BASE_URL,
    purpose: "general",
    models: ["gemini-2.5-pro"],
    enabled: true,
    apiKey: "isolated",
  });

  const pending = refreshProviderCatalog(globalConfig, provider.id, fetcher);
  globalConfig.saveProvider({ ...provider, purpose: "video-only", models: [GEMINI_OMNI_VIDEO_MODEL] });
  respond(Response.json({ models: [{ name: "models/gemini-2.5-pro" }] }));
  expect((await pending).ok).toBe(false);
  expect(globalConfig.getSnapshot().providers.find((p) => p.id === provider.id)).toMatchObject({
    purpose: "video-only",
    models: [GEMINI_OMNI_VIDEO_MODEL],
  });

  const removed = refreshProviderCatalog(globalConfig, provider.id, fetcher);
  globalConfig.deleteProvider(provider.id);
  respond(Response.json({ name: "models/" + GEMINI_OMNI_VIDEO_MODEL }));
  expect((await removed).ok).toBe(false);
  expect(globalConfig.getSnapshot().providers.some((p) => p.id === provider.id)).toBe(false);
});

it("enforces video-only scope, music exclusion, and ChatGPT script-only routing", async () => {
  const { globalConfig, limited } = setup();

  // Video-only provider is only usable for video + GEMINI_OMNI_VIDEO_MODEL
  expect(allowsProviderUse(limited, "image", GEMINI_OMNI_VIDEO_MODEL)).toBe(false);
  expect(allowsProviderUse(limited, "tts", GEMINI_OMNI_VIDEO_MODEL)).toBe(false);
  expect(allowsProviderUse(limited, "video", "lyria-3.5")).toBe(false);
  expect(allowsProviderUse(limited, "video", GEMINI_OMNI_VIDEO_MODEL)).toBe(true);

  expect(globalConfig.getProviderCredentials(limited.id, { kind: "video", modelId: "lyria-3.5" })).toBeNull();
  expect(globalConfig.getProviderCredentials(limited.id, { kind: "video", modelId: GEMINI_OMNI_VIDEO_MODEL })).not.toBeNull();

  // Routing blocks video-only provider for non-video capabilities or non-Omni models
  expect(() =>
    globalConfig.updateRouting({
      ...globalConfig.getSnapshot().routing,
      image: { source: "provider", sourceId: limited.id, modelId: GEMINI_OMNI_VIDEO_MODEL },
    }),
  ).toThrow();
  expect(() =>
    globalConfig.updateRouting({
      ...globalConfig.getSnapshot().routing,
      video: { source: "provider", sourceId: limited.id, modelId: "lyria-3.5" },
    }),
  ).toThrow();

  // Video-only provider cannot serve music models; general Gemini provider with lyria can
  expect(isMusicProviderModel({ ...limited, models: ["lyria-3.5"], catalogModels: ["lyria-3.5"] }, "lyria-3.5")).toBe(false);
  const general = globalConfig.saveProvider({
    name: "通用 Gemini",
    protocol: "gemini-official",
    baseUrl: GEMINI_OFFICIAL_BASE_URL,
    purpose: "general",
    models: ["lyria-3.5"],
    enabled: true,
    apiKey: "test-general",
  });
  expect(isMusicProviderModel(general, "lyria-3.5")).toBe(false);
  for (const provider of [limited, general]) {
    const catalog = globalConfig.getProviderCredentials(provider.id, "catalog")!;
    expect(globalConfig.saveProviderModelsIfUnchanged(catalog, provider.models)).toBe(true);
  }
  const verified = globalConfig.getSnapshot().providers.find(p => p.id === general.id)!;
  expect(isMusicProviderModel(verified, "lyria-3.5")).toBe(true);

  // ChatGPT OAuth only allows script models and never auto-routes media capabilities
  expect(isChatGptScriptModel("gpt-5")).toBe(true);
  expect(isChatGptScriptModel("gpt-image-1")).toBe(false);
  expect(isChatGptScriptModel("sora-2")).toBe(false);
  expect(isChatGptScriptModel("gpt-4o-mini-tts")).toBe(false);

  globalConfig.saveOAuthSession({
    providerId: "chatgpt-web",
    status: "connected",
    accountLabel: "test",
    // Identity and directory are known, but the session intentionally has no access token.
    sessionPayload: { clientId: "test_registration", subject: "test-user", email: null },
    models: ["gpt-5", "gpt-image-1"],
    catalog: { names: { "gpt-5": "GPT-5" }, listedCount: 2, fetchedAt: new Date().toISOString() },
  });
  const chatgptAccount = globalConfig.getSnapshot().oauthAccounts.find((a) => a.providerId === "chatgpt-web");
  expect(chatgptAccount?.status).toBe("connected");
  expect(chatgptAccount?.models).toEqual(["gpt-5"]);

  // Video-only provider is only valid for video routing with Omni video model
  const updatedRouting = globalConfig.updateRouting({
    ...globalConfig.getSnapshot().routing,
    script: { source: "oauth", sourceId: "chatgpt-web", modelId: "gpt-5" },
    video: { source: "provider", sourceId: limited.id, modelId: GEMINI_OMNI_VIDEO_MODEL },
  });
  expect(updatedRouting.script).toEqual({ source: "oauth", sourceId: "chatgpt-web", modelId: "gpt-5" });
  expect(updatedRouting.video).toEqual({ source: "provider", sourceId: limited.id, modelId: GEMINI_OMNI_VIDEO_MODEL });

  // OAuthManager requires valid session tokens to refresh ChatGPT models
  const oauth = new OAuthManager(globalConfig, async () => undefined, async () => new Response("{}", { status: 200 }));
  const refreshed = await oauth.refreshChatGptModels();
  expect(refreshed.ok).toBe(false);
});
