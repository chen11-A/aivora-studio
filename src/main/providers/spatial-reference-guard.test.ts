import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { autoInferShotBlocking, computeSpatialBlockingDigest } from "../../shared/spatial-auto-blocking";
import { OAuthManager } from "../auth/auth-manager";
import { GenerationJobQueue } from "../jobs/job-queue";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import {
  createSpatialReferenceGuardExtension,
  spatialBakeContextDigest,
  staleSpatialReferenceReason,
} from "./spatial-reference-guard";

const tempDirs: string[] = [];

const mockVault = {
  isAvailable: () => true,
  encryptToBase64: (plain: string) => Buffer.from(plain, "utf8").toString("base64"),
  decryptFromBase64: (b64: string) => Buffer.from(b64, "base64").toString("utf8"),
};

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Spatial Reference Guard & PlanExtension", () => {
  it("blocks stale spatial guide/video before build and detects post-confirm spatial drift", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-spatial-guard-"));
    tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "ws"));
    const config = new GlobalConfigStore(path.join(root, "cfg"), mockVault);

    try {
      const ws = projects.createProject({ name: "空间守卫", aspectRatio: "16:9" });
      const shot = ws.shots[0]!;
      mkdirSync(path.join(ws.dirPath, "assets"), { recursive: true });
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=",
        "base64",
      );
      writeFileSync(path.join(ws.dirPath, "assets", "guide.png"), pngBytes);

      const base = {
        ...autoInferShotBlocking({ workspace: ws, shot }),
        renderPass: "backdrop_composite" as const,
        bakedFirstFramePath: "assets/guide.png",
        bakedRefVideoPath: null,
        bakedLastFramePath: null,
      };
      const fresh = {
        bakedContextDigest: spatialBakeContextDigest(ws, shot, base),
        ...base,
        bakedDigest: computeSpatialBlockingDigest(base),
      };
      projects.updateShot({ projectId: ws.project.id, shotId: shot.id, spatialBlocking: fresh });

      const provider = config.saveProvider({
        name: "mock",
        protocol: "openai-image",
        baseUrl: "https://example.test/v1",
        apiKey: "key",
        models: ["gpt-image-1"],
        enabled: true,
      });
      config.updateRouting({
        image: { source: "provider", sourceId: provider.id, modelId: "gpt-image-1" },
        video: null,
        tts: null,
        script: null,
      });

      const ext = createSpatialReferenceGuardExtension();
      expect(ext.id).toBe("spatial-reference-guard");
      const queue = new GenerationJobQueue(
        projects,
        config,
        new OAuthManager(config, async () => undefined),
        async () => {
          throw new Error("no network");
        },
      );

      projects.updateShot({ projectId: ws.project.id, shotId: shot.id,
        spatialBlocking: { ...fresh, bakedContextDigest: undefined } });
      expect(queue.preparePlan({ projectId: ws.project.id, shotId: shot.id, kind: "image" },
        undefined, [ext]).blockingReason).toContain("来源待核");
      projects.updateShot({ projectId: ws.project.id, shotId: shot.id, spatialBlocking: fresh });
      projects.closeAll();
      expect(projects.openProject(ws.project.id).shots.find(s => s.id === shot.id)
        ?.spatialBlocking?.bakedContextDigest).toBe(fresh.bakedContextDigest);
      const freshPlan = queue.preparePlan(
        { projectId: ws.project.id, shotId: shot.id, kind: "image" },
        undefined,
        [ext],
      );
      expect(freshPlan.canRun, freshPlan.blockingReason ?? "").toBe(true);
      expect(queue.detectPlanDrift(freshPlan, [ext]).drifted).toBe(false);

      // Mutate camera FOV without re-baking -> drift & stale plan block
      const changed = {
        ...fresh,
        cameraStart: { ...fresh.cameraStart, fovDeg: fresh.cameraStart.fovDeg + 5 },
      };
      projects.updateShot({ projectId: ws.project.id, shotId: shot.id, spatialBlocking: changed });

      const drift = queue.detectPlanDrift(freshPlan, [ext]);
      expect(drift.drifted).toBe(true);
      expect(drift.reasons).toContain("空间机位烘焙参考已过期");

      const stalePlan = queue.preparePlan(
        { projectId: ws.project.id, shotId: shot.id, kind: "image" },
        undefined,
        [ext],
      );
      expect(stalePlan.canRun).toBe(false);
      expect(stalePlan.blockingReason).toMatch(/空间|烘焙/);
    } finally {
      projects.closeAll();
      config.close();
    }
  });

  it("validates [3D预演垫图] first-frame provenance and spatialBakeContextDigest", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-spatial-ctx-"));
    tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "ws"));

    try {
      const ws = projects.createProject({ name: "空间上下文", aspectRatio: "16:9" });
      const shot = ws.shots[0]!;
      const png = path.join(root, "frame.png");
      writeFileSync(
        png,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      projects.importShotTakeFromPath({
        projectId: ws.project.id,
        shotId: shot.id,
        kind: "image",
        sourceFilePath: png,
        providerInfoLabel: "[3D预演垫图] 空间走位合成帧",
      });

      const wsAfterImport = projects.openProject(ws.project.id);
      const importedShot = wsAfterImport.shots.find((s) => s.id === shot.id)!;
      const firstTake = wsAfterImport.takes.find((t) => t.id === importedShot.selectedImageTakeId)!;

      // Marked 3D first frame without spatialBlocking -> blocked
      expect(
        staleSpatialReferenceReason({
          workspace: wsAfterImport,
          shot: importedShot,
          kind: "video",
          isEndFrameImage: false,
          firstFrame: firstTake,
          projectDir: wsAfterImport.dirPath,
        }),
      ).toContain("已解绑的空间预演");

      // With matching bakedFirstFramePath + bakedContextDigest -> clean
      copyFileSync(png, path.join(wsAfterImport.dirPath, "assets", "guide.png"));
      const base = {
        ...autoInferShotBlocking({ workspace: wsAfterImport, shot: importedShot }),
        bakedFirstFramePath: "assets/guide.png",
        bakedRefVideoPath: null,
        bakedLastFramePath: null,
      };
      const digest = spatialBakeContextDigest(wsAfterImport, importedShot, base);
      expect(digest).toMatch(/^[a-f0-9]{64}$/);

      const shotWithValidContext = {
        ...importedShot,
        spatialBlocking: {
          ...base,
          bakedDigest: computeSpatialBlockingDigest(base),
          bakedContextDigest: digest,
        },
      };
      expect(
        staleSpatialReferenceReason({
          workspace: wsAfterImport,
          shot: shotWithValidContext,
          kind: "video",
          isEndFrameImage: false,
          firstFrame: firstTake,
          projectDir: wsAfterImport.dirPath,
        }),
      ).toBeNull();

      // Mismatched bakedContextDigest -> blocked
      const shotWithStaleContext = {
        ...importedShot,
        spatialBlocking: {
          ...base,
          bakedDigest: computeSpatialBlockingDigest(base),
          bakedContextDigest: "0".repeat(64),
        },
      };
      expect(
        staleSpatialReferenceReason({
          workspace: wsAfterImport,
          shot: shotWithStaleContext,
          kind: "video",
          isEndFrameImage: false,
          firstFrame: firstTake,
          projectDir: wsAfterImport.dirPath,
        }),
      ).toContain("场次、世界或参考素材已变化");
    } finally {
      projects.closeAll();
    }
  });
});
