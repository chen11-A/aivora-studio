import { expect, it } from "vitest";
import { completeChatGptResponsesText, fetchChatGptAccountCatalog, fetchChatGptModelCatalog } from "./chatgpt-oauth";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSecretVault } from "./secret-vault";
import { GlobalConfigStore } from "../storage/global-store";
import { OAuthManager } from "./auth-manager";

it("lists account-visible models from the authenticated catalog", async () => {
  const models = await fetchChatGptModelCatalog("token", async (url, init) => {
    expect(String(url)).toBe("https://api.openai.com/v1/models");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token");
    return Response.json({ models: [{ slug: "active", display_name: "Active", visibility: "list" }, { slug: "hidden", visibility: "hide" }] });
  });
  expect(models).toEqual(["active"]);
});

it("preserves account order, display names and more than three distinct text options", async () => {
  const options = Array.from({length: 8}, (_, i) => ({ slug: "choice-" + i, display_name: "选项 " + i, visibility: "list" }));
  const result = await fetchChatGptAccountCatalog("test-only", async () => Response.json({
    models: [...options, { ...options[0], display_name: "重复" }, { slug: "internal", visibility: "hide" },
      { slug: "gpt-image-example", visibility: "list" }],
  }));
  expect(result.models).toEqual(options.map((item) => item.slug));
  expect(result.catalog.listedCount).toBe(9);
  expect(result.catalog.names["choice-0"]).toBe("选项 0");
  expect(result.catalog.names["choice-7"]).toBe("选项 7");
});

it("uses streaming inference and requires a successful terminal event", async () => {
  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    return new Response('data: {"type":"response.output_text.delta","delta":"你好"}\n\ndata: {"type":"response.completed"}\n\n', { headers: { "Content-Type": "text/event-stream" } });
  };
  expect(await completeChatGptResponsesText({ model: "active", text: "测试", accessToken: "token" }, fetcher)).toBe("你好");
  await expect(completeChatGptResponsesText({ model: "active", text: "测试", accessToken: "token" }, async () => new Response('data: {"type":"response.output_text.delta","delta":"半句"}\n\n'))).rejects.toThrow(/完成|中断/);
  await expect(completeChatGptResponsesText({ model: "active", text: "测试", accessToken: "token" }, async () => new Response('data: {"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}\n\n'))).rejects.toThrow(/subscription_sharing_usage_limit_exceeded/);
});

it("decodes UTF-8 and event frames split across network chunks", async () => {
  const bytes = new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"你好"}\r\n\r\ndata: {"type":"response.completed"}\r\n\r\n');
  const stream = new ReadableStream<Uint8Array>({ start(controller) { for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3)); controller.close(); } });
  expect(await completeChatGptResponsesText({ model: "active", text: "测试", accessToken: "token" }, async () => new Response(stream))).toBe("你好");
});

it("refreshes an existing account and discards a late response after logout", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-catalog-refresh-"));
  const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
  const store = new GlobalConfigStore(root, vault);
  try {
    const session = { subject: "fixture", scopes: ["openid", "resource.invoke", "chatgpt.tokens.use.direct"], accessToken: "token", refreshToken: null, clientId: "client", expiresAtMs: Date.now() + 3_600_000, email: null };
    store.saveOAuthSession({ providerId: "chatgpt-web", status: "connected", accountLabel: "test", models: ["old"], sessionPayload: session });
    const manager = new OAuthManager(store, async () => undefined, async () => Response.json({ models: [
      { slug: "gpt-image-1", visibility: "list" }, { slug: "gpt-4o-mini-tts", visibility: "list" },
      { slug: "sora-2", visibility: "list" }, { slug: "new", visibility: "list" },
    ] }));
    expect((await manager.refreshChatGptModels()).models).toEqual(["new"]);
    const preview = store.getSnapshot();
    expect(preview.routing.script).toBeNull();
    const pick = { script: { source: "oauth" as const, sourceId: "chatgpt-web", modelId: "new" } };
    store.updateRouting(pick, preview.routingRevision, true);
    expect(store.getSnapshot().routing.script).toEqual(pick.script);
    expect(() => store.updateRouting(pick, preview.routingRevision, true)).toThrow(/变化/);
    store.updateRouting({ script: null }, store.getSnapshot().routingRevision);
    expect(() => store.updateRouting(pick, store.getSnapshot().routingRevision, true)).toThrow(/失效/);
    const cached = store.getSnapshot().oauthAccounts.find((account) => account.providerId === "chatgpt-web");
    expect(cached?.catalog?.listedCount).toBe(4);
    const offline = new OAuthManager(store, async () => undefined, async () => new Response("", { status: 503 }));
    expect((await offline.refreshChatGptModels()).ok).toBe(false);
    expect(store.getSnapshot().oauthAccounts.find((item) => item.providerId === "chatgpt-web")?.catalog).toBeUndefined();
    expect(store.getSnapshot().routing.script).toBeNull();
    let resolveResponse!: (response: Response) => void;
    const delayed = new OAuthManager(store, async () => undefined, async () => new Promise<Response>((resolve) => { resolveResponse = resolve; }));
    const pending = delayed.refreshChatGptModels();
    await Promise.resolve();
    delayed.disconnect("chatgpt-web");
    resolveResponse(Response.json({ models: [{ slug: "stale", visibility: "list" }] }));
    expect((await pending).ok).toBe(false);
    expect(store.getSnapshot().oauthAccounts.find((account) => account.providerId === "chatgpt-web")?.models).toEqual([]);
    expect(store.getSnapshot().oauthAccounts.find((account) => account.providerId === "chatgpt-web")?.catalog).toBeUndefined();
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

for (const providerId of ["chatgpt-web", "grok-web"] as const) {
  for (const succeeds of [true, false]) {
    it(`${providerId} does not restore or expire an account after logout during token refresh (${succeeds ? "success" : "failure"})`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), "aivora-token-race-"));
      const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
      const store = new GlobalConfigStore(root, vault);
      try {
        const session = { subject: "fixture", scopes: ["openid", "resource.invoke", "chatgpt.tokens.use.direct"], accessToken: "old", refreshToken: "refresh", clientId: "client", expiresAtMs: 0, email: "old@example.test" };
        store.saveOAuthSession({ providerId, status: "connected", accountLabel: "old", models: ["old-model"], sessionPayload: session });
        let respond!: (response: Response) => void;
        let calls = 0;
        const manager = new OAuthManager(store, async () => undefined, async () => {
          calls++;
          return new Promise<Response>((resolve) => { respond = resolve; });
        });
        const pending = manager.getValidAccessToken(providerId);
        manager.disconnect(providerId);
        if (providerId === "grok-web") {
          // A legacy token cannot start a refresh, regardless of the simulated server response.
          expect(calls).toBe(0);
          await expect(pending).rejects.toThrow("旧 Grok 授权不可用于新请求");
          expect(() => manager.getAcceptedGrokQueryToken()).toThrow(/权限不可用/);
        } else {
          expect(calls).toBe(1);
          respond(succeeds ? Response.json({ access_token: "late", refresh_token: "late-refresh", expires_in: 3600 }) : new Response("error", { status: 401 }));
          await expect(pending).rejects.toThrow();
        }
        const current = store.loadOAuthSession(providerId);
        expect(current.status).toBe("disconnected");
        expect(current.payload).toBeNull();
      } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
    });
  }
}
