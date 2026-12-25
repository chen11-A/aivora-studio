import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GEMINI_OFFICIAL_BASE_URL, GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";
import { GlobalConfigStore } from "./global-store";
import { openSqlite } from "./sqlite-driver";

const vault = { isAvailable: () => true, encryptToBase64: () => "fixture", decryptFromBase64: () => "offline" };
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
    const provider = first.saveProvider({ name, protocol: "gemini-official", purpose: "general",
      baseUrl: GEMINI_OFFICIAL_BASE_URL, models, apiKey: "offline", enabled: true });
    const bind = (modelId: string) => ({ source: "provider" as const, sourceId: provider.id, modelId });
    const routing = { script: { source: "oauth" as const, sourceId: "chatgpt-web", modelId: "gpt-5" },
      video: bind(models[0]!), image: bind(models[1]!), tts: withTts ? bind(models[2]!) : null };
    first.updateRouting(routing);
    first.close();
    if (legacy) {
      const db = openSqlite(join(dir, "global.db"));
      db.run("UPDATE provider_configs SET purpose = NULL WHERE id = ?", provider.id);
      db.close();
    }
    for (let i = 0; i < 2; i++) {
      const store = new GlobalConfigStore(dir, vault);
      try {
        const snapshot = store.getSnapshot();
        expect(snapshot.providers[0]).toMatchObject({ purpose: limited ? "video-only" : "general",
          models: limited ? [GEMINI_OMNI_VIDEO_MODEL] : models });
        expect(snapshot.routing).toMatchObject(limited ? { ...routing, image: null, tts: null } : routing);
        expect(store.getProviderCredentials(provider.id) === null).toBe(limited);
        expect(store.getProviderCredentials(provider.id, { kind: "video", modelId: models[0]! })).toBeTruthy();
        if (limited) expect(() => store.updateRouting(routing)).toThrow(/仅可/);
      } finally { store.close(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
