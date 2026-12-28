import { videoRequestKey } from "../jobs/video-repeat-review";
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
      expect(config.saveProviderModelsIfUnchanged(
        config.getProviderCredentials(provider.id, "catalog")!, provider.models,
      )).toBe(true);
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

  it("validates [3D预演垫图] first-frame provenance and spatialBakeContextDigest", async () => {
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
        renderPass: "backdrop_composite" as const,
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
      const checkFirst = (take: typeof firstTake, spatialBlocking: NonNullable<typeof importedShot.spatialBlocking> = shotWithValidContext.spatialBlocking) =>
        staleSpatialReferenceReason({
          workspace: wsAfterImport, shot: { ...importedShot, spatialBlocking },
          kind: "video", isEndFrameImage: false, firstFrame: take, projectDir: wsAfterImport.dirPath,
        });
      expect(checkFirst(firstTake)).toContain("构图试验");
      const trial = { ...firstTake, providerInfo: "[3D预演垫图] 仅构图试验" };
      const approved = { ...shotWithValidContext.spatialBlocking,
        compositionTrialSha256: firstTake.mediaSha256 };
      expect(checkFirst(trial)).toContain("构图试验");
      expect(checkFirst(trial, approved)).toBeNull();
      expect(checkFirst({ ...trial, providerInfo: "导入" }, approved)).toContain("构图试验");
      expect(checkFirst({ ...trial, providerInfo: "导入", mediaSha256: "f".repeat(64) })).toBeNull();
      expect(checkFirst(trial, { ...approved, compositionTrialSha256: "0".repeat(64) })).toBeTruthy();

      const config = new GlobalConfigStore(path.join(root, "cfg"), mockVault);
      try {
        const modelId = "gemini-omni-1.1-flash";
        const provider = config.saveProvider({
          name: "offline", protocol: "gemini-official", baseUrl: "https://example.invalid",
          apiKey: "dummy", models: [modelId], enabled: true,
        });
        expect(config.saveProviderModelsIfUnchanged(
          config.getProviderCredentials(provider.id, "catalog")!, provider.models,
        )).toBe(true);
        config.updateRouting({
          video: { source: "provider", sourceId: provider.id, modelId },
          image: null, script: null, tts: null,
        });
        let calls = 0;
        const queue = new GenerationJobQueue(projects, config,
          new OAuthManager(config, async () => undefined), async () => { calls++; throw Error("offline"); });
        const ext = createSpatialReferenceGuardExtension();
        const ids = { projectId: ws.project.id, shotId: shot.id };
        const plan = () => queue.preparePlan({ ...ids, kind: "video" }, undefined, [ext]);
        projects.updateShot({ ...ids, visualPrompt: "林晚站在桌后等待。", videoGenMode: "multimodal_ref",
          spatialBlocking: shotWithValidContext.spatialBlocking });
        expect(plan().blockingReason).toContain("构图试验");
        projects.withProjectDb(ws.project.id, db => db.run("UPDATE takes SET provider_info=? WHERE id=?", trial.providerInfo, firstTake.id));
        projects.updateShot({ ...ids, spatialBlocking: approved });
        projects.closeAll();
        const locked = plan();
        expect(locked.canRun, locked.blockingReason ?? "").toBe(true);
        expect(locked.lockedInput.finalPrompt).toContain("仅构图试验");
        expect(locked.lockedInput.finalPrompt).not.toMatch(/保持首帧角色五官|多参考资产一致性/);
        expect(queue.detectPlanDrift(locked, [ext]).drifted).toBe(false);
        projects.withProjectDb(ws.project.id, db => db.run(
          "INSERT INTO jobs(id,project_id,shot_id,kind,status,idempotency_key,input_sha256,provider_snapshot,created_at,updated_at) VALUES(?,?,?,'video','succeeded',?,?,?,?,?)",
          "prior-video", ids.projectId, ids.shotId, "previous-order", locked.inputSha256,
          locked.providerSnapshotJson, "2026-01-01", "2026-01-01"));
        const repeat = plan();
        expect(repeat.priorSucceededJobId).toBe("prior-video");
        expect(repeat.providerSnapshotJson).toBe(locked.providerSnapshotJson);
        expect(repeat.inputSha256).toBe(locked.inputSha256);
        await expect(queue.confirmAndRun(locked)).rejects.toThrow(/成功记录/);
        await expect(queue.confirmAndRun(repeat)).rejects.toThrow(/成功记录/);
        await expect(queue.confirmAndRun({ ...repeat, regenerateForJobId: "prior-video" })).rejects.toThrow(/已过期/);
        await expect(queue.confirmAndRun({ ...plan(), regenerateForJobId: "wrong" })).rejects.toThrow(/成功记录/);
        const equivalent = structuredClone(locked);
        equivalent.lockedInput.performanceSheetDigest = "different-local-stamp";
        const key = videoRequestKey(equivalent);
        expect(key).toBe(videoRequestKey(locked));
        equivalent.lockedInput.finalPrompt += "改变节拍";
        expect(videoRequestKey(equivalent)).not.toBe(key);
        const status = (value: string) => projects.withProjectDb(ids.projectId, db => db.run(
          "UPDATE jobs SET status=?, input_sha256=?, provider_snapshot=? WHERE id=?",
          value, "old-signature", JSON.stringify({ ...JSON.parse(locked.providerSnapshotJson), videoRequestKey: key }), "prior-video"));
        status("failed");
        expect(plan().canRun).toBe(true);
        expect(plan().priorSucceededJobId).toBeUndefined();
        for (const state of ["running", "unknown"]) {
          status("succeeded");
          const pendingApproval = plan();
          expect(pendingApproval.priorSucceededJobId).toBe("prior-video");
          status(state);
          expect(plan().canRun).toBe(false);
          await expect(queue.confirmAndRun({ ...pendingApproval, regenerateForJobId: "prior-video" })).rejects.toThrow(/查单/);
        }
        expect(calls).toBe(0);
        projects.withProjectDb(ids.projectId, db => expect(db.all("SELECT * FROM budget_ledger")).toHaveLength(0));
        status("succeeded");
        projects.closeAll();
        const renewed = plan();
        expect(renewed.priorSucceededJobId).toBe("prior-video");
        const unconsumed = plan();
        expect(queue.detectPlanDrift(unconsumed, [ext]).drifted).toBe(false);
        const approvedRepeat = { ...renewed, regenerateForJobId: "prior-video" };
        await queue.confirmAndRun(approvedRepeat);
        expect(calls).toBe(1);
        expect(plan().canRun).toBe(false); // simulated transport failure -> unknown
        await expect(queue.confirmAndRun(approvedRepeat)).rejects.toThrow();
        expect(calls).toBe(1);
        projects.updateShot({ ...ids, spatialBlocking: shotWithValidContext.spatialBlocking });
        expect(queue.detectPlanDrift(unconsumed, [ext]).drifted).toBe(true);
      } finally {
        config.close();
      }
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

  it("wires 3D bakedLastFramePath into end_frame repaint after locked first frame and guards stale cameraEnd", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-spatial-end-"));
    tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "ws"));
    const config = new GlobalConfigStore(path.join(root, "cfg"), mockVault);

    try {
      const ws = projects.createProject({ name: "双关键帧3D闭环", aspectRatio: "16:9" });
      const shot = ws.shots[0]!;
      mkdirSync(path.join(ws.dirPath, "assets"), { recursive: true });
      const realFirstPngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const guidePngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/rrsAAAAASUVORK5CYII=",
        "base64",
      );
      const firstSrc = path.join(root, "real-first.png");
      writeFileSync(firstSrc, realFirstPngBytes);
      writeFileSync(path.join(ws.dirPath, "assets", "guide-first.png"), guidePngBytes);
      writeFileSync(path.join(ws.dirPath, "assets", "guide-last.png"), guidePngBytes);

      projects.importShotTakeFromPath({
        projectId: ws.project.id,
        shotId: shot.id,
        kind: "image",
        sourceFilePath: firstSrc,
        providerInfoLabel: "真实重绘首帧",
      });

      const wsFresh = projects.openProject(ws.project.id);
      const shotFresh = wsFresh.shots.find((s) => s.id === shot.id)!;
      const base = {
        ...autoInferShotBlocking({ workspace: wsFresh, shot: shotFresh }),
        renderPass: "backdrop_composite" as const,
        bakedFirstFramePath: "assets/guide-first.png",
        bakedLastFramePath: "assets/guide-last.png",
        bakedRefVideoPath: null,
      };
      const fresh = {
        ...base,
        bakedDigest: computeSpatialBlockingDigest(base),
        bakedContextDigest: spatialBakeContextDigest(wsFresh, shotFresh, base),
      };
      projects.updateShot({ projectId: ws.project.id, shotId: shot.id, spatialBlocking: fresh });

      const provider = config.saveProvider({
        name: "mock-img",
        protocol: "gemini-official",
        baseUrl: "https://example.test",
        apiKey: "key",
        models: ["gemini-2.5-flash-image"],
        enabled: true,
      });
      expect(
        config.saveProviderModelsIfUnchanged(
          config.getProviderCredentials(provider.id, "catalog")!,
          provider.models,
        ),
      ).toBe(true);
      config.updateRouting({
        image: { source: "provider", sourceId: provider.id, modelId: "gemini-2.5-flash-image" },
        video: null,
        tts: null,
        script: null,
      });

      const ext = createSpatialReferenceGuardExtension();
      const queue = new GenerationJobQueue(
        projects,
        config,
        new OAuthManager(config, async () => undefined),
        async () => {
          throw new Error("no network");
        },
      );

      const endPlan = queue.preparePlan(
        { projectId: ws.project.id, shotId: shot.id, kind: "image", targetRole: "end_frame" },
        undefined,
        [ext],
      );
      expect(endPlan.canRun, endPlan.blockingReason ?? "").toBe(true);
      expect(endPlan.lockedInput.finalPrompt).toContain("3D尾帧构图参考约束");
      expect(endPlan.visualInputs?.spatial?.image).toBe(true);
      const images = endPlan.visualInputs?.images ?? [];
      const labels = images.map((item) => item.label);
      expect(labels).toContain("3D空间尾帧构图参考");
      // Locked real first frame must remain before the 3D spatial end-frame composition guide
      const firstIdx = images.findIndex((i) => i.role === "first_frame");
      const spatialEndIdx = labels.indexOf("3D空间尾帧构图参考");
      expect(firstIdx).toBeGreaterThanOrEqual(0);
      expect(spatialEndIdx).toBeGreaterThan(firstIdx);
      expect(queue.detectPlanDrift(endPlan, [ext]).drifted).toBe(false);

      // Mutate cameraEnd without re-baking -> drift & block on end_frame plan
      projects.updateShot({
        projectId: ws.project.id,
        shotId: shot.id,
        spatialBlocking: {
          ...fresh,
          cameraEnd: { ...fresh.cameraEnd, fovDeg: fresh.cameraEnd.fovDeg + 6 },
        },
      });
      const drift = queue.detectPlanDrift(endPlan, [ext]);
      expect(drift.drifted).toBe(true);
      expect(drift.reasons).toContain("空间机位烘焙参考已过期");
      const staleEndPlan = queue.preparePlan(
        { projectId: ws.project.id, shotId: shot.id, kind: "image", targetRole: "end_frame" },
        undefined,
        [ext],
      );
      expect(staleEndPlan.canRun).toBe(false);
      expect(staleEndPlan.blockingReason).toMatch(/空间|烘焙/);
    } finally {
      projects.closeAll();
      config.close();
    }
  });
});
