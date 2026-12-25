import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { authorizeAndReserveBudget, setProjectBudgetCap } from "./budget-ledger";
import { budgetedTextFetch } from "./budgeted-fetch";
import { prepareAuxiliaryAction } from "./auxiliary-approval";
import { translateEpisodeSubtitlesForDubbing } from "../media/subtitle-translate-service";
import { GlobalConfigStore } from "../storage/global-store";
import { createSecretVault } from "../auth/secret-vault";

it("blocks both paid text entry points before any request when budget is reserved", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-paid-fetch-"));
  const projects = new ProjectStore(base);
  try {
    const ws = projects.createProject({ name: "预算测试", aspectRatio: "16:9" });
    projects.withProjectDb(ws.project.id, (db) => {
      setProjectBudgetCap(db, ws.project.id, 1);
      authorizeAndReserveBudget(db, { projectId: ws.project.id, kind: "text", quotedCents: 1, inputSha256: "existing", providerLabel: "test", modelId: "test" });
    });
    let requests = 0;
    for (const purpose of ["视觉审片", "字幕翻译"]) {
      const fetcher = budgetedTextFetch({ projects, projectId: ws.project.id, modelId: "test", providerLabel: "test", purpose, prompt: "hello", fetcher: async () => { requests++; return Response.json({}); } });
      await expect(fetcher("https://example.test", { method: "POST" })).rejects.toThrow();
    }
    expect(requests).toBe(0);
  } finally {
    projects.closeAll();
    rmSync(base, { recursive: true, force: true });
  }
});

it("the subtitle translation service does not send when budget is exhausted", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-translation-budget-"));
  const projects = new ProjectStore(path.join(base, "ws"));
  const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
  const config = new GlobalConfigStore(path.join(base, "config"), vault);
  try {
    const provider = config.saveProvider({ name: "mock", protocol: "openai-chat", baseUrl: "https://example.test/v1", models: ["test"], apiKey: "key", enabled: true });
    config.updateRouting({ script: { source: "provider", sourceId: provider.id, modelId: "test" }, image: null, video: null, tts: null });
    const initial = projects.createProject({ name: "翻译预算", aspectRatio: "16:9" });
    projects.updateShot({ projectId: initial.project.id, shotId: initial.shots[0]!.id, dialogue: "你好" });
    projects.withProjectDb(initial.project.id, (db) => {
      setProjectBudgetCap(db, initial.project.id, 1);
      authorizeAndReserveBudget(db, { projectId: initial.project.id, kind: "text", quotedCents: 1, inputSha256: "existing", providerLabel: "test", modelId: "test" });
    });
    let requests = 0;
    const { approvalId } = await prepareAuxiliaryAction(projects, config, { kind: "translation", projectId: initial.project.id, episodeId: initial.episodes[0]!.id, targetLang: "en" });
    const result = await translateEpisodeSubtitlesForDubbing({ projects, approvalId, workspace: projects.openProject(initial.project.id), episodeId: initial.episodes[0]!.id, targetLang: "en", globalConfig: config, fetcher: async () => { requests++; return Response.json({}); } });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("预算上限");
    expect(requests).toBe(0);
  } finally { projects.closeAll(); config.close(); rmSync(base, { recursive: true, force: true }); }
});

it("holds an identical unknown request while allowing a different reviewed segment", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-review-identity-"));
  const projects = new ProjectStore(base);
  try {
    const ws = projects.createProject({ name: "裁点", aspectRatio: "16:9" });
    let count = 0;
    const request = (identity: string) => budgetedTextFetch({ projects, projectId: ws.project.id, shotId: ws.shots[0]!.id, modelId: "vision", providerLabel: "mock", purpose: "视觉审片", prompt: "同一提示", identity, fetcher: async () => { count++; return Response.json({}); } });
    await request("image-a:0-1")("https://example.test", { method: "POST" });
    await expect(request("image-a:0-1")("https://example.test", { method: "POST" })).rejects.toThrow();
    await request("image-a:1-2")("https://example.test", { method: "POST" });
    expect(count).toBe(2);
  } finally { projects.closeAll(); rmSync(base, { recursive: true, force: true }); }
});
