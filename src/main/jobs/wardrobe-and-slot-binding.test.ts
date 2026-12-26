import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { submitGrokVideoTask } from "../providers/grok-video-adapter";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";

const tempDirs: string[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

// Valid distinct 1x1 PNGs & 1x1 JPEG magic-byte fixtures (distinct bytes so CAS doesn't merge prop & scene into one file)
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const TINY_PNG_ALT = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjDAGACCDAv8cI77AAAAAAElFTkSuQmCC",
  "base64",
);
const TINY_JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=",
  "base64",
);

describe("M3 wardrobe locked look variants, [参考图1..N] explicit slot binding, zero plan drift, and Grok real MIME", () => {
  it("injects locked wardrobe variant image while keeping base face traits, prepends [参考图1..N] slot mapping header with zero drift, and falls back when unlocked", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-m3-wardrobe-"));
    tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "projects"));
    const globalConfig = new GlobalConfigStore(path.join(root, "global"), mockVault);
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    try {
      const ws0 = projects.createProject({ name: "衣橱与槽位绑定测试", aspectRatio: "16:9", stylePreset: "电影写实" });
      const projectId = ws0.project.id;
      const projDir = projects.resolveProjectDir(projectId)!;
      mkdirSync(path.join(projDir, "assets"), { recursive: true });

      const baseFaceFile = path.join(root, "base_face.png");
      const rainCoatFile = path.join(root, "rain_coat.jpg");
      const keyPropFile = path.join(root, "brass_key.png");
      const pierSceneFile = path.join(root, "pier_scene.png");
      writeFileSync(baseFaceFile, TINY_PNG);
      writeFileSync(rainCoatFile, TINY_JPEG);
      writeFileSync(keyPropFile, TINY_PNG_ALT);
      writeFileSync(pierSceneFile, TINY_PNG);
      writeFileSync(path.join(projDir, "assets", "rain_coat.jpg"), TINY_JPEG);

      // Configure Seedance multimodal_ref video provider
      const prov = globalConfig.saveProvider({
        name: "火山方舟 Seedance",
        protocol: "seedance-video",
        baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
        apiKey: "sk-test-seedance",
        enabled: true,
        models: ["doubao-seedance-2-0-260128"],
      });
      const catalog = globalConfig.getProviderCredentials(prov.id, "catalog");
      expect(catalog).toBeTruthy();
      expect(globalConfig.saveProviderModelsIfUnchanged(catalog!, prov.models)).toBe(true);
      globalConfig.updateRouting({
        script: null,
        image: null,
        video: {
          source: "provider",
          sourceId: prov.id,
          modelId: "doubao-seedance-2-0-260128",
        },
        tts: null,
      });

      const linWan = projects.createAsset({
        projectId,
        kind: "character",
        name: "林晚",
        description: "24岁女渡工，鹅蛋脸，眉尾细痣",
      });
      projects.importAssetImageFromPath({ projectId, assetId: linWan.id, sourceFilePath: baseFaceFile });
      projects.toggleAssetLock(projectId, linWan.id);
      projects.updateAsset({
        projectId,
        assetId: linWan.id,
        variants: [
          {
            id: "var_rain",
            label: "雨夜蓑衣",
            description: "披深褐色蓑衣戴竹斗笠，发梢雨水",
            mediaPath: "assets/rain_coat.jpg",
            mediaSha256: null,
            locked: true,
            baseLookDerived: true,
          },
        ],
      });

      const brassKey = projects.createAsset({
        projectId,
        kind: "prop",
        name: "黄铜钥匙",
        description: "斑驳古旧船舱钥匙",
      });
      projects.importAssetImageFromPath({ projectId, assetId: brassKey.id, sourceFilePath: keyPropFile });
      projects.toggleAssetLock(projectId, brassKey.id);

      const pier = projects.createAsset({
        projectId,
        kind: "scene",
        name: "露天码头",
        description: "青石板湿滑渡口，木桩挂风灯",
      });
      projects.importAssetImageFromPath({ projectId, assetId: pier.id, sourceFilePath: pierSceneFile });
      projects.toggleAssetLock(projectId, pier.id);

      const ws1 = projects.openProject(projectId);
      const scene = ws1.scenes[0]!;
      const shot = ws1.shots[0]!;
      projects.withProjectDb(projectId, (db) => {
        db.run(`UPDATE scenes SET location_asset_id = ? WHERE id = ?`, pier.id, scene.id);
      });
      projects.updateShot({
        projectId,
        shotId: shot.id,
        videoGenMode: "multimodal_ref",
        characterAssetIds: [linWan.id],
        propAssetIds: [brassKey.id],
        assetVariantMap: { [linWan.id]: "var_rain" },
        visualPrompt: "林晚接过黄铜钥匙走向码头栈桥",
      });

      let capturedSeedanceBody: Record<string, unknown> | null = null;
      const mockFetch: typeof fetch = async (url, init) => {
        const u = String(url);
        if (init?.method === "POST" && u.includes("/contents/generations/tasks")) {
          capturedSeedanceBody = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
          return new Response(JSON.stringify({ id: "task_wardrobe_1" }), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };

      const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 10, 2);
      const plan = queue.preparePlan({ projectId, shotId: shot.id, kind: "video" });
      expect(plan.canRun).toBe(true);

      // 1. Verify explicit [参考图1..N] slot mapping header + base facial traits + wardrobe variant
      expect(plan.promptPreview).toContain("【多图参考绑定】");
      expect(plan.promptPreview).toContain("参考图1=角色「林晚（雨夜蓑衣）」");
      expect(plan.promptPreview).toContain("参考图2=场景「露天码头」");
      expect(plan.promptPreview).toContain("参考图3=道具「黄铜钥匙」");
      expect(plan.promptPreview).toContain("24岁女渡工，鹅蛋脸，眉尾细痣");
      expect(plan.promptPreview).toContain("雨夜蓑衣");
      expect(plan.promptPreview).toContain("严格保持基准面部五官不变");

      // 2. Verify locked wardrobe JPEG image (NOT base PNG) was selected for slot 1
      expect(plan.lockedInput.referenceItems?.[0]).toMatchObject({
        role: "character",
        label: "林晚（雨夜蓑衣）",
        mediaPath: "assets/rain_coat.jpg",
        mime: "image/jpeg",
        slotIndex: 1,
      });

      // 3. Verify zero phantom drift between plan-builder and plan-drift!
      expect(queue.detectPlanDrift(plan)).toEqual({ drifted: false, reasons: [] });

      // 4. Unlock wardrobe variant image -> seamlessly falls back to base locked portrait while keeping wardrobe text
      projects.updateAsset({
        projectId,
        assetId: linWan.id,
        variants: [
          {
            id: "var_rain",
            label: "雨夜蓑衣",
            description: "披深褐色蓑衣戴竹斗笠，发梢雨水",
            mediaPath: "assets/rain_coat.jpg",
            mediaSha256: null,
            locked: false,
            baseLookDerived: true,
          },
        ],
      });
      const fallbackPlan = queue.preparePlan({ projectId, shotId: shot.id, kind: "video" });
      expect(fallbackPlan.lockedInput.referenceItems?.[0]?.mime).toBe("image/png");
      expect(fallbackPlan.promptPreview).toContain("雨夜蓑衣");
      void capturedSeedanceBody;
    } finally {
      projects.closeAll();
      globalConfig.close();
    }
  });

  it("sends real detected JPEG/WebP MIME in submitGrokVideoTask Data URL instead of hardcoded image/png", async () => {
    let postedBody: Record<string, unknown> | null = null;
    const mockFetch: typeof fetch = async (_url, init) => {
      postedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({ request_id: "grok_123" }), { status: 200 });
    };

    await submitGrokVideoTask(
      {
        baseUrl: "https://api.x.ai/v1",
        accessToken: "tok_test",
        modelId: "grok-imagine-video",
        prompt: "雨夜码头",
        durationSec: 5.4,
        aspectRatio: "16:9",
        imageBase64: TINY_JPEG.toString("base64"),
        imageMime: "image/jpeg",
      },
      mockFetch,
    );

    expect(postedBody).toBeTruthy();
    expect(postedBody!.duration).toBe(6);
    expect((postedBody!.image as { url: string }).url.startsWith("data:image/jpeg;base64,")).toBe(true);
  });
});
