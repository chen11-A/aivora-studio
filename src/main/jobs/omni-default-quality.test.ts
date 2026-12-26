import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { GEMINI_OFFICIAL_BASE_URL, GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";
import { OAuthManager } from "../auth/auth-manager";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { BatchJobScheduler } from "./batch-scheduler";
import { GenerationJobQueue } from "./job-queue";

it("keeps Omni previews and batch quotes on the same tier across project reopen and explicit changes", () => {
  const root = mkdtempSync(join(tmpdir(), "aivora-omni-quality-"));
  const projects = new ProjectStore(join(root, "projects"));
  const config = new GlobalConfigStore(join(root, "config"), {
    isAvailable: () => true, encryptToBase64: () => "mock", decryptFromBase64: () => "test-only",
  });
  let requests = 0;
  try {
    const ws = projects.createProject({ name: "书店", aspectRatio: "9:16" });
    const projectId = ws.project.id;
    const a = ws.shots[0]!;
    const b = projects.createShot({ projectId, episodeId: a.episodeId, sceneId: a.sceneId });
    const target = { projectId, shotId: a!.id };
    const provider = config.saveProvider({ name: "video", protocol: "gemini-official", purpose: "video-only",
      baseUrl: GEMINI_OFFICIAL_BASE_URL, apiKey: "offline", models: [GEMINI_OMNI_VIDEO_MODEL], enabled: true });
    const route = { source: "provider" as const, sourceId: provider.id, modelId: GEMINI_OMNI_VIDEO_MODEL };
    expect(config.getProviderCredentials(provider.id)).toBeNull();
    expect(() => config.updateRouting({ video: route, image: null, tts: null, script: null })).toThrow(/目录/);
    const catalog = config.getProviderCredentials(provider.id, "catalog")!;
    expect(config.saveProviderModelsIfUnchanged(catalog, provider.models)).toBe(true);
    config.updateRouting({ video: route, image: null, tts: null, script: null });
    expect(config.getProviderCredentials(provider.id)).toBeNull();
    expect(config.getSnapshot().routing.video).toEqual(route);
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined),
      async () => { requests++; throw new Error("offline only"); });
    const scheduler = new BatchJobScheduler(projects, queue);
    projects.updateShot({ ...target, durationSec: 4, videoPlanMode: "paid_video" });
    projects.updateShot({ projectId, shotId: b!.id, durationSec: 4, videoPlanMode: "paid_video",
      modelOverride: { draftQuality: false } });
    const single = (qualityTier?: "draft" | "final") => queue.preparePlan({ ...target, kind: "video", qualityTier });
    const batch = (qualityTier?: "draft" | "final") => scheduler.prepareBatchPlan({
      projectId, episodeId: a!.episodeId, mode: "video", shotIds: [a!.id, b!.id], qualityTier,
    }).plans;
    expect(single().lockedInput.qualityTier).toBe("draft");
    expect(single("final").lockedInput.qualityTier).toBe("final");
    projects.closeAll();
    expect(single().upstreamDurationNote).toMatch(/0\.10.*360p/);
    const plans = batch();
    expect(plans.map(p => p.lockedInput.qualityTier)).toEqual(["draft", "final"]);
    expect(plans[0]!.upstreamDurationNote).toMatch(/0\.10.*360p/);
    expect(plans[1]!.upstreamDurationNote).toMatch(/0\.28.*720p/);
    expect(batch("draft").map(p => p.qualityTier)).toEqual(["draft", "draft"]);
    expect(batch("final").map(p => p.qualityTier)).toEqual(["final", "final"]);
    projects.updateShot({ ...target, modelOverride: { draftQuality: false } });
    projects.closeAll();
    expect(single().upstreamDurationNote).toMatch(/0\.28.*720p/);
    expect(single("draft").lockedInput.qualityTier).toBe("draft");
    expect(single().lockedInput.qualityTier).toBe("final");
    expect(requests).toBe(0);
  } finally {
    projects.closeAll();
    config.close();
    rmSync(root, { recursive: true, force: true });
  }
});
