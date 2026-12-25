import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GlobalConfigStore } from "../storage/global-store";
import { OAuthManager } from "./auth-manager";
import { fetchOAuthAccountModels, filterAndRankChatGptModels, filterAndRankGrokModels } from "./oauth-models";
import { createSecretVault } from "./secret-vault";

const tempDirs: string[] = [];
const openStores: GlobalConfigStore[] = [];

afterEach(() => {
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close();
    } catch {
      // ignore already closed
    }
  }
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createStore() {
  const dir = mkdtempSync(path.join(tmpdir(), "aivora-oauth-models-"));
  tempDirs.push(dir);
  const vault = createSecretVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "dpapi",
    encryptString: (plain) => Buffer.from(plain, "utf8"),
    decryptString: (buf) => buf.toString("utf8"),
  });
  const store = new GlobalConfigStore(dir, vault);
  openStores.push(store);
  return store;
}

describe("OAuth dynamic model catalog fetching, noise filtering, refresh protection & auto-routing", () => {
  it("filters noise/retired/dated ChatGPT models and prioritizes active flagship models", () => {
    const cleaned = filterAndRankChatGptModels([
      "text-embedding-3-large",
      "omni-moderation-latest",
      "whisper-1",
      "gpt-realtime-2.1-mini",
      "gpt-4o-mini-tts",
      "gpt-5",
      "gpt-5-mini",
      "o3",
      "gpt-image-1",
      "dall-e-3",
      "sora-2",
      "gpt-6-luna",
      "gpt-6.2-sol-2026-11-17",
      "gpt-6.2-sol",
      "gpt-6.3-astra",
      "gpt-6.1-terra",
      "ft:gpt-4.1-mini:org::99",
    ]);

    expect(cleaned).toEqual([
      "gpt-6.2-sol",
      "gpt-6.3-astra",
      "gpt-6.1-terra",
      "gpt-6-luna",
    ]);
  });

  it("skips models past shutdown_date when fetching GET /v1/models", async () => {
    const nowMs = Date.parse("2026-12-25T00:00:00Z");
    const res = await fetchOAuthAccountModels(
      {
        providerId: "chatgpt-web",
        accessToken: "tok_live",
        nowMs,
      },
      async (url, init) => {
        expect(String(url)).toBe("https://api.openai.com/v1/models");
        expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok_live");
        return new Response(
          JSON.stringify({
            data: [
              { id: "gpt-6-luna" },
              { id: "gpt-6.2-sol", shutdown_date: null },
              { id: "gpt-6-old-preview", shutdown_date: "2026-12-01" },
              { id: "gpt-6.3-astra", shutdown_date: "2027-12-31" },
              { id: "text-embedding-3-small" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    );

    expect(res.ok).toBe(true);
    expect(res.models).toEqual(["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6-luna"]);
  });

  it("filters Grok /v1/models and preserves grok-imagine-video capability when unlisted", () => {
    const grok = filterAndRankGrokModels([
      "grok-embedding-v1",
      "grok-3-2026-05-01",
      "grok-3",
      "grok-4",
      "grok-2-image-1212",
    ]);
    expect(grok).toEqual(["grok-4", "grok-3", "grok-2-image-1212", "grok-imagine-video"]);
  });

  it("refreshAccountModels updates models, auto-fills empty script routing, and token refresh preserves custom/fetched models", async () => {
    const store = createStore();
    store.saveOAuthSession({
      providerId: "chatgpt-web",
      status: "connected",
      accountLabel: "user@example.test",
      models: ["gpt-4.1", "gpt-4.1-mini", "gpt-5"],
      sessionPayload: {
        accessToken: "expired_tok",
        refreshToken: "rt_valid",
        clientId: "cid_1",
        expiresAtMs: Date.now() - 10_000, // forces token refresh first!
        email: "user@example.test",
      },
    });

    expect(store.getSnapshot().routing.script).toBeNull();

    const oauth = new OAuthManager(store, async () => undefined, async (url) => {
      const u = String(url);
      if (u.endsWith("/oauth/token")) {
        return new Response(
          JSON.stringify({
            access_token: "fresh_tok_2",
            refresh_token: "rt_valid_2",
            expires_in: 3600,
            email: "user@example.test",
          }),
          { status: 200 },
        );
      }
      if (u === "https://api.openai.com/v1/models") {
        return new Response(
          JSON.stringify({
            data: [{ id: "gpt-6-luna" }, { id: "gpt-6.2-sol" }, { id: "whisper-1" }],
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    });

    const refreshed = await oauth.refreshAccountModels("chatgpt-web");
    expect(refreshed.ok).toBe(true);
    expect(refreshed.models).toEqual(["gpt-6.2-sol", "gpt-6-luna"]);

    const snap1 = store.getSnapshot();
    const acc1 = snap1.oauthAccounts.find((a) => a.providerId === "chatgpt-web")!;
    expect(acc1.models).toEqual(["gpt-6.2-sol", "gpt-6-luna"]);
    // Empty script route was auto-filled with top model!
    expect(snap1.routing.script).toEqual({
      source: "oauth",
      sourceId: "chatgpt-web",
      modelId: "gpt-6.2-sol",
    });

    // User customizes models manually, then token expires and refreshes again -> MUST NOT overwrite custom models!
    store.updateOAuthModels("chatgpt-web", ["gpt-6.3-astra", "my-custom-gpt"]);
    store.saveOAuthSession({
      providerId: "chatgpt-web",
      status: "connected",
      accountLabel: "user@example.test",
      sessionPayload: {
        accessToken: "expired_again",
        refreshToken: "rt_valid_2",
        clientId: "cid_1",
        expiresAtMs: Date.now() - 5_000,
        email: "user@example.test",
      },
    });

    const newTok = await oauth.getValidAccessToken("chatgpt-web");
    expect(newTok).toBe("fresh_tok_2");
    const accAfterRefresh = store
      .getSnapshot()
      .oauthAccounts.find((a) => a.providerId === "chatgpt-web")!;
    expect(accAfterRefresh.models).toEqual(["gpt-6.3-astra", "my-custom-gpt"]);
  });
});
