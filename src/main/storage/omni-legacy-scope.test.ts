import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GEMINI_OFFICIAL_BASE_URL, GEMINI_OMNI_VIDEO_MODEL, type ModelRouting } from "../../shared/types/provider";
import { GlobalConfigStore } from "./global-store";
import { openSqlite } from "./sqlite-driver";

const vault = {
  isAvailable: () => true,
  encryptToBase64: (value: string) => Buffer.from(value).toString("base64"),
  decryptFromBase64: (encoded: string) => Buffer.from(encoded, "base64").toString("utf8"),
};
const preset = "Google Gemini · Omni 视频";
it.each([
  [preset, true, true, true],
  [preset, false, true, false],
  [preset, true, false, false],
  ["我的通用服务", true, true, false],
] as const)("checks expanded catalog %s legacy=%s withTts=%s", (name, legacy, withTts, limited) => {
  const dir = mkdtempSync(join(tmpdir(), "aivora-legacy-catalog-"));
  const models = [GEMINI_OMNI_VIDEO_MODEL, "gemini-nano-banana-2.1", "gemini-3.8-flash-tts",
    ...Array.from({ length: 57 }, (_, i) => "extra-" + i)];
  try {
    const first = new GlobalConfigStore(dir, vault);
    let providerId: string;
    let routing: ModelRouting;
    try {
      const provider = first.saveProvider({ name, protocol: "gemini-official", purpose: "general",
        baseUrl: GEMINI_OFFICIAL_BASE_URL, models, apiKey: "offline", enabled: true });
      providerId = provider.id;
      const catalog = first.getProviderCredentials(providerId, "catalog")!;
      expect(first.saveProviderModelsIfUnchanged(catalog, models)).toBe(true);
      first.saveOAuthSession({
        providerId: "chatgpt-web", status: "connected", accountLabel: "offline", models: ["gpt-5"],
        catalog: { names: { "gpt-5": "GPT-5" }, fetchedAt: new Date().toISOString(), listedCount: 1 },
        sessionPayload: { subject: "offline", clientId: "omni_fixture", email: null },
      });
      const bind = (modelId: string) => ({ source: "provider" as const, sourceId: provider.id, modelId });
      routing = { script: { source: "oauth", sourceId: "chatgpt-web", modelId: "gpt-5" },
        video: bind(models[0]!), image: bind(models[1]!), tts: withTts ? bind(models[2]!) : null };
      expect(first.updateRouting(routing)).toMatchObject(routing);
    } finally { first.close(); }
    if (legacy) {
      const db = openSqlite(join(dir, "global.db"));
      try {
        db.run("UPDATE provider_configs SET purpose = NULL WHERE id = ?", providerId);
      } finally { db.close(); }
    }
    for (let i = 0; i < 2; i++) {
      const store = new GlobalConfigStore(dir, vault);
      try {
        const snapshot = store.getSnapshot();
        expect(snapshot.providers[0]).toMatchObject({ purpose: limited ? "video-only" : "general",
          models: limited ? [GEMINI_OMNI_VIDEO_MODEL] : models });
        expect(snapshot.routing).toMatchObject(limited ? { ...routing, image: null, tts: null } : routing);
        expect(store.getProviderCredentials(providerId) === null).toBe(limited);
        const video = store.getProviderCredentials(providerId, { kind: "video", modelId: models[0]! });
        expect(video).toBeTruthy();
        expect(video?.view.models).toEqual(limited ? [GEMINI_OMNI_VIDEO_MODEL] : models);
        if (limited) {
          expect(() => store.updateRouting(routing)).toThrow("模型待核，请刷新服务目录后重选");
          expect(store.getSnapshot().routing).toEqual(snapshot.routing);
        }
      } finally { store.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
