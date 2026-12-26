import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { ProjectWorkspace } from "../../shared/types/domain";
import type { DirectorProposedScene } from "../../shared/types/jobs";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { getProjectBudgetSummary, setProjectBudgetCap } from "../jobs/budget-ledger";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import {
  listInterruptedDirectorScenes,
  resolveInterruptedDirectorScene,
} from "./director-interrupted-recovery";
import {
  assertChunkSceneReferences,
  DirectorSceneChunkCache,
  mergeChunkScenes,
} from "./director-scene-chunks";
import { DirectorService } from "./director-service";

it("preserves scene boundaries and continuity metadata instead of silently flattening different locations", () => {
  const scenes = [
    { title: "检票口", summary: "", locationZoneLabel: "检票口内", shots: [{ title: "甲" }] },
    {
      title: "车厢",
      summary: "",
      locationZoneLabel: "三号车厢",
      zoneChangeJustification: "切至车内",
      shots: [{ title: "乙" }],
    },
  ] as DirectorProposedScene[];
  const merged = mergeChunkScenes(scenes, { paragraphStart: 0, paragraphEnd: 1 }, (shot) => shot);
  expect(merged.map((s) => [s.locationZoneLabel, s.zoneChangeJustification])).toEqual([
    ["检票口内", undefined],
    ["三号车厢", "切至车内"],
  ]);
});

it("rejects model-supplied foreign scene, reference, and zone identifiers", () => {
  const ws = {
    scenes: [{ id: "scene", episodeId: "episode", locationZoneId: "zone" }],
    assets: [{ id: "asset", kind: "scene" }],
  } as ProjectWorkspace;
  const scene = { title: "test", summary: "", shots: [] } as DirectorProposedScene;
  for (const invalid of [
    { existingSceneId: "foreign" },
    { sceneReferenceAssetIds: ["foreign"] },
    { locationZoneId: "foreign" },
  ]) {
    expect(() => assertChunkSceneReferences([{ ...scene, ...invalid }], ws, "episode")).toThrow();
  }
});

