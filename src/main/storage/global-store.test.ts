import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSecretVault } from "../auth/secret-vault";
import { GlobalConfigStore } from "./global-store";
import { openSqlite } from "./sqlite-driver";
import { GEMINI_OFFICIAL_BASE_URL, GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aivora-global-"));
  tempDirs.push(dir);
  return dir;
}

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain.split("").reverse().join(""), "utf8"),
  decryptString: (buf) => buf.toString("utf8").split("").reverse().join(""),
});

function registerScriptAccount(store: GlobalConfigStore) {
  const modelId = "gpt-4.1";
  store.saveOAuthSession({
    providerId: "chatgpt-web", status: "connected", accountLabel: "offline", models: [modelId],
    catalog: { names: { [modelId]: modelId }, fetchedAt: new Date().toISOString(), listedCount: 1 },
    sessionPayload: { clientId: "storage_fixture", subject: "offline", email: null },
  });
  return { source: "oauth" as const, sourceId: "chatgpt-web", modelId };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("GlobalConfigStore", () => {
  it("migrates only the exact legacy Omni preset, ignores unsafe old routes and preserves the scope after rename", () => {
    const dir = makeTempDir();
    const db = openSqlite(join(dir, "global.db"));
    db.exec(`CREATE TABLE provider_configs (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, protocol TEXT NOT NULL, base_url TEXT NOT NULL,
      models_json TEXT NOT NULL DEFAULT '[]', secret_cipher_b64 TEXT, secondary_cipher_b64 TEXT,
      key_hint TEXT, enabled INTEGER NOT NULL DEFAULT 1, last_test_ok INTEGER, last_test_message TEXT,
      updated_at TEXT NOT NULL
    )`);
    for (const [id, name, models] of [
      ["video", "Google Gemini · Omni 视频", [GEMINI_OMNI_VIDEO_MODEL]],
      ["custom", "Gemini", [GEMINI_OMNI_VIDEO_MODEL]],
      ["multi", "Google Gemini · Omni 视频", [GEMINI_OMNI_VIDEO_MODEL, "lyria-3.5"]],
    ] as const) {
      db.run("INSERT INTO provider_configs (id, name, protocol, base_url, models_json, updated_at) VALUES (?, ?, 'gemini-official', ?, ?, 'now')",
        id, name, GEMINI_OFFICIAL_BASE_URL, JSON.stringify(models));
    }
    db.exec(`CREATE TABLE model_routing (capability TEXT PRIMARY KEY, source TEXT, source_id TEXT, model_id TEXT, updated_at TEXT);
      INSERT INTO model_routing VALUES ('script','provider','video','gemini-pro','now');
      INSERT INTO model_routing VALUES ('image','oauth','chatgpt-web','gpt-image-1','now');`);
    db.close();
    const store = new GlobalConfigStore(dir, mockVault);
    try {
      const { providers, routing } = store.getSnapshot();
      expect(Object.fromEntries(providers.map((provider) => [provider.id, provider.purpose]))).toEqual({
        video: "video-only", custom: "general", multi: "general",
      });
      expect(routing.script).toBeNull();
      expect(routing.image).toBeNull();
      store.saveProvider({ ...providers.find((p) => p.id === "video")!, name: "重命名", purpose: undefined });
    } finally { store.close(); }
    const reopened = new GlobalConfigStore(dir, mockVault);
    try {
      expect(reopened.getSnapshot().providers.find((p) => p.id === "video")).toMatchObject({ purpose: "video-only", name: "重命名" });
    } finally { reopened.close(); }
  });

  it("rejects widening or redirecting a video-only key and rolls back incompatible bulk assignments", () => {
    const store = new GlobalConfigStore(makeTempDir(), mockVault);
    try {
      const provider = store.saveProvider({
        name: "Google 视频", protocol: "gemini-official", purpose: "video-only", apiKey: "isolated-demo",
        baseUrl: GEMINI_OFFICIAL_BASE_URL, models: [GEMINI_OMNI_VIDEO_MODEL], enabled: true,
      });
      expect(store.getProviderCredentials(provider.id)).toBeNull();
      expect(store.getProviderCredentials(provider.id, { kind: "video", modelId: "veo" })).toBeNull();
      expect(store.getProviderCredentials(provider.id, { kind: "video", modelId: GEMINI_OMNI_VIDEO_MODEL })).toBeTruthy();
      expect(() => store.saveProvider({ ...provider, purpose: "general" })).toThrow(/仅限/);
      expect(() => store.saveProvider({ ...provider, purpose: undefined, models: ["lyria-3.5"] })).toThrow(/仅限/);
      expect(() => store.saveProvider({ ...provider, baseUrl: "https://example.invalid" })).toThrow(/仅限/);
      expect(() => store.saveProvider({ ...provider, protocol: "openai-chat" })).toThrow(/仅限/);
      const video = { source: "provider" as const, sourceId: provider.id, modelId: GEMINI_OMNI_VIDEO_MODEL };
      expect(() => store.updateRouting({ video })).toThrow("模型待核，请刷新服务目录后重选");
      expect(store.saveProviderModelsIfUnchanged(store.getProviderCredentials(provider.id, "catalog")!, provider.models)).toBe(true);
      const script = registerScriptAccount(store);
      const routing = store.updateRouting({ script, video, image: null, tts: null });
      expect(routing).toMatchObject({ script, video });
      for (const cap of ["script", "image", "tts", "spatial3d", "lipsync", "sts"]) {
        expect(() => store.updateRouting({ ...routing, script: null, [cap]: video })).toThrow("当前协议或用途不支持此任务");
        expect(store.getSnapshot().routing).toEqual(routing);
      }
      expect(() => store.updateRouting({ ...routing, video: { ...video, modelId: "veo" } })).toThrow("模型待核，请刷新服务目录后重选");
      expect(() => store.updateRouting({ ...routing, image: script })).toThrow("该账号不支持此任务");
      expect(() => store.updateRouting({ ...routing, script: { ...script, modelId: "gpt-image-1" } })).toThrow("账号目录未确认该模型，请刷新");
      expect(store.getSnapshot().routing).toEqual(routing);
    } finally { store.close(); }
  });

  it("keeps Gemini hints out of SQLite and invalidates checks for an old model selection", () => {
    const dir = makeTempDir();
    const store = new GlobalConfigStore(dir, mockVault);
    const provider = {
      name: "Gemini", protocol: "gemini-official" as const,
      baseUrl: "https://generativelanguage.googleapis.com",
      models: ["gemini-omni-1.2-flash"], enabled: true,
    };
    const apiKey = "test-only-credential-9Z_K";
    try {
      const saved = store.saveProvider({ ...provider, apiKey });
      expect(saved).toMatchObject({ keyHint: null, hasSecret: true });
      const tested = store.getProviderCredentials(saved.id, "catalog")!;
      expect(tested.apiKey).toBe(apiKey);
      expect(tested.view.models).toEqual(provider.models);
      expect(store.getProviderCredentials(saved.id)?.view.models).toEqual([]);
      expect(store.saveProviderModelsIfUnchanged(tested, provider.models)).toBe(true);
      expect(store.getProviderCredentials(saved.id)?.view.models).toEqual(provider.models);
      expect(store.recordProviderTestResultIfUnchanged(saved.id, tested, true, "目录确认")).toBe(true);
      const edited = store.saveProvider({ ...provider, id: saved.id, models: ["gemini-4-hydrogen"] });
      expect(edited).toMatchObject({ keyHint: null, hasSecret: true, lastTestOk: null, lastTestMessage: null });
      expect(store.saveProviderModelsIfUnchanged(tested, provider.models)).toBe(false);
      expect(store.getProviderCredentials(saved.id)?.view.models).toEqual([]);
      expect(store.recordProviderTestResultIfUnchanged(saved.id, tested, true, "旧目录确认")).toBe(false);
      expect(store.getProviderCredentials(saved.id)?.apiKey).toBe(apiKey);
    } finally {
      store.close();
    }
    const raw = readFileSync(join(dir, "global.db"));
    expect(raw.includes(Buffer.from(apiKey.slice(-4)))).toBe(false);
  });

  it("encrypts API keys (never writing plaintext to SQLite), persists routing, and cleans up on delete", () => {
    const dir = makeTempDir();
    const store1 = new GlobalConfigStore(dir, mockVault);

    let providerId: string;
    try {
      const initial = store1.getSnapshot();
      expect(initial.vaultAvailable).toBe(true);
      expect(initial.oauthAccounts.map((a) => a.providerId)).toEqual(["chatgpt-web", "grok-web"]);
      const provider = store1.saveProvider({
        name: "可灵官方",
        protocol: "kling-video",
        baseUrl: "https://api-beijing.klingai.com",
        models: ["kling-v2-master"],
        apiKey: "AK_SUPER_SECRET_9988",
        secondaryKey: "SK_SUPER_SECRET_7766",
        enabled: true,
      });
      providerId = provider.id;
      expect(provider.hasSecret).toBe(true);
      expect(provider.keyHint).toBe("••••9988");
      const catalog = store1.getProviderCredentials(providerId, "catalog")!;
      expect(store1.saveProviderModelsIfUnchanged(catalog, provider.models)).toBe(true);
      const video = { source: "provider" as const, sourceId: providerId, modelId: "kling-v2-master" };
      const script = registerScriptAccount(store1);
      const image = { source: "oauth" as const, sourceId: "grok-web", modelId: "grok-imagine-image" };
      expect(() => store1.updateRouting({ script, image, video, tts: null })).toThrow("Grok 官方登录待核准");
      expect(store1.getSnapshot().routing).toEqual(initial.routing);
      store1.updateRouting({ script, image: null, video, tts: null });
    } finally { store1.close(); }

    // Ensure raw SQLite file never contains plaintext secret
    const rawDb = readFileSync(join(dir, "global.db"));
    expect(rawDb.includes(Buffer.from("AK_SUPER_SECRET_9988"))).toBe(false);
    expect(rawDb.includes(Buffer.from("SK_SUPER_SECRET_7766"))).toBe(false);

    // Reopen and verify routing + cleanup on delete
    const store2 = new GlobalConfigStore(dir, mockVault);
    try {
      const snap = store2.getSnapshot();
      expect(snap.routing.video?.sourceId).toBe(providerId);
      expect(snap.routing.script?.sourceId).toBe("chatgpt-web");
      expect(snap.routing.image).toBeNull();
      expect(store2.getProviderCredentials(providerId)?.view.models).toEqual(["kling-v2-master"]);
      store2.deleteProvider(providerId);
      const afterDelete = store2.getSnapshot();
      expect(afterDelete.providers).toHaveLength(0);
      expect(afterDelete.routing.video).toBeNull();
      expect(afterDelete.routing.script?.sourceId).toBe("chatgpt-web");
    } finally { store2.close(); }
  });

  it("clears secrets on destination change and persists custom OAuth models", () => {
    const dir = makeTempDir();
    const store1 = new GlobalConfigStore(dir, mockVault);

    const created = store1.saveProvider({
      name: "Colab L4",
      protocol: "comfy-worker",
      baseUrl: "https://old-tunnel.trycloudflare.com",
      models: ["flux-schnell"],
      apiKey: "SECRET_TOKEN_1122",
      enabled: true,
    });

    store1.recordProviderTestResult(created.id, true, "连接成功");
    const oldCredentials = store1.getProviderCredentials(created.id)!;

    // Changing the recipient must never carry its old secret to the new host.
    const edited = store1.saveProvider({
      id: created.id,
      name: "Colab L4 (新隧道)",
      protocol: "comfy-worker",
      baseUrl: "https://new-tunnel.trycloudflare.com",
      models: ["flux-schnell", "wan2.2-i2v-5b"],
      enabled: true,
    });
    expect(edited.id).toBe(created.id);
    expect(store1.getProviderCredentials(created.id)?.apiKey).toBe("");
    expect(edited.baseUrl).toBe("https://new-tunnel.trycloudflare.com");
    expect(edited.hasSecret).toBe(false);
    expect(edited.keyHint).toBeNull();
    expect(edited.lastTestOk).toBeNull();
    expect(edited.lastTestMessage).toBeNull();
    expect(store1.recordProviderTestResultIfUnchanged(created.id, oldCredentials, true, "过期结果")).toBe(false);
    expect(store1.getSnapshot().providers.find((p) => p.id === created.id)?.lastTestOk).toBeNull();

    const creds = store1.getProviderCredentials(created.id);
    expect(creds?.apiKey).toBe("");

    // Customize OAuth account models and verify persistence across reopen
    const afterOAuth = store1.updateOAuthModels("chatgpt-web", [
      "gpt-4.1",
      "gpt-image-1",
      "gpt-image-1",
    ]);
    expect(
      afterOAuth.oauthAccounts.find((a) => a.providerId === "chatgpt-web")?.models,
    ).toEqual(["gpt-4.1"]);
    store1.close();

    const store2 = new GlobalConfigStore(dir, mockVault);
    expect(
      store2.getSnapshot().oauthAccounts.find((a) => a.providerId === "chatgpt-web")?.models,
    ).toEqual(["gpt-4.1"]);
    store2.close();
  });
});
