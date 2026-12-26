import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import {
  acknowledgeStoryFactException,
  previewStoryFactBinding,
  saveStoryFactBinding,
} from "../storage/story-fact-bindings";
import { appendStoryFact } from "../storage/story-facts";
import { GenerationJobQueue } from "./job-queue";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function createHarness() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v33-story-plan-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  const globalConfig = new GlobalConfigStore(path.join(root, "cfg"), {
    isAvailable: () => true,
    encryptToBase64: (plain: string) => Buffer.from(plain).toString("base64"),
    decryptFromBase64: (encoded: string) => Buffer.from(encoded, "base64").toString(),
  });
  const imgProvider = globalConfig.saveProvider({
    name: "LocalMockImg",
    protocol: "openai-image",
    baseUrl: "https://mock.invalid/v1",
    apiKey: "fake-img-key",
    models: ["gpt-image-1"],
    enabled: true,
  });
  const ttsProvider = globalConfig.saveProvider({
    name: "LocalMockTts",
    protocol: "openai-tts",
    baseUrl: "https://mock.invalid/v1",
    apiKey: "fake-tts-key",
    models: ["gpt-4o-mini-tts"],
    enabled: true,
  });
  for (const saved of [imgProvider, ttsProvider]) {
    const catalog = globalConfig.getProviderCredentials(saved.id, "catalog");
    expect(catalog).toBeTruthy();
    expect(globalConfig.saveProviderModelsIfUnchanged(catalog!, saved.models)).toBe(true);
  }
  globalConfig.updateRouting({
    script: null,
    image: { source: "provider", sourceId: imgProvider.id, modelId: "gpt-image-1" },
    video: null,
    tts: { source: "provider", sourceId: ttsProvider.id, modelId: "gpt-4o-mini-tts" },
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

describe("R53 story facts PlanExtension — non-blocking notices & author-acknowledged exceptions", () => {
  it("emits non-blocking notices for prop holder and character dialogue knowledge conflicts, and suppresses notice after author acknowledgement", () => {
    const { projects, queue } = createHarness();
    const ws = projects.createProject({ name: "事实计划提示测试", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const ep1 = ws.episodes[0]!;
    const shot = ws.shots[0]!;

    const lin = projects.createAsset({ projectId, kind: "character", name: "林晚", voiceId: "nova" });
    const zhou = projects.createAsset({ projectId, kind: "character", name: "周明", voiceId: "alloy" });
    const seal = projects.createAsset({ projectId, kind: "prop", name: "玉玺" });

    // Order 10: 林晚 holds 玉玺 (right hand)
    appendStoryFact(projects, {
      projectId,
      branch: "主线",
      storyOrder: 10,
      event: {
        kind: "possession",
        object: seal.id,
        holder: lin.id,
        hand: "right",
        sourceEpisodeId: ep1.id,
        evidence: "林晚右手收起玉玺",
      },
    });
    // Order 20: lie to 周明 about "密道在祠堂" — Zhou does NOT know the truth!
    appendStoryFact(projects, {
      projectId,
      branch: "主线",
      storyOrder: 20,
      event: {
        kind: "lie",
        subject: "密道在祠堂",
        fromHolder: "管家",
        knowers: [zhou.id],
        sourceEpisodeId: ep1.id,
        evidence: "管家骗周明说密道在祠堂",
      },
    });

    // Shot contradicts BOTH prop holder (says 周明 holds 玉玺) AND character dialogue knowledge (周明 talks about 密道在祠堂)
    projects.updateShot({
      projectId,
      shotId: shot.id,
      speaker: zhou.name,
      speakerAssetId: zhou.id,
      speakerStatus: "confirmed",
      dialogue: "我知道密道在祠堂后面！",
      propAssetIds: [seal.id],
      characterAssetIds: [zhou.id],
      continuityPlan: {
        continuityIn: {
          propHolders: [{ propName: "玉玺", holder: "周明", hand: "left" }],
        },
      },
    });

    const preview = previewStoryFactBinding(projects, {
      projectId,
      shotId: shot.id,
      branch: "主线",
      beforeOrder: 30,
    });
    expect(preview.status).toBe("notice");
    expect(preview.conflicts).toHaveLength(2);
    expect(preview.conflicts.map((c) => c.kind).sort()).toEqual([
      "character_knowledge",
      "prop_holder",
    ]);

    saveStoryFactBinding(projects, {
      projectId,
      shotId: shot.id,
      branch: "主线",
      beforeOrder: 30,
      expectedDigest: preview.snapshotDigest,
    });

    // Image plan: emits notice for BOTH conflicts, NEVER blocks!
    const imagePlan = queue.preparePlan({ projectId, shotId: shot.id, kind: "image" });
    expect(imagePlan.canRun).toBe(true);
    expect(imagePlan.blockingReason).toBeNull();
    expect(imagePlan.modelPolicyNotice).toContain("故事事实提示");
    expect(imagePlan.modelPolicyNotice).toContain("玉玺");
    expect(imagePlan.modelPolicyNotice).toContain("密道在祠堂");
    expect(imagePlan.modelPolicyNotice).toContain("谎言");

    // Speech plan: also emits non-blocking notice!
    const speechPlan = queue.preparePlan({ projectId, shotId: shot.id, kind: "speech" });
    expect(speechPlan.canRun).toBe(true);
    expect(speechPlan.blockingReason).toBeNull();
    expect(speechPlan.modelPolicyNotice).toContain("密道在祠堂");

    // Author acknowledges BOTH conflicts as deliberate narrative exceptions
    for (const conflict of preview.conflicts) {
      acknowledgeStoryFactException(projects, {
        projectId,
        shotId: shot.id,
        conflictKey: conflict.key,
        reason: "剧情刻意反转安排",
      });
    }

    // After author acknowledgement, PlanExtension emits NO conflict notice!
    const planAfterAck = queue.preparePlan({ projectId, shotId: shot.id, kind: "image" });
    expect(planAfterAck.canRun).toBe(true);
    expect(planAfterAck.blockingReason).toBeNull();
    expect(planAfterAck.modelPolicyNotice ?? "").not.toContain("故事事实提示");
  });
});
