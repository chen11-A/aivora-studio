import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { GlobalConfigStore } from "../storage/global-store";
import { OAuthManager } from "./auth-manager";
import { GROK_TOKEN } from "./grok-oauth";
import { computeAutoFillOAuthRouting } from "../../shared/oauth-model-routing";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });
const id = "grok-web";
function fixture(fetcher: typeof fetch, expired = false) {
  const dir = mkdtempSync(join(tmpdir(), "studio-grok-"));
  const store = new GlobalConfigStore(dir, {
    isAvailable: () => true, encryptToBase64: s => Buffer.from(s).toString("base64"),
    decryptFromBase64: s => Buffer.from(s, "base64").toString(),
  });
  cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const session = { accessToken: "old", refreshToken: "local", expiresAtMs: expired ? 0 : Date.now() + 360000, email: null };
  store.saveOAuthSession({
    providerId: id, status: "connected", accountLabel: "cached", models: ["grok-old", "extra-custom"],
    catalog: { listedCount: 1, fetchedAt: new Date().toISOString(), names: { "grok-old": "Grok Old" } },
    sessionPayload: session,
  });
  return { store, manager: new OAuthManager(store, async () => undefined, fetcher) };
}

it("blocks legacy login and catalog refresh while retaining only unexpired lookup access", async () => {
  const calls: Array<[string, string | null, unknown]> = [];
  const { store, manager } = fixture(async (url, init) => {
    calls.push([String(url), new Headers(init?.headers).get("Authorization"), init?.redirect]);
    return Response.json({ data: ["grok-4", "grok-4", "grok-image", "grok-image-video", "grok-tts", "unsafe id"].map(id => ({ id })) });
  });
  const before = store.getSnapshot();
  expect((await manager.startLogin(id)).ok).toBe(false);
  expect((await manager.refreshOAuthModels(id)).ok).toBe(false);
  expect(manager.getAcceptedGrokQueryToken()).toBe("old");
  expect(() => store.updateRouting({ script: { source: "oauth", sourceId: id, modelId: "grok-old" } })).toThrow(/Grok/);
  expect(store.getSnapshot()).toEqual(before);
  manager.disconnect(id);
  expect(() => manager.getAcceptedGrokQueryToken()).toThrow();
  expect(calls).toHaveLength(0);
});

it.each(["offline", "malformed", "empty", "503"])("does not clear a Grok catalog or replace routes on %s", async kind => {
  const { store, manager } = fixture(async () => {
    if (kind === "offline") throw new Error("offline");
    if (kind === "malformed") return Response.json({});
    return Response.json({ data: [] }, { status: kind === "503" ? 503 : 200 });
  });
  const before = store.getSnapshot();
  expect((await manager.refreshOAuthModels(id)).ok).toBe(false);
  expect(store.getSnapshot()).toEqual(before);
});

it("keeps an expired-token session and all custom models on transient infrastructure errors", async () => {
  const { store, manager } = fixture(async () => Response.json({}, { status: 503 }), true);
  const before = store.getSnapshot();
  expect((await manager.refreshOAuthModels(id)).ok).toBe(false);
  expect(store.getSnapshot()).toEqual(before);
});

it("concurrent requests cannot rotate legacy credentials or reset the catalog", async () => {
  let calls = 0;
  const { store, manager } = fixture(async url => {
    calls++;
    expect(String(url)).toBe(GROK_TOKEN);
    return Response.json({ access_token: "fresh", expires_in: 3600 });
  }, true);
  await expect(Promise.all([manager.getValidAccessToken(id), manager.getValidAccessToken(id)])).rejects.toThrow(/旧 Grok/);
  expect(calls).toBe(0);
  expect(store.getSnapshot().oauthAccounts.find(a => a.providerId === id)?.models).toEqual(["grok-old", "extra-custom"]);
});

it("does not revive a disconnected account when a late response arrives", async () => {
  let resolve!: (value: Response) => void;
  const pending = new Promise<Response>(r => { resolve = r; });
  const { store, manager } = fixture(async () => pending);
  const result = manager.refreshOAuthModels(id);
  await Promise.resolve();
  manager.disconnect(id);
  const before = store.getSnapshot();
  resolve(Response.json({ data: [{ id: "grok-5" }] }));
  expect((await result).ok).toBe(false);
  expect(store.getSnapshot()).toEqual(before);
  expect(store.updateOAuthModels(id, ["grok-custom"]).routing.script).toBeNull();
});

it("manual Grok model update cannot activate routes and ChatGPT cannot claim media", () => {
  const { store } = fixture(async () => { throw new Error("unexpected"); });
  const initial = store.getSnapshot().routing;
  expect(computeAutoFillOAuthRouting(initial, "chatgpt-web", ["gpt-image", "sora", "gpt-5"]).filledCaps).toEqual(["script"]);
  const next = store.updateOAuthModels(id, ["grok-custom", "grok-tts"]).routing;
  expect(next).toEqual(initial);
  expect(next.tts).toBeNull();
  expect(store.updateOAuthModels(id, ["grok-4"]).routing.script).toEqual(next.script);
});

it("never queries or refreshes expired legacy permissions and preserves the old model names", async () => {
  const { store, manager } = fixture(async () => Response.json({ error: "invalid_grant" }, { status: 400 }), true);
  expect((await manager.refreshOAuthModels(id)).ok).toBe(false);
  expect(() => manager.getAcceptedGrokQueryToken()).toThrow(/查询权限/);
  expect(store.getSnapshot().oauthAccounts.find(a => a.providerId === id)?.models).toContain("extra-custom");
});
