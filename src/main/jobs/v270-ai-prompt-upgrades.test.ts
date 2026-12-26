import { applyEndFrame } from "../storage/apply-end-frame";
import { BatchJobScheduler } from "./batch-scheduler";
import { computePerformanceSheetDependencyDigest } from "../../shared/performance-sheet";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluatePerformanceSheetState, formatFlowPromptForShot } from "../../shared/performance-sheet";
import {
  buildAudioMouthContract,
  buildShotEndFramePrompt,
  compileEffectiveNegativePrompt,
  resolveShotAntiDriftRules,
} from "../../shared/prompt-compiler";
import { recommendPerformanceProfile } from "../../shared/types/performance-sheet";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { buildAssetPortraitPrompt } from "../providers/ref-image-injector";
import { DirectorService } from "../skills/director-service";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";

const tempDirs: string[] = [];
const openProjectStores: ProjectStore[] = [];
const openGlobalStores: GlobalConfigStore[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_B64, "base64");

function trackStores(base: string) {
  const projects = new ProjectStore(path.join(base, "ws"));
  const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
  openProjectStores.push(projects);
  openGlobalStores.push(globalConfig);
  return { projects, globalConfig };
}

afterEach(() => {
  while (openProjectStores.length > 0) {
    try {
      openProjectStores.pop()!.closeAll();
    } catch {
      // ignore
    }
  }
  while (openGlobalStores.length > 0) {
    try {
      openGlobalStores.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v2.7.0 AI Video Prompt Upgrades (5-part suite)", () => {
  it("keeps a visible speaker's line when the listener is silent or the speaker pauses", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-flow-speech-"));
    tempDirs.push(base);
    const { projects } = trackStores(base);
    const ws = projects.createProject({ name: "河岸对白", aspectRatio: "16:9" });
    const elder = projects.createAsset({ projectId: ws.project.id, kind: "character", name: "三鬼爷" });
    const boy = projects.createAsset({ projectId: ws.project.id, kind: "character", name: "李七夜" });
    const workspace = projects.openProject(ws.project.id);
    const shot = { ...ws.shots[0]!, speaker: elder.name, speakerAssetId: elder.id,
      dialogue: "你也听见了？", characterAssetIds: [elder.id, boy.id] };
    for (const visualPrompt of ["李七夜沉默，三鬼爷开口", "三鬼爷先沉默半拍，随后说出原台词"]) {
      const testShot = { ...shot, visualPrompt };
      expect(buildAudioMouthContract(workspace, testShot, true)).toContain("三鬼爷自然开口说原台词「你也听见了？」");
      expect(buildAudioMouthContract(workspace, testShot, false)).toContain("三鬼爷按台词「你也听见了？」节奏自然开口");
      expect(formatFlowPromptForShot({ workspace, shot: testShot, mode: "plain" }).prompt).toContain("你也听见了？");
    }
    expect(buildAudioMouthContract(workspace, { ...shot, characterAssetIds: [boy.id] }, true)).toContain("在场人物全程闭口");
    expect(buildAudioMouthContract(workspace, { ...shot, dialogue: "" }, true)).toContain("在场人物全程闭口");
  });

  it("1. recommends & builds micro_closeup / action_sequence profiles with Lead-Lag & Hold rules without leaking blink templates onto prop shots", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-v270-profile-"));
    tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const oauth = new OAuthManager(globalConfig, async () => undefined);
    const director = new DirectorService(projects, globalConfig, oauth);

    expect(recommendPerformanceProfile({ scale: "特写", durationSec: 8, visualPrompt: "安静凝视窗外" })).toBe(
      "micro_closeup",
    );
    expect(recommendPerformanceProfile({ scale: "中景", durationSec: 4, visualPrompt: "把钥匙轻轻放在玄关木桌上" })).toBe(
      "action_sequence",
    );
    expect(recommendPerformanceProfile({ scale: "全景", durationSec: 4, visualPrompt: "两人走进书店" })).toBe(
      "standard",
    );

    const created = projects.createProject({ name: "微表演与道具测试", aspectRatio: "9:16" });
    const epId = created.episodes[0]!.id;
    const scId = created.scenes[0]!.id;
    const shMicro = created.shots[0]!;
    const shProp = projects.createShot({ projectId: created.project.id, episodeId: epId, sceneId: scId });

    projects.updateShot({
      projectId: created.project.id,
      shotId: shMicro.id,
      title: "镜 01 · 窗边情绪特写",
      scale: "特写",
      cameraMove: "固定",
      durationSec: 8,
      visualPrompt: "窗边安静沉思后视线微抬再缓缓回望",
      dialogue: "",
    });
    projects.updateShot({
      projectId: created.project.id,
      shotId: shProp.id,
      title: "镜 02 · 玄关放钥匙",
      scale: "中景",
      cameraMove: "固定",
      durationSec: 4,
      visualPrompt: "中景把钥匙轻轻放在玄关木桌上",
      dialogue: "",
    });

    const microRes = await director.proposePerformanceSheet({
      projectId: created.project.id,
      shotId: shMicro.id,
      profile: "micro_closeup",
    });
    expect(microRes.ok).toBe(true);
    expect(microRes.sheet?.profile).toBe("micro_closeup");
    expect(microRes.sheet?.amplitude).toBe("restrained");
    const microText = microRes.sheet!.beats.map((b) => b.action).join("\n");
    expect(microText).toContain("留白");
    expect(microText).toContain("惯性");
    expect(microRes.sheet!.keepConstraints.join("；")).toContain("对焦");

    const propRes = await director.proposePerformanceSheet({
      projectId: created.project.id,
      shotId: shProp.id,
      profile: "action_sequence",
    });
    expect(propRes.ok).toBe(true);
    expect(propRes.sheet?.profile).toBe("action_sequence");
    const propText = [
      propRes.sheet!.intent,
      ...propRes.sheet!.beats.map((b) => b.action),
      propRes.sheet!.endingState,
    ].join("\n");
    expect(propText).toMatch(/钥匙|道具|落点/);
    expect(propText).not.toContain("眨眼");
    expect(propText).not.toContain("虹膜");
  });

  it("2. persists scene lightingNotes across reopen and inherits them into scene portraits, shot prompts, end-frame prompts, Flow prompts, and staleness digest", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-v270-lighting-"));
    tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    const created = projects.createProject({ name: "场次光影继承测试", aspectRatio: "9:16" });
    const projectId = created.project.id;
    const scId = created.scenes[0]!.id;
    const shotId = created.shots[0]!.id;

    const lightingA = "左前上方大面积阴天窗边柔光，中性略冷自然日光，对焦锁定人物眼睛不抽动";
    const sceneAsset = projects.createAsset({
      projectId,
      kind: "scene",
      name: "北向画室",
      description: "暗灰绿墙面与木窗",
      lightingNotes: lightingA,
    });
    projects.withProjectDb(projectId, (db) => {
      db.run(`UPDATE scenes SET location_asset_id = ? WHERE id = ?`, sceneAsset.id, scId);
    });
    projects.updateShot({
      projectId,
      shotId,
      scale: "特写",
      cameraMove: "固定",
      durationSec: 6,
      visualPrompt: "她在窗边安静抬眼",
    });

    // Reopen fresh store to verify SQLite persistence
    projects.closeAll();
    const reopened = new ProjectStore(path.join(base, "ws"));
    openProjectStores.push(reopened);
    const ws1 = reopened.openProject(projectId);
    const reloadedScene = ws1.assets.find((a) => a.id === sceneAsset.id)!;
    expect(reloadedScene.lightingNotes).toBe(lightingA);

    // Scene portrait inherits lightingNotes
    const portrait = buildAssetPortraitPrompt(ws1, sceneAsset.id);
    expect(portrait.prompt).toContain(lightingA);

    // Save performance sheet -> Flow & end-frame prompts both inherit lightingNotes
    const dir2 = new DirectorService(reopened, globalConfig, oauth);
    const prop = await dir2.proposePerformanceSheet({ projectId, shotId, profile: "micro_closeup" });
    reopened.updateShot({ projectId, shotId, performanceSheet: prop.sheet! });
    const ws2 = reopened.openProject(projectId);
    const sh2 = ws2.shots.find((s) => s.id === shotId)!;

    expect(evaluatePerformanceSheetState(ws2, sh2).status).toBe("ready");
    const flow = formatFlowPromptForShot({ workspace: ws2, shot: sh2, mode: "auto" });
    expect(flow.usedPerformanceSheet).toBe(true);
    expect(flow.prompt).toContain(lightingA);
    expect(flow.prompt).toContain("特写微表演");
    expect(flow.prompt).toContain("全程闭口");

    const endPrompt = buildShotEndFramePrompt(ws2, sh2);
    expect(endPrompt).toContain(lightingA);
    expect(endPrompt).toContain(sh2.performanceSheet!.endingState);

    // Updating scene lightingNotes must mark previously saved sheet as needs_review!
    reopened.updateAsset({
      projectId,
      assetId: sceneAsset.id,
      lightingNotes: "冷夜逆光轮廓，低照度青色调",
    });
    const ws3 = reopened.openProject(projectId);
    const sh3 = ws3.shots.find((s) => s.id === shotId)!;
    expect(evaluatePerformanceSheetState(ws3, sh3).status).toBe("needs_review");
  });

  it("3. wires fresh performance sheets into direct API video plans, applies dual-track anti-drift compilation, detects sheet drift, and completes AI end-frame -> first_last loop", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-v270-e2e-"));
    tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const oauth = new OAuthManager(globalConfig, async () => undefined);
    const director = new DirectorService(projects, globalConfig, oauth);

    const created = projects.createProject({ name: "直连API与尾帧闭环", aspectRatio: "9:16" });
    const projectId = created.project.id;
    const scId = created.scenes[0]!.id;
    const shotId = created.shots[0]!;

    const pngPath = path.join(base, "first.png");
    writeFileSync(pngPath, TINY_PNG_BYTES);

    const sceneAsset = projects.createAsset({
      projectId,
      kind: "scene",
      name: "暗灰绿室内",
      description: "极简墙面",
      lightingNotes: "左前上方阴天窗边柔光，对焦锁定人物眼睛",
    });
    projects.importAssetImageFromPath({ projectId, assetId: sceneAsset.id, sourceFilePath: pngPath });
    projects.toggleAssetLock(projectId, sceneAsset.id);
    projects.withProjectDb(projectId, (db) => {
      db.run(`UPDATE scenes SET location_asset_id = ? WHERE id = ?`, sceneAsset.id, scId);
    });

    projects.updateShot({
      projectId,
      shotId: shotId.id,
      scale: "特写",
      cameraMove: "固定",
      durationSec: 5,
      visualPrompt: "年轻女性极近特写，先看向镜头再移目停顿",
      negativePrompt: "多余文字",
      dialogue: "",
      nativeAudioEnabled: true,
    });
    projects.importShotTakeFromPath({
      projectId,
      shotId: shotId.id,
      kind: "image",
      sourceFilePath: pngPath,
    });

    // Save a fresh micro_closeup performance sheet
    const perfRes = await director.proposePerformanceSheet({
      projectId,
      shotId: shotId.id,
      profile: "micro_closeup",
    });
    expect(perfRes.ok).toBe(true);
    projects.updateShot({
      projectId,
      shotId: shotId.id,
      performanceSheet: {
        ...perfRes.sheet!,
        endingState: "人物眼神回到镜头左上方定格，嘴角微收闭口",
      },
    });

    // Configure providers: Kling (negative_channel), Seedance (positive_only), and OpenAI-compat Image
    const klingProv = globalConfig.saveProvider({
      name: "Kling Test",
      protocol: "kling-video",
      baseUrl: "https://api-beijing.klingai.com",
      models: ["kling-v2-6"],
      apiKey: "ak_test",
      secondaryKey: "sk_test",
      enabled: true,
    });
    const seedanceProv = globalConfig.saveProvider({
      name: "Seedance Test",
      protocol: "seedance-video",
      baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
      models: ["doubao-seedance-1-5-pro-251215"],
      apiKey: "ark_test",
      enabled: true,
    });
    const imgProv = globalConfig.saveProvider({
      name: "OpenAI Img Test",
      protocol: "openai-image",
      baseUrl: "https://img.example.test/v1",
      models: ["gpt-image-1"],
      apiKey: "sk_img",
      enabled: true,
    });

    for (const saved of [klingProv, seedanceProv, imgProv]) {
      const catalog = globalConfig.getProviderCredentials(saved.id, "catalog");
      expect(catalog).toBeTruthy();
      expect(globalConfig.saveProviderModelsIfUnchanged(catalog!, saved.models)).toBe(true);
    }
    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: imgProv.id, modelId: "gpt-image-1" },
      video: { source: "provider", sourceId: klingProv.id, modelId: "kling-v2-6" },
      tts: null,
    });

    let capturedImagePrompt = "";
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/images/edits") || url.includes("/images/generations")) {
        if (init?.body instanceof FormData) {
          capturedImagePrompt = String(init.body.get("prompt") ?? "");
        } else {
          const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
          capturedImagePrompt = body.prompt ?? "";
        }
        // The generated end frame needs its own media path, distinct from first.png.
        const endFramePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        return new Response(JSON.stringify({ data: [{ b64_json: endFramePng }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    };

    const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 1, 3);

    // A. Kling (negative_channel): fresh performanceSheet compiled into finalPrompt + merged anti-drift negatives!
    const klingPlan = queue.preparePlan({ projectId, shotId: shotId.id, kind: "video" });
    expect(klingPlan.canRun).toBe(true);
    expect(klingPlan.usedPerformanceSheet).toBe(true);
    expect(klingPlan.performanceProfile).toBe("micro_closeup");
    expect(klingPlan.skippedStalePerformanceSheet).toBe(false);
    expect(klingPlan.antiDriftTrack).toBe("negative_channel");
    expect(klingPlan.lockedInput.finalPrompt).toContain("[单镜表演单 · 特写微表演");
    expect(klingPlan.lockedInput.finalPrompt).toContain("左前上方阴天窗边柔光");
    expect(klingPlan.lockedInput.finalPrompt).toContain("全程闭口不说话");
    expect(klingPlan.lockedInput.negativePrompt).toContain("多余文字");
    expect(klingPlan.lockedInput.negativePrompt).toContain("镜头意外推拉");
    expect(klingPlan.lockedInput.negativePrompt).toContain("斗鸡眼");
    expect(klingPlan.lockedInput.negativePrompt).toContain("无故张嘴");

    // Verify zero-drift check catches performanceSheet edit before dispatch
    const wsCur = projects.openProject(projectId);
    const shCur = wsCur.shots.find((s) => s.id === shotId.id)!;
    expect(queue.detectPlanDrift(klingPlan).drifted).toBe(false);
    projects.updateShot({
      projectId,
      shotId: shotId.id,
      performanceSheet: {
        ...shCur.performanceSheet!,
        intent: "排队后手改的新表演意图",
      },
    });
    // Re-save with fresh digest to simulate editing sheet after confirm
    const driftAfterEdit = queue.detectPlanDrift(klingPlan);
    expect(driftAfterEdit.drifted).toBe(true);
    expect(driftAfterEdit.reasons).toContain("单镜表演单");
    projects.updateShot({ projectId, shotId: shotId.id, performanceSheet: null });
    const driftAfterClear = queue.detectPlanDrift(klingPlan);
    expect(driftAfterClear.drifted).toBe(true);
    expect(driftAfterClear.reasons).toContain("单镜表演单");

    const bare = queue.preparePlan({ projectId, shotId: shotId.id, kind: "video" });
    expect(bare.canRun).toBe(true);
    projects.updateShot({ projectId, shotId: shotId.id,
      performanceSheet: { ...shCur.performanceSheet!, dependencyDigest: "0".repeat(64) } });
    const stale = queue.preparePlan({ projectId, shotId: shotId.id, kind: "video" });
    expect(stale.skippedStalePerformanceSheet).toBe(true);
    expect(stale.canRun).toBe(false);
    expect(stale.blockingReason).toContain("复核");
    expect(queue.detectPlanDrift(bare).drifted).toBe(true);
    expect(stale.omittedPerformanceBlock).toContain("嘴角微收闭口");
    const scheduler = new BatchJobScheduler(projects, queue);
    const batch = scheduler.prepareBatchPlan({ projectId, episodeId: shCur.episodeId,
      mode: "video", shotIds: [shCur.id] });
    expect(batch.canRun).toBe(false);
    expect(batch.blockingReason).toContain("复核");
    expect(() => scheduler.startBatchRun(batch)).toThrow(/复核/);

    projects.createShot({ projectId, episodeId: shCur.episodeId, sceneId: scId });
    const other = projects.openProject(projectId).shots.find(s => s.id !== shCur.id)!;
    projects.updateShot({ projectId, shotId: other.id, videoPlanMode: "paid_video", visualPrompt: "窗前下雨" });
    projects.importShotTakeFromPath({ projectId, shotId: other.id, kind: "image", sourceFilePath: pngPath });
    const mixed = scheduler.prepareBatchPlan({ projectId, episodeId: shCur.episodeId, mode: "video" });
    expect(mixed.plans.some(p => p.shotId === other.id)).toBe(true);
    expect(mixed.canRun).toBe(false);
    expect(mixed.blockingReason).toContain("复核");
    expect(scheduler.prepareBatchPlan({ projectId, episodeId: shCur.episodeId, mode: "video",
      shotIds: [other.id] }).canRun).toBe(true);

    // Restore sheet for Seedance + End-Frame tests
    projects.updateShot({ projectId, shotId: shotId.id, performanceSheet: shCur.performanceSheet! });

    // B. Seedance (positive_only): compiles positive locks instead of negative laundry list!
    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: imgProv.id, modelId: "gpt-image-1" },
      video: {
        source: "provider",
        sourceId: seedanceProv.id,
        modelId: "doubao-seedance-1-5-pro-251215",
      },
      tts: null,
    });
    const seedancePlan = queue.preparePlan({ projectId, shotId: shotId.id, kind: "video" });
    expect(seedancePlan.antiDriftTrack).toBe("positive_only");
    expect(seedancePlan.usedPerformanceSheet).toBe(true);
    expect(seedancePlan.lockedInput.finalPrompt).toContain("镜头守恒：");
    expect(seedancePlan.lockedInput.finalPrompt).not.toContain("斗鸡眼");
    expect(seedancePlan.lockedInput.negativePrompt).toBe("多余文字");

    // C. End frames stay separate until the author chooses a binding.
    const beforeEnd = projects.openProject(projectId).shots.find(s => s.id === shotId.id)!;
    const firstFrameTakeBefore = beforeEnd.selectedImageTakeId;
    const endFramePlan = queue.preparePlan({
      projectId,
      shotId: shotId.id,
      kind: "image",
      targetRole: "end_frame",
    });
    expect(endFramePlan.canRun).toBe(true);
    expect(endFramePlan.targetRole).toBe("end_frame");
    expect(endFramePlan.firstFramePath).toBeTruthy();
    expect(endFramePlan.promptPreview).toContain("人物眼神回到镜头左上方定格，嘴角微收闭口");
    expect(endFramePlan.promptPreview).toContain("左前上方阴天窗边柔光");

    const endFrameRes = await queue.confirmAndRun(endFramePlan);
    expect(endFrameRes.ok).toBe(true);
    expect(capturedImagePrompt).toContain("人物眼神回到镜头左上方定格");

    const pending = projects.openProject(projectId);
    const unchanged = pending.shots.find(s => s.id === shotId.id)!;
    expect(unchanged.endFrameMediaPath).toBe(beforeEnd.endFrameMediaPath);
    expect(unchanged.videoGenMode).toBe(beforeEnd.videoGenMode);
    expect(unchanged.selectedImageTakeId).toBe(firstFrameTakeBefore);
    const candidate = pending.endFrameCandidates!.find(f => f.shotId === shotId.id)!;
    const choice = { projectId, shotId: unchanged.id, episodeId: unchanged.episodeId, sha: candidate.mediaSha256,
      expectedUpdatedAt: unchanged.updatedAt, previous: unchanged.endFrameMediaPath ?? null,
      mode: unchanged.videoGenMode ?? "first_frame" };
    expect(() => applyEndFrame(projects, { ...choice, expectedUpdatedAt: "stale" })).toThrow();
    const wsAfterEnd = applyEndFrame(projects, choice);
    const shAfterEnd = wsAfterEnd.shots.find((s) => s.id === shotId.id)!;
    expect(shAfterEnd.selectedImageTakeId).toBe(firstFrameTakeBefore);
    expect(shAfterEnd.endFrameMediaPath).toBeTruthy();
    expect(shAfterEnd.videoGenMode).toBe("first_last");

    // New end frame changes the approved context. Simulate explicit author review.
    const unreviewed = queue.preparePlan({ projectId, shotId: shotId.id, kind: "video" });
    expect(unreviewed.blockingReason).toContain("复核");
    projects.updateShot({ projectId, shotId: shotId.id, performanceSheet: {
      ...shAfterEnd.performanceSheet!,
      dependencyDigest: computePerformanceSheetDependencyDigest(wsAfterEnd, shAfterEnd),
    } });
    const firstLastPlan = queue.preparePlan({ projectId, shotId: shotId.id, kind: "video" });
    expect(firstLastPlan.canRun).toBe(true);
    expect(firstLastPlan.videoGenMode).toBe("first_last");
    expect(firstLastPlan.firstFramePath).toBeTruthy();
    expect(firstLastPlan.lastFramePath).toBe(shAfterEnd.endFrameMediaPath);
    expect(firstLastPlan.lockedInput.finalPrompt).toContain("首尾帧自然物理演进");

    // Check helper sanity directly
    const rules = resolveShotAntiDriftRules(wsAfterEnd, shAfterEnd);
    expect(rules.negativeTokens).toContain("换脸变形");
    expect(compileEffectiveNegativePrompt(wsAfterEnd, shAfterEnd, "kling-video")).toContain("换脸变形");
  });
});
