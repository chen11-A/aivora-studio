import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import {
  recordTakeVisualSpecProvenance,
  saveVisualSpecVersion,
} from "../storage/visual-spec-store";
import { GenerationJobQueue } from "./job-queue";
import { getEffectiveVisualSpecDigest } from "./v33-story-extensions";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function createQueueHarness() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v33-vspec-plan-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  const globalConfig = new GlobalConfigStore(path.join(root, "cfg"), {
    isAvailable: () => true,
    encryptToBase64: (plain: string) => Buffer.from(plain).toString("base64"),
    decryptFromBase64: (encoded: string) => Buffer.from(encoded, "base64").toString(),
  });
  const provider = globalConfig.saveProvider({
    name: "LocalMockImage",
    protocol: "openai-image",
    baseUrl: "https://mock.invalid/v1",
    apiKey: "fake-key-for-unit-test",
    models: ["gpt-image-1"],
    enabled: true,
  });
  const catalog = globalConfig.getProviderCredentials(provider.id, "catalog");
  expect(catalog).toBeTruthy();
  expect(globalConfig.saveProviderModelsIfUnchanged(catalog!, provider.models)).toBe(true);
  globalConfig.updateRouting({
    script: null,
    image: { source: "provider", sourceId: provider.id, modelId: "gpt-image-1" },
    video: null,
    tts: null,
  });
  const oauth = new OAuthManager(globalConfig, async () => undefined);
  const queue = new GenerationJobQueue(projects, globalConfig, oauth);
  cleanups.push(() => {
    projects.closeAll();
    globalConfig.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { projects, queue };
}

describe("R51 visual spec PlanExtension integration in GenerationJobQueue", () => {
  it("attaches effective visual spec digest to inputSha256 and non-blocking notice without triggering drift or blocking existing takes", () => {
    const { projects, queue } = createQueueHarness();
    const ws = projects.createProject({ name: "规范计划测试", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const shot = ws.shots[0]!;
    const take = ws.takes[0]!;

    // Baseline plan before any visual spec exists
    const planNoSpec = queue.preparePlan({ projectId, shotId: shot.id, kind: "image" });
    expect(planNoSpec.canRun).toBe(true);
    expect(planNoSpec.blockingReason).toBeNull();

    // Add project + scene visual spec
    projects.withProjectDb(projectId, (db) => {
      saveVisualSpecVersion(db, {
        projectId,
        scope: "project",
        scopeId: projectId,
        expectedRevision: 0,
        content: { palette: "暗青电影调", lighting: "月光侧逆光" },
        reason: "初版",
      });
      saveVisualSpecVersion(db, {
        projectId,
        scope: "scene",
        scopeId: shot.sceneId,
        expectedRevision: 0,
        content: { lighting: "台灯暖黄" },
        reason: "室内场覆写",
      });
    });

    const freshWs = projects.openProject(projectId);
    const digestV1 = getEffectiveVisualSpecDigest(freshWs, shot.id, { projects });
    const planV1 = queue.preparePlan({ projectId, shotId: shot.id, kind: "image" });

    // Never blocks, changes inputSha256 via extraInputHashParts, exposes matching digest in notice
    expect(planV1.canRun).toBe(true);
    expect(planV1.blockingReason).toBeNull();
    expect(planV1.inputSha256).not.toBe(planNoSpec.inputSha256);
    expect(planV1.modelPolicyNotice).toContain(digestV1.slice(0, 12));
    // Must not falsely trigger prompt drift!
    expect(queue.detectPlanDrift(planV1).drifted).toBe(false);

    // Stamp existing take with v1 provenance, then update project spec to v2
    projects.withProjectDb(projectId, (db) => {
      recordTakeVisualSpecProvenance(db, {
        takeId: take.id,
        projectId,
        shotId: shot.id,
        effectiveSpecDigest: digestV1,
      });
      saveVisualSpecVersion(db, {
        projectId,
        scope: "project",
        scopeId: projectId,
        expectedRevision: 1,
        content: { palette: "琥珀暖金", lighting: "月光侧逆光" },
        reason: "改色调",
      });
    });

    const wsV2 = projects.openProject(projectId);
    const digestV2 = getEffectiveVisualSpecDigest(wsV2, shot.id, { projects });
    expect(digestV2).not.toBe(digestV1);

    const planV2 = queue.preparePlan({ projectId, shotId: shot.id, kind: "image" });
    expect(planV2.canRun).toBe(true);
    expect(planV2.blockingReason).toBeNull();
    expect(planV2.inputSha256).not.toBe(planV1.inputSha256);
    // Mentions both current digest AND advisory notice about prior take provenance
    expect(planV2.modelPolicyNotice).toContain(digestV2.slice(0, 12));
    expect(planV2.modelPolicyNotice).toContain("视觉规范已更新");
  });
});
