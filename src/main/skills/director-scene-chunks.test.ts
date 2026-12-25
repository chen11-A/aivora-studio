import { expect, it } from "vitest";
import { assertChunkSceneReferences, DirectorSceneChunkCache, mergeChunkScenes } from "./director-scene-chunks";
import type { DirectorProposedScene } from "../../shared/types/jobs";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ProjectStore } from "../storage/project-store";
import { GlobalConfigStore } from "../storage/global-store";
import { OAuthManager } from "../auth/auth-manager";
import { DirectorService } from "./director-service";
import { appendStoryFact } from "../storage/story-facts";
import { getProjectBudgetSummary, setProjectBudgetCap } from "../jobs/budget-ledger";
import { listInterruptedDirectorScenes, resolveInterruptedDirectorScene } from "../storage/director-attempt-review";

it("preserves scene boundaries and continuity metadata instead of silently flattening different locations", () => {
  const scenes = [
    { title: "检票口", summary: "", locationZoneLabel: "检票口内", shots: [{ title: "甲" }] },
    { title: "车厢", summary: "", locationZoneLabel: "三号车厢", zoneChangeJustification: "切至车内", shots: [{ title: "乙" }] },
  ] as DirectorProposedScene[];
  const merged = mergeChunkScenes(scenes, { paragraphStart: 0, paragraphEnd: 1 }, (shot) => shot);
  expect(merged.map((s) => [s.locationZoneLabel, s.zoneChangeJustification])).toEqual([["检票口内", undefined], ["三号车厢", "切至车内"]]);
});

it("rejects model-supplied foreign scene, reference, and zone identifiers", () => {
  const ws = { scenes: [{ id: "scene", episodeId: "episode", locationZoneId: "zone" }], assets: [{ id: "asset", kind: "scene" }] } as ProjectWorkspace;
  const scene = { title: "test", summary: "", shots: [] } as DirectorProposedScene;
  for (const invalid of [{ existingSceneId: "foreign" }, { sceneReferenceAssetIds: ["foreign"] }, { locationZoneId: "foreign" }]) {
    expect(() => assertChunkSceneReferences([{ ...scene, ...invalid }], ws, "episode")).toThrow();
  }
  expect(() => assertChunkSceneReferences([{ ...scene, existingSceneId: "scene", sceneReferenceAssetIds: ["asset"], locationZoneId: "zone" }], ws, "episode")).not.toThrow();
});

