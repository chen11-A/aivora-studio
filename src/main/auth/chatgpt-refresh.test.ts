import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { GlobalConfigStore } from "../storage/global-store";
import { OAuthManager } from "./auth-manager";
import { CHATGPT_TOKEN } from "./chatgpt-oauth";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function fixture(fetcher: typeof fetch) {
  const dir = mkdtempSync(join(tmpdir(), "aivora-expired-catalog-"));
  const store = new GlobalConfigStore(dir, {
    isAvailable: () => true, encryptToBase64: s => Buffer.from(s).toString("base64"),
    decryptFromBase64: s => Buffer.from(s, "base64").toString(),
  });
  cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const session = { subject: "fixture", scopes: ["openid", "resource.invoke", "chatgpt.tokens.use.direct"], accessToken: "old", refreshToken: "local", clientId: "fixture", expiresAtMs: 0, email: null };
  store.saveOAuthSession({
    providerId: "chatgpt-web", status: "connected", accountLabel: "cached", models: ["previous"],
    catalog: { listedCount: 1, fetchedAt: new Date().toISOString(), names: { previous: "Previous" } },
    sessionPayload: session,
  });
  return { session, store, manager: new OAuthManager(store, async () => undefined, fetcher) };
}

it.each(["offline", "503", "malformed", "invalid_client"])("keeps the session and routing but withdraws dispatch evidence on %s", async kind => {
  const { store, session, manager } = fixture(async (url, init) => {
    expect(String(url)).toBe(CHATGPT_TOKEN);
    expect(init?.redirect).toBe("error");
    if (kind === "offline") throw new TypeError("offline");
    if (kind === "malformed") return Response.json({});
    return Response.json({ error: kind }, { status: kind === "503" ? 503 : 401 });
  });
  const before = store.getSnapshot();
  expect((await manager.refreshChatGptModels()).ok).toBe(false);
  expect(store.getSnapshot().routing).toEqual(before.routing);
  expect(store.getSnapshot().oauthAccounts.find(a => a.providerId === "chatgpt-web")?.catalog).toBeUndefined();
  expect(store.loadOAuthSession("chatgpt-web").payload).toEqual(session);
});

it.each(["invalid_grant", { code: "refresh_token_reused" }])("clears terminal grant errors only (%j)", async error => {
  const { store, manager } = fixture(async () => Response.json({ error }, { status: 400 }));
  await expect(manager.getValidAccessToken("chatgpt-web")).rejects.toMatchObject({ code: "REAUTH_REQUIRED" });
  expect(store.loadOAuthSession("chatgpt-web")).toEqual({ status: "expired", payload: null });
});

it("shares one refresh and saves rotated credentials for concurrent operations", async () => {
  let requests = 0;
  const { store, manager } = fixture(async (url) => {
    if (String(url) === CHATGPT_TOKEN) {
      requests++;
      return Response.json({ access_token: "new", refresh_token: "rotated", expires_in: 3600 });
    }
    return Response.json({ models: [{ slug: "available", visibility: "list" }] });
  });
  const [token, refreshed] = await Promise.all([manager.getValidAccessToken("chatgpt-web"), manager.refreshChatGptModels()]);
  expect(token).toBe("new");
  expect(refreshed.models).toEqual(["available"]);
  expect(refreshed.imageInputs).toEqual({ available: "unknown" });
  expect(requests).toBe(1);
  expect(store.loadOAuthSession("chatgpt-web").payload).toMatchObject({ refreshToken: "rotated" });
});

it("returns only public modality declarations and never selects a replacement for a removed model", async () => {
  const { store, manager } = fixture(async (url) => {
    if (String(url) === CHATGPT_TOKEN) return Response.json({ access_token: "new", expires_in: 3600 });
    return Response.json({ models: [
      { slug: "visible", visibility: "list", input_modalities: ["text", "image"] },
      { slug: "second", visibility: "list", input_modalities: ["text"] },
      { slug: "hidden", visibility: "hide", input_modalities: ["image"] },
    ] });
  });
  const script = { source: "oauth" as const, sourceId: "chatgpt-web", modelId: "previous" };
  store.updateRouting({ script, video: null, image: null, tts: null });
  const result = await manager.refreshChatGptModels();
  expect(result.models).toEqual(["visible", "second"]);
  expect(result.imageInputs).toEqual({ visible: "declared", second: "unsupported" });
  const saved = store.getSnapshot().oauthAccounts.find((row) => row.providerId === "chatgpt-web");
  expect(saved?.catalog?.imageInputs).toEqual(result.imageInputs);
  expect(store.getSnapshot().routing.script).toEqual(script);
});
