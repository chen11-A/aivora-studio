import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { computePerformanceSheetDependencyDigest } from "../../shared/performance-sheet";
import { buildCompactPerformanceBlock } from "../../shared/prompt-compiler";
import { ShotPerformanceSheetSchema } from "../../shared/types/performance-sheet";
import { GEMINI_OFFICIAL_BASE_URL, GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";
import { OAuthManager } from "../auth/auth-manager";
import { submitGeminiVideoTask } from "../providers/gemini-video-adapter";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";

function sheet() {
  return ShotPerformanceSheetSchema.parse({
    sourceMode: "ai",
    intent: "呈现机械装置依次运动",
    openingState: "六枚齿轮静止",
    beats: Array.from({ length: 6 }, (_, i) => ({
      order: i + 1,
      timeRange: String(i) + "-" + String(i + 1) + "s",
      action: "第" + (i + 1) + "枚齿轮转动",
    })),
    keepConstraints: Array.from({ length: 6 }, (_, i) => "轴承" + (i + 1) + "位置不变"),
    endingState: "装置完全停止",
  });
}

it("renders every authored beat and constraint in order between the original opening and ending", () => {
  const source = sheet();
  source.beats[5]!.timeRange = "";
  source.beats.push({ order: 7, timeRange: "6-7s", action: "齿轮减速" });
  source.keepConstraints.push("齿轮减速时保持啮合");
  const before = structuredClone(source);
  const lines = buildCompactPerformanceBlock(source).split("\n").slice(1);
  expect(lines).toEqual([
    "表演意图：呈现机械装置依次运动",
    "开场起势：六枚齿轮静止",
    "动作节拍：",
    "0-1s｜第1枚齿轮转动", "1-2s｜第2枚齿轮转动", "2-3s｜第3枚齿轮转动",
    "3-4s｜第4枚齿轮转动", "4-5s｜第5枚齿轮转动", "6. 第6枚齿轮转动", "6-7s｜齿轮减速",
    "守恒约束：" + source.keepConstraints.join("；"),
    "收镜落点：装置完全停止",
  ]);
  expect(source).toEqual(before);
});

it("retains a legal 600-character sixth beat through the offline Omni request body", async () => {
  const source = sheet();
  const action = "转".repeat(599) + "停";
  source.beats[5]!.action = action;
  const prompt = buildCompactPerformanceBlock(ShotPerformanceSheetSchema.parse(source));
  let written: unknown;
  await submitGeminiVideoTask({
    modelId: GEMINI_OMNI_VIDEO_MODEL, baseUrl: GEMINI_OFFICIAL_BASE_URL, apiKey: "offline-only",
    prompt, aspectRatio: "9:16", durationSec: 6, qualityTier: "draft",
  }, async (_url, init) => {
    written = JSON.parse(String(init?.body)).input;
    return Response.json({ id: "synthetic-id" });
  });
  expect(written).toBe(prompt);
  expect(written).toContain(action);
  expect(written).toContain("轴承6位置不变");
});

it("invalidates an approved plan on late beat or constraint edits and shows the complete stale sheet", () => {
  const root = mkdtempSync(join(tmpdir(), "aivora-full-sheet-"));
  const projects = new ProjectStore(join(root, "workspace"));
  const config = new GlobalConfigStore(join(root, "config"), {
    isAvailable: () => true, encryptToBase64: () => "mock", decryptFromBase64: () => "offline-only",
  });
  try {
    const created = projects.createProject({ name: "机械装置", aspectRatio: "9:16" });
    const target = { projectId: created.project.id, shotId: created.shots[0]!.id };
    const provider = config.saveProvider({
      name: "offline", protocol: "gemini-official", purpose: "video-only", baseUrl: GEMINI_OFFICIAL_BASE_URL,
      apiKey: "offline-only", models: [GEMINI_OMNI_VIDEO_MODEL], enabled: true,
    });
    const catalog = config.getProviderCredentials(provider.id, "catalog");
    expect(catalog).toBeTruthy();
    expect(config.saveProviderModelsIfUnchanged(catalog!, provider.models)).toBe(true);
    config.updateRouting({
      video: { source: "provider", sourceId: provider.id, modelId: GEMINI_OMNI_VIDEO_MODEL },
      image: null, script: null, tts: null,
    });
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined),
      async () => { throw new Error("No generation permitted"); });
    projects.updateShot({ ...target, visualPrompt: "齿轮依次转动", videoPlanMode: "paid_video", durationSec: 6 });
    const ws = projects.openProject(target.projectId);
    const source = sheet();
    source.dependencyDigest = computePerformanceSheetDependencyDigest(ws, ws.shots[0]!);
    const prepare = () => {
      projects.updateShot({ ...target, performanceSheet: source });
      return queue.preparePlan({ ...target, kind: "video", qualityTier: "draft" });
    };
    const first = prepare();
    expect(first.canRun, first.blockingReason ?? undefined).toBe(true);
    expect(first.lockedInput.finalPrompt).toContain("5-6s｜第6枚齿轮转动");
    expect(first.lockedInput.finalPrompt).toContain("轴承6位置不变");
    expect(queue.detectPlanDrift(first).drifted).toBe(false);
    source.beats[5]!.action = "末枚齿轮停止";
    const second = prepare();
    expect(second.lockedInput.performanceSheetDigest).not.toBe(first.lockedInput.performanceSheetDigest);
    expect(queue.detectPlanDrift(first).reasons).toContain("单镜表演单");
    source.keepConstraints[5] = "末端轴承保持清晰";
    const third = prepare();
    expect(third.lockedInput.performanceSheetDigest).not.toBe(second.lockedInput.performanceSheetDigest);
    expect(queue.detectPlanDrift(second).reasons).toContain("单镜表演单");
    source.dependencyDigest = "outdated";
    const stale = prepare();
    expect(stale.canRun).toBe(false);
    expect(stale.omittedPerformanceBlock).toContain("末枚齿轮停止");
    expect(stale.omittedPerformanceBlock).toContain("末端轴承保持清晰");
  } finally {
    projects.closeAll();
    config.close();
    rmSync(root, { recursive: true, force: true });
  }
});