it("retries only the failed scene with the same confirmed input", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "director-scene-retry-"));
  const projects = new ProjectStore(path.join(base, "ws"));
  const vault = { isAvailable: () => true, encryptToBase64: (v: string) => Buffer.from(v).toString("base64"), decryptFromBase64: (v: string) => Buffer.from(v, "base64").toString() };
  const config = new GlobalConfigStore(path.join(base, "config"), vault);
  let closed = false;
  try {
    const provider = config.saveProvider({ name: "test", protocol: "gemini-official", baseUrl: "https://example.invalid", models: ["gemini-2.5-pro"], apiKey: "fake", enabled: true });
    config.updateRouting({ script: { source: "provider", sourceId: provider.id, modelId: "gemini-2.5-pro" }, image: null, video: null, tts: null });
    const ws = projects.createProject({ name: "test", aspectRatio: "16:9", initialScript: "第一场\n\n林渊推开木窗。\n\n第二场\n\n林渊走到古碑。" });
    const prop = projects.createAsset({ projectId: ws.project.id, kind: "prop", name: "玉佩" });
    const character = projects.createAsset({ projectId: ws.project.id, kind: "character", name: "林渊" });
    const fact = appendStoryFact(projects, { projectId: ws.project.id, episodeId: ws.episodes[0]!.id, shotId: ws.shots[0]!.id, branch: "现实", storyOrder: 1, evidence: "林渊推开木窗", kind: "observe_prop", propId: prop.id, fromCharacterId: null, toCharacterId: character.id, fromHand: null, toHand: "right", subjectCharacterId: null, factKey: "", factValue: null }).events[0]!;
    appendStoryFact(projects, { projectId: ws.project.id, episodeId: ws.episodes[0]!.id, shotId: ws.shots[0]!.id, branch: "现实", storyOrder: 2, evidence: "林渊走到古碑", kind: "world_fact", propId: null, fromCharacterId: null, toCharacterId: null, fromHand: null, toHand: null, subjectCharacterId: null, factKey: "不应外发的秘密", factValue: "true" });
    const drafts = [0, 1].map((i) => ({ id: `s${i}`, title: `场${i}`, locationName: "", summary: "", paragraphStart: i * 2, paragraphEnd: i * 2 + 1, charCount: 10, estimatedShots: 1, warnings: [] }));
    let calls = 0;
    const sent: string[] = [];
    const fetcher: typeof fetch = async (_url, init) => {
      calls++;
      sent.push(String(init?.body));
      const shot = { title: "镜头", scale: "中景", cameraMove: "固定", durationSec: 4, visualPrompt: calls === 1 ? "林渊推开木窗。" : "林渊走到古碑。", dialogue: "", speaker: "", subtitle: "", characters: ["林渊"] };
      const text = JSON.stringify({ scenes: calls === 2 || calls === 5 ? [] : [{ title: "场", summary: "", shots: [shot] }], assets: [] });
      return new Response(JSON.stringify({ outputs: [{ type: "text", text }], usage: { total_input_tokens: 10, total_output_tokens: 10, total_tokens: 20 } }), { status: 200 });
    };
    const service = new DirectorService(projects, config, new OAuthManager(config, async () => undefined), fetcher);
    const request = { projectId: ws.project.id, episodeId: ws.episodes[0]!.id, sceneDrafts: drafts, storyFactSelection: { branch: "现实", events: [{ id: fact.id, sourceDigest: fact.sourceDigest }] } };
    expect((await service.proposeSplit(request)).ok).toBe(false);
    expect(calls).toBe(2);
    projects.withProjectDb(ws.project.id, (db) => {
      const budget = getProjectBudgetSummary(db, ws.project.id);
      setProjectBudgetCap(db, ws.project.id, budget.estimatedSettledCents + 9);
    });
    projects.closeAll(); config.close(); closed = true;
    const reopened = new ProjectStore(path.join(base, "ws"));
    const reopenedConfig = new GlobalConfigStore(path.join(base, "config"), vault);
    try {
      const restarted = new DirectorService(reopened, reopenedConfig, new OAuthManager(reopenedConfig, async () => undefined), fetcher);
      const blocked = await restarted.proposeSplit(request);
      expect(blocked.ok).toBe(false);
      expect(blocked.message).toContain("不能自动重发");
      expect(calls).toBe(2);
      const pending = listInterruptedDirectorScenes(reopened, ws.project.id, request.episodeId, false)[0]!;
      expect(pending.sceneLabel).toContain("第 2/2 场");
      expect(pending.ledgerStatus).toBe("settled_estimated");
      const confirmation = { projectId: ws.project.id, episodeId: request.episodeId, inputDigest: pending.inputDigest, expectedCreatedAt: pending.createdAt, providerReviewed: true, confirmedNoCharge: true, confirmedAdditionalCharge: false, chargeOutcome: "no_charge" as const, expectedLedgerSnapshot: pending.ledgerSnapshot, understandsRetryRisk: true };
      expect(() => resolveInterruptedDirectorScene(reopened, { ...confirmation, confirmedNoCharge: false }, false)).toThrow();
      expect(() => resolveInterruptedDirectorScene(reopened, confirmation, true)).toThrow("仍在运行");
      resolveInterruptedDirectorScene(reopened, confirmation, false); // Fake provider in this test charges nothing.
      expect(reopened.withProjectDb(ws.project.id, (db) => db.get<{ status: string }>("SELECT status FROM budget_ledger WHERE id = ?", pending.ledgerId))?.status).toBe("settled_estimated");
      const retry = await restarted.proposeSplit(request);
      expect(retry.ok, retry.message).toBe(true);
      expect(calls).toBe(3);
      reopened.withProjectDb(ws.project.id, (db) => setProjectBudgetCap(db, ws.project.id, 0));
      const noFacts = { projectId: request.projectId, episodeId: request.episodeId, sceneDrafts: drafts };
      expect((await restarted.proposeSplit(noFacts)).ok).toBe(false);
      expect(calls).toBe(5);
      const secondPending = listInterruptedDirectorScenes(reopened, ws.project.id, request.episodeId, false)[0]!;
      resolveInterruptedDirectorScene(reopened, { ...confirmation, inputDigest: secondPending.inputDigest, expectedCreatedAt: secondPending.createdAt, expectedLedgerSnapshot: secondPending.ledgerSnapshot }, false);
      reopened.updateShot({ projectId: ws.project.id, shotId: ws.shots[0]!.id, visualPrompt: "作者修改了前置镜头状态" });
      const changed = await restarted.proposeSplit(noFacts);
      expect(changed.ok, changed.message).toBe(true);
      expect(calls).toBe(7);
    } finally { reopened.closeAll(); reopenedConfig.close(); }
    expect(sent.slice(0, 3).every((body) => body.includes("玉佩") && !body.includes("不应外发的秘密"))).toBe(true);
    expect(sent.slice(3).every((body) => !body.includes("不应外发的秘密"))).toBe(true);
  } finally { if (!closed) { projects.closeAll(); config.close(); } rmSync(base, { recursive: true, force: true }); }
});

it("reuses successful scene only for identical input and invalidates dependent scene on changed prior state", () => {
  const cache = new DirectorSceneChunkCache();
  const result = { scenes: [{ title: "第一场", summary: "", shots: [{ title: "镜头" }] }], assets: [], providerSummary: "test" } as unknown as Parameters<typeof cache.put>[1];
  cache.put("input with ticket=held", result);
  expect(cache.get("input with ticket=held")).toEqual(result);
  expect(cache.get("input with ticket=returned")).toBeUndefined();
});
