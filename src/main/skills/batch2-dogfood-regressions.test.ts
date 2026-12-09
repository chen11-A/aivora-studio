import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stripShotOrdinalPrefix } from "../../shared/shot-title-ordinal";
import { HttpBaseUrlSchema, SaveProviderConfigInputSchema } from "../../shared/types/provider";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { BatchJobScheduler } from "../jobs/batch-scheduler";
import { GenerationJobQueue } from "../jobs/job-queue";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { SharedAssetLibrary } from "../storage/shared-asset-library";
import { cleanExtractedLocationName, extractCanonicalCastAndScenes } from "./cast-extractor";
import { buildScreenwriterOutline } from "./screenwriter-outline";

const tempDirs: string[] = [];
const openStores: ProjectStore[] = [];
const openGlobals: GlobalConfigStore[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

afterEach(() => {
  while (openStores.length > 0) openStores.pop()!.closeAll();
  while (openGlobals.length > 0) openGlobals.pop()!.close();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Batch 2 deep dogfood regressions (B1/B3/B4/B5/B6)", () => {
  it("B1: extracts clean scene names without dangling verb fragments and uses chapter headings before prose fallback", () => {
    expect(cleanExtractedLocationName("穿过空荡荡的月台")).toBe("月台");
    expect(cleanExtractedLocationName("暴雨砸在锈迹斑斑的铁皮雨棚")).toBe("铁皮雨棚");
    expect(cleanExtractedLocationName("走进老街晚照书店")).toBe("老街晚照书店");

    const novel = [
      "第一章 雨夜旧站台",
      "暴雨砸在锈迹斑斑的铁皮雨棚上。林晚穿过空荡荡的月台，手里攥着半张泛黄的车票。",
      "林晚（轻声）：末班车还没来。",
      "第二章 站外小茶馆",
      "林晚推开木门，老板娘正擦拭玻璃柜台。",
    ].join("\n");

    const { assets } = extractCanonicalCastAndScenes(novel.split("\n"));
    const sceneNames = assets.filter((a) => a.kind === "scene").map((a) => a.name);
    expect(sceneNames).not.toContain("过空荡荡的月台");
    expect(sceneNames).toContain("月台");
    expect(sceneNames).toContain("铁皮雨棚");

    const outline = buildScreenwriterOutline({ rawText: novel });
    expect(outline.episodes).toHaveLength(2);
    expect(outline.episodes[0]!.scenes[0]!.title).toBe("第 1 场 · 雨夜旧站台");
    expect(outline.episodes[0]!.scenes[0]!.title).not.toContain("暴雨砸在锈迹斑斑的铁");
  });

  it("B3: SharedAssetLibrary preserves scene lightingNotes and updates existing same-kind same-name asset without duplicating", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-b3-shlib-"));
    tempDirs.push(base);
    const store = new ProjectStore(path.join(base, "ws"));
    openStores.push(store);
    const lib = new SharedAssetLibrary(store);

    const demo = store.openDemoProject();
    const scene = demo.assets.find((a) => a.kind === "scene")!;
    const lighting = "左前上方阴天窗边柔光，中性略冷日光，对焦锁人物眼睛";
    store.updateAsset({ projectId: demo.project.id, assetId: scene.id, lightingNotes: lighting });

    const pngPath = path.join(demo.dirPath, "assets", "scene_ref.png");
    mkdirSync(path.dirname(pngPath), { recursive: true });
    writeFileSync(
      pngPath,
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
    );
    store.importAssetImageFromPath({ projectId: demo.project.id, assetId: scene.id, sourceFilePath: pngPath });

    const saved = lib.saveFromProject({ projectId: demo.project.id, assetId: scene.id });
    expect(saved.item.lightingNotes).toBe(lighting);

    // Re-importing into the SAME project must update in-place rather than creating a duplicate scene card
    const countBefore = store.openProject(demo.project.id).assets.filter((a) => a.kind === "scene" && a.name === scene.name).length;
    const reimported = lib.importIntoProject({ projectId: demo.project.id, sharedAssetId: saved.item.id });
    const matchingAfter = reimported.workspace.assets.filter((a) => a.kind === "scene" && a.name === scene.name);
    expect(matchingAfter).toHaveLength(countBefore);
    expect(reimported.assetId).toBe(scene.id);
    expect(matchingAfter[0]!.lightingNotes).toBe(lighting);

    // Importing into a brand-new sequel project preserves lightingNotes cleanly
    const sequel = store.createProject({ name: "续集测试", aspectRatio: "16:9" });
    const importedSequel = lib.importIntoProject({ projectId: sequel.project.id, sharedAssetId: saved.item.id });
    const sequelScene = importedSequel.workspace.assets.find((a) => a.id === importedSequel.assetId)!;
    expect(sequelScene.lightingNotes).toBe(lighting);
    expect(sequelScene.lockedRef).toBe(true);
  });

  it("B4: stripShotOrdinalPrefix prevents double 镜 XX · prefixes in shot dropdown labels", () => {
    expect(stripShotOrdinalPrefix("镜 01 · 雨后书店外景")).toBe("雨后书店外景");
    expect(stripShotOrdinalPrefix("镜03·推门铜铃轻响")).toBe("推门铜铃轻响");
    expect(stripShotOrdinalPrefix("自定义标题")).toBe("自定义标题");
  });

  it("B5: BatchJobScheduler exposes accurate pendingShotsCount even when no provider is configured", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-b5-batch-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    openStores.push(projects);
    openGlobals.push(globalConfig);
    const oauth = new OAuthManager(globalConfig, async () => undefined);
    const queue = new GenerationJobQueue(projects, globalConfig, oauth);
    const scheduler = new BatchJobScheduler(projects, queue);

    const demo = projects.openDemoProject();
    const epId = demo.episodes[0]!.id;
    const epShots = demo.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex);

    const png = path.join(base, "frame.png");
    writeFileSync(
      png,
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
    );
    // Make 2 of 3 shots ready; leave 1 shot as SVG placeholder with NO provider configured
    projects.importShotTakeFromPath({ projectId: demo.project.id, shotId: epShots[0]!.id, kind: "image", sourceFilePath: png });
    projects.importShotTakeFromPath({ projectId: demo.project.id, shotId: epShots[1]!.id, kind: "image", sourceFilePath: png });

    const plan = scheduler.prepareBatchPlan({ projectId: demo.project.id, episodeId: epId, mode: "image" });
    expect(plan.totalShotsInEpisode).toBe(3);
    expect(plan.skippedReadyCount).toBe(2);
    expect(plan.pendingShotsCount).toBe(1);
    expect(plan.plans).toHaveLength(0);
    expect(plan.canRun).toBe(false);
    expect(plan.blockingReason).toBeTruthy();
  });

  it("B6: HttpBaseUrlSchema and SaveProviderConfigInputSchema reject non-HTTP(S) schemes", () => {
    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "ftp://files.example.com/v1",
      "not-a-url",
    ]) {
      expect(HttpBaseUrlSchema.safeParse(bad).success).toBe(false);
      expect(
        SaveProviderConfigInputSchema.safeParse({
          name: "Bad",
          protocol: "openai-chat",
          baseUrl: bad,
          models: ["gpt-4.1"],
        }).success,
      ).toBe(false);
    }

    for (const good of [
      "https://api.openai.com/v1",
      "http://127.0.0.1:8188",
      "https://generativelanguage.googleapis.com",
    ]) {
      expect(HttpBaseUrlSchema.safeParse(good).success).toBe(true);
    }
  });
});
