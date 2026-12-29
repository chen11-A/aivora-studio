import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { computePerformanceSheetDependencyDigest, formatFlowPromptForShot } from "../../shared/performance-sheet";
import { ShotPerformanceSheetSchema } from "../../shared/types/performance-sheet";
import { ShotProductionSpecSchema } from "../../shared/types/production-contracts";
import { exportExternalShotPack } from "../media/external-pack";
import { readExternalPackManifest } from "../media/external-pack-provenance";
import { saveShotProductionSpec } from "../skills/production-sheets";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { buildGenerationPlan } from "./plan-builder";

const lighting = "西侧窗明月投影";
const dialogue = "是谁？";
const subtitle = "漆黑的书房里，远处传来钟声。";
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64",
);

function withShotFixture(verify: (fixture: {
  root: string; projects: ProjectStore; globalConfig: GlobalConfigStore;
  projectId: string; shotId: string; characterId: string;
}) => void) {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-书房 连戏-"));
  const projects = new ProjectStore(path.join(root, "作品库"));
  const globalConfig = new GlobalConfigStore(path.join(root, "配置"), {
    isAvailable: () => true,
    encryptToBase64: (str) => str,
    decryptFromBase64: (str) => str,
  });
  try {
    const ws = projects.createProject({ name: "书房夜访", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const shotId = ws.shots[0]!.id;
    const model = "gemini-omni-1.2-flash";
    const provider = globalConfig.saveProvider({
      name: "本地计划测试", protocol: "gemini-official",
      baseUrl: "https://generativelanguage.googleapis.com", models: [model],
      apiKey: "test-video-plan-only", enabled: true,
    });
    const catalog = globalConfig.getProviderCredentials(provider.id, "catalog")!;
    expect(globalConfig.saveProviderModelsIfUnchanged(catalog, provider.models)).toBe(true);
    globalConfig.updateRouting({
      script: null, image: null, video: { source: "provider", sourceId: provider.id, modelId: model }, tts: null,
    });
    projects.createAsset({ projectId, kind: "scene", name: "书房", lightingNotes: lighting });
    const lin = projects.createAsset({ projectId, kind: "character", name: "林晚" });
    projects.updateShot({
      projectId, shotId, visualPrompt: "林晚端坐书房开口", speaker: lin.name, speakerStatus: "confirmed",
      speakerAssetId: null, characterAssetIds: [lin.id], dialogue, subtitle, durationSec: 5,
    });
    verify({ root, projects, globalConfig, projectId, shotId, characterId: lin.id });
  } finally {
    globalConfig.close();
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
}

it.each(["plain", "confirmed sheet", "stale sheet"] as const)(
  "writes the same Flow prompt bytes to TXT, Markdown and planned provenance (%s)",
  (variant) => withShotFixture(({ projects, root, projectId, shotId }) => {
    if (variant !== "plain") {
      const workspace = projects.openProject(projectId);
      const shot = workspace.shots[0]!;
      const sheet = ShotPerformanceSheetSchema.parse({
        intent: "窗边压低音量",
        openingState: "肩膀放松，望向桌面。",
        beats: [{ order: 1, timeRange: "0.0–2.0s", action: "移开手指，抬眼。" }],
        endingState: "目光停在窗边。",
        dependencyDigest: computePerformanceSheetDependencyDigest(workspace, shot),
      });
      projects.updateShot({ projectId, shotId, performanceSheet: sheet });
      if (variant === "stale sheet") projects.updateShot({ projectId, shotId, durationSec: 6 });
    }
    const workspace = projects.openProject(projectId);
    const shot = workspace.shots[0]!;
    const copied = formatFlowPromptForShot({ workspace, shot, mode: "auto" });
    expect(copied.prompt).toContain(lighting);
    expect(copied.prompt).toContain(dialogue);
    expect(copied.usedPerformanceSheet).toBe(variant === "confirmed sheet");
    expect(copied.skippedStaleSheet).toBe(variant === "stale sheet");
    const pack = exportExternalShotPack({
      workspace, projectDir: workspace.dirPath, targetDir: root, episodeId: shot.episodeId,
    });
    if (variant === "stale sheet") {
      expect(pack.ok).toBe(false);
      expect(pack.message).toContain("待复核");
      expect(pack.outputDir).toBeUndefined();
      return;
    }
    expect(pack.ok).toBe(true);
    const packDir = pack.outputDir!;
    const txt = readFileSync(path.join(packDir, "提示词总表.txt"), "utf8");
    const md = readFileSync(path.join(packDir, "提示词总表.md"), "utf8");
    const txtPrompt = txt.split("\nFlow提示词: ")[1]?.split("\n------------------------------------------------------------")[0];
    expect(txtPrompt).toBe(copied.prompt);
    const mdPrompt = md.split("\n```text\n").at(-1)?.split("\n```")[0];
    expect(mdPrompt).toBe(copied.prompt);
    const manifest = readExternalPackManifest(packDir)!;
    expect(manifest.provenanceState).toBe("planned");
    expect(manifest.shots[0]).toMatchObject({
      finalPrompt: txtPrompt,
      finalPromptSha256: createHash("sha256").update(txtPrompt!, "utf8").digest("hex").slice(0, 16),
    });
    expect(txt).not.toContain("表演单Flow提示词:");
    expect(md).not.toContain("表演单状态");
    const localReceipt = readFileSync(path.join(workspace.dirPath, ".aivora", "external-pack-runs", `${manifest.exportRunId}.json`), "utf8");
    expect(JSON.parse(localReceipt)).toEqual(manifest);
  }),
);

it("prepares a visible confirmed legacy speaker without mouth contradictions or rewriting subtitles", () =>
  withShotFixture(({ projects, globalConfig, projectId, shotId }) => {
    const getPlan = () => buildGenerationPlan({
      projects, globalConfig, activeInputHashes: new Set(), input: { projectId, shotId, kind: "video" },
    });
    const plan = getPlan();
    expect(plan.canRun).toBe(true);
    expect(plan.lockedInput.finalPrompt).toContain(`林晚自然开口说原台词「${dialogue}」`);
    expect(plan.lockedInput.finalPrompt).not.toMatch(/闭口聆听|在场人物全程闭口|画外音\/背身台词/);
    expect(plan.lockedInput.finalPrompt).not.toContain(subtitle);

    projects.updateShot({ projectId, shotId, nativeAudioEnabled: false });
    expect(getPlan().lockedInput.finalPrompt).toContain(`林晚按台词「${dialogue}」节奏自然开口`);
    expect(getPlan().lockedInput.finalPrompt).not.toContain("闭口聆听");
    expect(projects.openProject(projectId).shots[0]).toMatchObject({ dialogue, subtitle, speakerAssetId: null });
  }),
);

it("honors an explicit stored back-facing production direction without inventing an opening mouth", () =>
  withShotFixture(({ projects, globalConfig, root, projectId, shotId, characterId }) => {
    const shot = projects.openProject(projectId).shots[0]!;
    // An old shot can have a structured direction even without a speaker link.
    projects.updateShot({ projectId, shotId, visualPrompt: "林晚背对镜头端坐书房。" });
    projects.updateEpisode({ projectId, episodeId: shot.episodeId, scriptText: "夜。林晚背对镜头问：是谁？" });
    const image = path.join(root, "林晚定妆照.png");
    writeFileSync(image, TINY_PNG);
    projects.importAssetImageFromPath({ projectId, assetId: characterId, sourceFilePath: image });
    projects.toggleAssetLock(projectId, characterId);
    const spec = ShotProductionSpecSchema.parse({
      storyBeat: {}, framingCamera: {},
      onScreenCast: { visibleCharacterAssetIds: [characterId], mouthVisibleForSpeaker: false },
      environmentLighting: {}, continuityAnchor: {},
      audioDialogue: { speaker: shot.speaker, dialogue, lipsyncRequired: false }, renderPolicy: {},
    });
    projects.withProjectDb(projectId, (db) => saveShotProductionSpec(db, shotId, spec));
    const plan = buildGenerationPlan({
      projects, globalConfig, activeInputHashes: new Set(), input: { projectId, shotId, kind: "video" },
    });
    expect(plan.canRun).toBe(true);
    expect(plan.lockedInput.finalPrompt).toContain("在场人物全程闭口");
    expect(plan.lockedInput.finalPrompt).not.toContain("自然开口");
    expect(projects.openProject(projectId).shots[0]).toMatchObject({ dialogue, subtitle });
  }),
);

it("leaves an off-screen line in the project without inviting the speaker or their image into frame", () =>
  withShotFixture(({ projects, globalConfig, root, projectId, shotId, characterId }) => {
    const offscreen = projects.createAsset({ projectId, kind: "character", name: "沈砚" });
    const image = path.join(root, "定妆图.png");
    writeFileSync(image, TINY_PNG);
    projects.importAssetImageFromPath({ projectId, assetId: offscreen.id, sourceFilePath: image });
    projects.toggleAssetLock(projectId, offscreen.id);
    projects.updateShot({
      projectId, shotId, speaker: offscreen.name, speakerAssetId: null,
      visualPrompt: "林晚在书房听见门外传来沈砚的声音，沈砚不入画。",
    });
    const plan = buildGenerationPlan({
      projects, globalConfig, activeInputHashes: new Set(), input: { projectId, shotId, kind: "video" },
    });
    expect(plan.canRun).toBe(true);
    const workspace = projects.openProject(projectId);
    const shot = workspace.shots[0]!;
    const copied = formatFlowPromptForShot({ workspace, shot, mode: "auto" });
    for (const prompt of [plan.lockedInput.finalPrompt, copied.prompt]) {
      expect(prompt).toContain("在场人物全程闭口");
      expect(prompt).toContain("不为画外对白新增入画人物");
      expect(prompt).not.toContain("沈砚自然开口");
    }
    expect(plan.lockedInput.referenceItems?.map((item) => item.assetId)).not.toContain(offscreen.id);
    expect(shot).toMatchObject({ speaker: "沈砚", dialogue, subtitle, characterAssetIds: [characterId] });
  }),
);