it.each([false, true])("preserves completed scenes across interruption and restart (catalogue refresh %s)", async refresh => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-scene-chunks-"));
  const projects = new ProjectStore(path.join(base, "ws"));
  const vault = createSecretVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "dpapi",
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  });
  const config = new GlobalConfigStore(path.join(base, "config"), vault);
  let closed = false;
  try {
    const provider = config.saveProvider({
      name: "mock",
      protocol: "gemini-official",
      baseUrl: "https://generativelanguage.googleapis.com",
      models: ["gemini-2.5-flash"],
      apiKey: "key",
      enabled: true,
    });
    expect(config.saveProviderModelsIfUnchanged(
      config.getProviderCredentials(provider.id, "catalog")!, provider.models,
    )).toBe(true);
    config.updateRouting({
      script: { source: "provider", sourceId: provider.id, modelId: "gemini-2.5-flash" },
      image: null,
      video: null,
      tts: null,
    });
    const script =
      "第一场 · 客栈\n林渊推开木窗看着雨夜。\n\n第二场 · 古碑\n林渊走到古碑前停下。";
    const ws = projects.createProject({ name: "分场", aspectRatio: "16:9", initialScript: script });
    projects.createAsset({ projectId: ws.project.id, kind: "character", name: "林渊", description: "青衣" });
    const drafts = [
      { id: "d1", title: "第一场", locationName: "客栈", summary: "", paragraphStart: 0, paragraphEnd: 1, charCount: 20, estimatedShots: 1, warnings: [] },
      { id: "d2", title: "第二场", locationName: "古碑", summary: "", paragraphStart: 2, paragraphEnd: 3, charCount: 20, estimatedShots: 1, warnings: [] },
    ];
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls++;
      const shot = {
        title: "镜头",
        scale: "中景",
        cameraMove: "固定",
        durationSec: 4,
        visualPrompt: calls === 1 ? "林渊推开木窗。" : "林渊走到古碑。",
        dialogue: "",
        speaker: "",
        subtitle: "",
        characters: ["林渊"],
      };
      const text = JSON.stringify({
        scenes: calls === 2 ? [] : [{ title: "场", summary: "", shots: [shot] }],
        assets: [],
      });
      return new Response(
        JSON.stringify({
          outputs: [{ type: "text", text }],
          usage: { total_input_tokens: 10, total_output_tokens: 10, total_tokens: 20 },
        }),
        { status: 200 },
      );
    };
    const service = new DirectorService(
      projects,
      config,
      new OAuthManager(config, async () => undefined),
      fetcher,
    );
    const request = { projectId: ws.project.id, episodeId: ws.episodes[0]!.id, sceneDrafts: drafts };
    if (refresh) {
      const snapshot = config.getSnapshot.bind(config);
      const spy = vi.spyOn(config, "getSnapshot").mockImplementation(() => {
        const current = structuredClone(snapshot());
        if (calls >= 1) current.providers[0]!.catalogCheckedAt = "2025-11-01T00:00:00.000Z";
        return current;
      });
      try {
        const stopped = await service.proposeSplit(request);
        expect(stopped.ok).toBe(false);
        expect(stopped.message).toContain("目录依据已变化");
        expect(calls).toBe(1);
      } finally { spy.mockRestore(); }
    }
    expect((await service.proposeSplit(request)).ok).toBe(false);
    expect(calls).toBe(2);

    projects.withProjectDb(ws.project.id, (db) => {
      const budget = getProjectBudgetSummary(db, ws.project.id);
      setProjectBudgetCap(db, ws.project.id, budget.estimatedSettledCents + 9);
    });
    projects.closeAll();
    config.close();
    closed = true;

    const reopened = new ProjectStore(path.join(base, "ws"));
    const reopenedConfig = new GlobalConfigStore(path.join(base, "config"), vault);
    try {
      const restarted = new DirectorService(
        reopened,
        reopenedConfig,
        new OAuthManager(reopenedConfig, async () => undefined),
        fetcher,
      );
      const blocked = await restarted.proposeSplit(request);
      expect(blocked.ok).toBe(false);
      expect(blocked.message).toContain("不能自动重发");
      expect(calls).toBe(2);

      const pending = listInterruptedDirectorScenes(reopened, ws.project.id, request.episodeId, false)[0]!;
      expect(pending.sceneLabel).toContain("第 2/2 场");
      expect(pending.ledgerStatus).toBe("settled_estimated");
      const confirmation = {
        projectId: ws.project.id,
        episodeId: request.episodeId,
        inputDigest: pending.inputDigest,
        expectedCreatedAt: pending.createdAt,
        providerReviewed: true,
        confirmedNoCharge: true,
        confirmedAdditionalCharge: false,
        chargeOutcome: "no_charge" as const,
        expectedLedgerSnapshot: pending.ledgerSnapshot,
        understandsRetryRisk: true,
      };
      expect(() =>
        resolveInterruptedDirectorScene(reopened, { ...confirmation, confirmedNoCharge: false }, false),
      ).toThrow();
      expect(() => resolveInterruptedDirectorScene(reopened, confirmation, true)).toThrow("仍在运行");
      const resolved = resolveInterruptedDirectorScene(reopened, confirmation, false);
      expect(resolved.ok).toBe(true);

      const retry = await restarted.proposeSplit(request);
      expect(retry.ok, retry.message).toBe(true);
      expect(calls).toBe(3);
    } finally {
      reopened.closeAll();
      reopenedConfig.close();
    }
  } finally {
    if (!closed) {
      projects.closeAll();
      config.close();
    }
    rmSync(base, { recursive: true, force: true });
  }
});

it("reuses successful scene only for identical input and invalidates dependent scene on changed prior state", () => {
  const cache = new DirectorSceneChunkCache();
  const result = {
    scenes: [{ title: "第一场", summary: "", shots: [{ title: "镜头" }] }],
    assets: [],
    providerSummary: "test",
  } as unknown as Parameters<typeof cache.put>[1];
  cache.put("input with ticket=held", result);
  expect(cache.get("input with ticket=held")).toEqual(result);
  expect(cache.get("input with ticket=returned")).toBeUndefined();
});
