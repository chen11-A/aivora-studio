import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createSecretVault } from "../auth/secret-vault";
import { translateEpisodeSubtitlesForDubbing } from "../media/subtitle-translate-service";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { prepareAuxiliaryAction } from "./auxiliary-approval";
import { authorizeAndReserveBudget, setProjectBudgetCap } from "./budget-ledger";
import {
  confirmUnknownTextLedgerReview,
  listUnknownTextLedgerReviews,
} from "./budget-manual-review";
import { budgetedTextFetch } from "./budgeted-fetch";

describe("budgeted-fetch zero-budget, hard-freeze & UNKNOWN reconciliation guards", () => {
  it("blocks paid text entry points before any request when budget cap is exhausted or hard-frozen", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-paid-fetch-"));
    const projects = new ProjectStore(base);
    try {
      const ws = projects.createProject({ name: "预算测试", aspectRatio: "16:9" });
      projects.withProjectDb(ws.project.id, (db) => {
        setProjectBudgetCap(db, ws.project.id, 1);
        authorizeAndReserveBudget(db, {
          projectId: ws.project.id,
          kind: "text",
          quotedCents: 1,
          inputSha256: "existing",
          providerLabel: "test",
          modelId: "test",
        });
      });
      let requests = 0;
      for (const purpose of ["视觉审片", "字幕翻译"]) {
        const fetcher = budgetedTextFetch({
          projects,
          projectId: ws.project.id,
          modelId: "test",
          providerLabel: "test",
          purpose,
          prompt: "hello",
          fetcher: async () => {
            requests += 1;
            return Response.json({});
          },
        });
        await expect(fetcher("https://example.test", { method: "POST" })).rejects.toThrow();
      }
      expect(requests).toBe(0);

      // Zero-budget hard freeze also sends zero requests
      const wsFreeze = projects.createProject({ name: "零预算硬锁", aspectRatio: "16:9" });
      projects.withProjectDb(wsFreeze.project.id, (db) => {
        setProjectBudgetCap(db, wsFreeze.project.id, 0, { hardFreeze: true });
      });
      const frozenFetch = budgetedTextFetch({
        projects,
        projectId: wsFreeze.project.id,
        modelId: "test",
        providerLabel: "test",
        purpose: "字幕翻译",
        prompt: "hello",
        fetcher: async () => {
          requests += 1;
          return Response.json({});
        },
      });
      await expect(frozenFetch("https://example.test", { method: "POST" })).rejects.toThrow(
        /硬锁冻结/,
      );
      expect(requests).toBe(0);
    } finally {
      projects.closeAll();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("subtitle translation service sends zero requests when budget is exhausted", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-translation-budget-"));
    const projects = new ProjectStore(path.join(base, "ws"));
    const vault = createSecretVault({
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "dpapi",
      encryptString: (s) => Buffer.from(s),
      decryptString: (b) => b.toString(),
    });
    const config = new GlobalConfigStore(path.join(base, "config"), vault);
    try {
      const provider = config.saveProvider({
        name: "mock",
        protocol: "openai-chat",
        baseUrl: "https://example.test/v1",
        models: ["test"],
        apiKey: "key",
        enabled: true,
      });
      const catalog = config.getProviderCredentials(provider.id, "catalog")!;
      expect(config.saveProviderModelsIfUnchanged(catalog, provider.models)).toBe(true);
      config.updateRouting({
        script: { source: "provider", sourceId: provider.id, modelId: "test" },
        image: null,
        video: null,
        tts: null,
      });
      const initial = projects.createProject({ name: "翻译预算", aspectRatio: "16:9" });
      projects.updateShot({
        projectId: initial.project.id,
        shotId: initial.shots[0]!.id,
        dialogue: "你好",
      });
      projects.withProjectDb(initial.project.id, (db) => {
        setProjectBudgetCap(db, initial.project.id, 1);
        authorizeAndReserveBudget(db, {
          projectId: initial.project.id,
          kind: "text",
          quotedCents: 1,
          inputSha256: "existing",
          providerLabel: "test",
          modelId: "test",
        });
      });

      let requests = 0;
      const { approvalId } = await prepareAuxiliaryAction(projects, config, {
        kind: "translation",
        projectId: initial.project.id,
        episodeId: initial.episodes[0]!.id,
        targetLang: "en",
      });
      const result = await translateEpisodeSubtitlesForDubbing({
        projects,
        approvalId,
        workspace: projects.openProject(initial.project.id),
        episodeId: initial.episodes[0]!.id,
        targetLang: "en",
        globalConfig: config,
        fetcher: async () => {
          requests += 1;
          return Response.json({});
        },
      });
      expect(result.ok).toBe(false);
      expect(result.message).toContain("预算上限");
      expect(requests).toBe(0);
    } finally {
      projects.closeAll();
      config.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("holds identical UNKNOWN requests until manual reconciliation while allowing distinct reviewed segments", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-review-identity-"));
    const projects = new ProjectStore(base);
    try {
      const ws = projects.createProject({ name: "裁点", aspectRatio: "16:9" });
      let count = 0;
      const request = (identity: string) =>
        budgetedTextFetch({
          projects,
          projectId: ws.project.id,
          shotId: ws.shots[0]!.id,
          modelId: "vision",
          providerLabel: "mock",
          purpose: "视觉审片",
          prompt: "同一提示",
          identity,
          fetcher: async () => {
            count += 1;
            return Response.json({});
          },
        });

      await request("image-a:0-1")("https://example.test", { method: "POST" });
      await expect(request("image-a:0-1")("https://example.test", { method: "POST" })).rejects.toThrow(
        /UNKNOWN|待核实/,
      );
      expect(count).toBe(1);

      // Distinct segment succeeds without waiting
      await request("image-a:1-2")("https://example.test", { method: "POST" });
      expect(count).toBe(2);

      // Reconciling the first UNKNOWN hold unlocks retrying image-a:0-1
      const pending = listUnknownTextLedgerReviews(projects, ws.project.id);
      expect(pending).toHaveLength(2);
      confirmUnknownTextLedgerReview(projects, {
        projectId: ws.project.id,
        ledgerId: pending[0]!.ledgerId,
        snapshot: pending[0]!.snapshot,
        declaredCents: 2,
        evidenceNote: "后台已核实首笔账单",
        providerReviewed: true,
        amountDeclared: true,
        understandsRetryRisk: true,
      });
      await request("image-a:0-1")("https://example.test", { method: "POST" });
      expect(count).toBe(3);
    } finally {
      projects.closeAll();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
