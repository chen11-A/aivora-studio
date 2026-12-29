import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { HttpBaseUrlSchema, ModelCenterSnapshotSchema } from "../../shared/types/provider";
import { GlobalConfigStore } from "./global-store";
import { openSqlite } from "./sqlite-driver";

const marker = "SYNTHETIC_R13";
const unsafe = [
  `https://${marker}@example.invalid/v1`,
  `https://demo:${marker}@example.invalid`,
  `https://example.invalid/?%61pi_key=${marker}`,
  `https://example.invalid/v1?region=test&access_token=${marker}`,
  `https://example.invalid/#${marker}`,
] as const;

it.each(unsafe)("rejects unsafe base URL case %# without echoing input", (url) => {
  const result = HttpBaseUrlSchema.safeParse(url);
  expect(result.success).toBe(false);
  if (!result.success) expect(result.error.message).not.toContain(marker);
});

it("preserves local worker ports and custom paths", () => {
  const url = "http://[::1]:8080/gateway/v1/";
  expect(HttpBaseUrlSchema.parse(` ${url} `)).toBe(url);
});

it("isolates legacy URLs without rewriting the database or decrypting worker credentials", () => {
  const dir = mkdtempSync(join(process.cwd(), "credential-case-"));
  const vault = {
    isAvailable: () => true,
    encryptToBase64: vi.fn(() => "fixture"),
    decryptFromBase64: vi.fn(() => "demo"),
  };
  const clean = { name: "Worker", protocol: "comfy-worker", models: ["test"], enabled: true,
    baseUrl: "https://example.invalid/v1" } as const;
  const input = { ...clean, models: [...clean.models] };
  let store = new GlobalConfigStore(dir, vault);
  try {
    store.saveProvider({ ...input, id: "other" });
    store.saveProvider({ ...input, id: "legacy", apiKey: "demo", secondaryKey: "demo" });
    vault.decryptFromBase64.mockClear();
    vault.encryptToBase64.mockClear();
    expect(() => store.saveProvider({ ...input, id: "other", baseUrl: unsafe[2], apiKey: "demo" })).toThrow();
    expect(vault.encryptToBase64).not.toHaveBeenCalled();
    store.close();
    const db = openSqlite(join(dir, "global.db"));
    try {
      db.run("UPDATE provider_configs SET base_url=?, last_test_ok=1, last_test_message=? WHERE id='legacy'", unsafe[1], unsafe[1]);
    } finally { db.close(); }
    store = new GlobalConfigStore(dir, vault);
    const snapshot = ModelCenterSnapshotSchema.parse(store.getSnapshot());
    expect(JSON.stringify(snapshot)).not.toContain(marker);
    expect(snapshot.providers.find(p => p.id === "other")).toMatchObject({ enabled: true, baseUrl: clean.baseUrl });
    const legacy = snapshot.providers.find(p => p.id === "legacy")!;
    expect(legacy).toMatchObject({ enabled: false, hasSecret: false, keyHint: null, lastTestOk: null });
    expect(HttpBaseUrlSchema.safeParse(legacy.baseUrl).success).toBe(false);
    expect(store.getProviderCredentials("legacy")).toBeNull();
    expect(store.getProviderCredentials("legacy", "catalog")).toBeNull();
    expect(vault.decryptFromBase64).not.toHaveBeenCalled();
    const check = openSqlite(join(dir, "global.db"));
    try {
      expect(check.get("SELECT base_url, enabled FROM provider_configs WHERE id='legacy'"))
        .toMatchObject({ base_url: unsafe[1], enabled: 1 });
    } finally { check.close(); }
    store.saveProvider({ ...input, id: "legacy" });
    expect(store.getProviderCredentials("legacy")).toMatchObject({ apiKey: "", secondaryKey: null,
      view: { enabled: true, lastTestMessage: null } });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
