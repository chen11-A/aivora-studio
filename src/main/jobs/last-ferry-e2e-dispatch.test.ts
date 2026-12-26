import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluatePerformanceSheetState, formatFlowPromptForShot } from "../../shared/performance-sheet";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { exportExternalShotPack } from "../media/external-pack";
import { readExternalPackManifest } from "../media/external-pack-provenance";
import { probeFfmpegStatus } from "../media/ffmpeg-locator";
import { extractPreviousShotTailFrame } from "../media/tail-frame-handoff";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import type { LockedProviderSnapshot } from "./job-persistence";
import { GenerationJobQueue } from "./job-queue";
import { buildLastFerryThreeShotWorkspace, sampleCenterRgb } from "./last-ferry-e2e-fixture";
import { detectGenerationPlanDrift } from "./plan-drift";

const tempDirs: string[] = [];
const openProjectStores: ProjectStore[] = [];
const openGlobalStores: GlobalConfigStore[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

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
      // ignore double close
    }
  }
  while (openGlobalStores.length > 0) {
    try {
      openGlobalStores.pop()!.close();
    } catch {
      // ignore double close
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("《最后一班渡船》端到端抓包、尾帧接缝与换版保护回归", () => {
  it("3) 不带雨棚参考、灯笼熄灭、钥匙持有人正确、不支持多参考时拦截(0请求)、跨区拒抽尾帧、同区按采用区间抽尾帧、换版不覆盖旧素材", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const ffmpegPath = ff.ffmpegPath!;

    const base = mkdtempSync(path.join(tmpdir(), "aivora-lastferry-e2e-"));
    tempDirs.push(base);
    const { projects, globalConfig } = trackStores(base);
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    const {
      projectId,
      epId,
      shotA,
      shotB,
      shotC,
      rainCanopyBuf,
      openDockBuf,
      linWanBuf,
      shenShuBuf,
      brassKeyBuf,
      shotAV1Path,
      shotBV1Path,
      shotBV1Buf,
      shotBV2Path,
      shotCV1Path,
    } = await buildLastFerryThreeShotWorkspace({ baseDir: base, ffmpegPath, projects });

    const rainCanopyB64 = rainCanopyBuf.toString("base64");
    const openDockB64 = openDockBuf.toString("base64");
    const linWanB64 = linWanBuf.toString("base64");
    const shenShuB64 = shenShuBuf.toString("base64");
    const brassKeyB64 = brassKeyBuf.toString("base64");

    projects.importShotTakeFromPath({
      projectId,
      shotId: shotA.id,
      kind: "video",
      sourceFilePath: shotAV1Path,
      durationSec: 5.0,
    });
    projects.importShotTakeFromPath({
      projectId,
      shotId: shotB.id,
      kind: "video",
      sourceFilePath: shotBV1Path,
      durationSec: 5.0,
    });
    const takeBV1 = projects
      .openProject(projectId)
      .takes.find((t) => t.shotId === shotB.id && t.kind === "video")!;

    // ---- 3D-1. Cross-zone tail extraction (镜A 雨棚 -> 镜B 露天码头) MUST be refused! ----
    const crossZoneTail = await extractPreviousShotTailFrame({
      projects,
      projectId,
      shotId: shotB.id,
    });
    expect(crossZoneTail.ok).toBe(false);
    if (!crossZoneTail.ok) {
      expect(crossZoneTail.blockedReason).toBe("cross_zone");
      expect(crossZoneTail.message).toContain("不在同一空间区域");
    }

    // ---- 3D-2. Same-zone tail extraction (镜B 露天码头 -> 镜C 露天码头) uses ONLY adopted trim [1.0..3.5s]! ----
    const sameZoneTail = await extractPreviousShotTailFrame({
      projects,
      projectId,
      shotId: shotC.id,
    });
    expect(sameZoneTail.ok).toBe(true);
    if (sameZoneTail.ok) {
      expect(sameZoneTail.sourceTakeId).toBe(takeBV1.id);
      expect(sameZoneTail.sourceTrimInSec).toBe(1.0);
      expect(sameZoneTail.sourceTrimOutSec).toBe(3.5);
      const wsTail = projects.openProject(projectId);
      const extractedAbs = path.join(wsTail.dirPath, sameZoneTail.mediaPath);
      expect(existsSync(extractedAbs)).toBe(true);
      const [r, g, b] = await sampleCenterRgb(ffmpegPath, extractedAbs);
      expect(g).toBeGreaterThan(r + 60);
      expect(g).toBeGreaterThan(b + 40);
      const shotCAfterTail = wsTail.shots.find((s) => s.id === shotC.id)!;
      expect(shotCAfterTail.performanceSheet?.upstreamSeam?.sourceShotId).toBe(shotB.id);
      expect(shotCAfterTail.performanceSheet?.upstreamSeam?.sourceTakeId).toBe(takeBV1.id);
      expect(shotCAfterTail.performanceSheet?.upstreamSeam?.sourceTrimInSec).toBe(1.0);
      expect(shotCAfterTail.performanceSheet?.upstreamSeam?.sourceTrimOutSec).toBe(3.5);
      expect(shotCAfterTail.performanceSheet?.upstreamSeam?.status).toBe("aligned");
    }

    // ---- Configure providers & intercept REAL outgoing HTTP payloads ----
    const seedanceProv = globalConfig.saveProvider({
      name: "即梦 Seedance",
      protocol: "seedance-video",
      baseUrl: "https://ark.seedance.test/api/v3",
      models: ["doubao-seedance-2-0-260128"],
      apiKey: "ark-secret-key",
      enabled: true,
    });
    const klingProv = globalConfig.saveProvider({
      name: "可灵 Kling",
      protocol: "kling-video",
      baseUrl: "https://api.klingai.test",
      models: ["kling-v2-1"],
      apiKey: "kling-ak",
      secondaryKey: "kling-sk",
      enabled: true,
    });
    const openaiImgProv = globalConfig.saveProvider({
      name: "OpenAI Image",
      protocol: "openai-image",
      baseUrl: "https://api.openai.test/v1",
      models: ["gpt-image-1"],
      apiKey: "sk-img",
      enabled: true,
    });
    const comfyImgProv = globalConfig.saveProvider({
      name: "ComfyUI Worker",
      protocol: "comfy-worker",
      baseUrl: "https://comfy.worker.test",
      models: ["flux-dev"],
      apiKey: "comfy-tok",
      enabled: true,
    });

    for (const provider of [seedanceProv, klingProv, openaiImgProv, comfyImgProv]) {
      const catalog = globalConfig.getProviderCredentials(provider.id, "catalog")!;
      expect(globalConfig.saveProviderModelsIfUnchanged(catalog, provider.models)).toBe(true);
    }
    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: openaiImgProv.id, modelId: "gpt-image-1" },
      video: { source: "provider", sourceId: seedanceProv.id, modelId: "doubao-seedance-2-0-260128" },
      tts: null,
    });

    const capturedRequests: Array<{ url: string; method: string; bodyText: string; json?: unknown }> = [];
    const mockFetch: typeof fetch = async (inputUrl, init) => {
      const url = typeof inputUrl === "string" ? inputUrl : inputUrl.toString();
      const method = init?.method ?? "GET";
      if (url.includes("/contents/generations/tasks") && method === "POST") {
        const bodyText = typeof init?.body === "string" ? init.body : "";
        capturedRequests.push({ url, method, bodyText, json: JSON.parse(bodyText) });
        return new Response(JSON.stringify({ id: "seedance_task_ferry_1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/contents/generations/tasks/seedance_task_ferry_1") && method === "GET") {
        return new Response(
          JSON.stringify({
            id: "seedance_task_ferry_1",
            status: "succeeded",
            content: { video_url: "https://cdn.seedance.test/ferry-out.mp4" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://cdn.seedance.test/ferry-out.mp4") {
        return new Response(new Uint8Array(shotBV1Buf), {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
      }
      if (url.includes("/images/edits")) {
        const parts: string[] = [];
        if (init?.body instanceof FormData) {
          for (const [k, v] of init.body.entries()) {
            if (typeof v === "string") {
              parts.push(`${k}=${v}`);
            } else {
              const ab = await v.arrayBuffer();
              const sha = createHash("sha256").update(Buffer.from(ab)).digest("hex");
              parts.push(`${k}=[File:${v.name}:sha=${sha}]`);
            }
          }
        }
        capturedRequests.push({ url, method, bodyText: parts.join("\n") });
        return new Response(JSON.stringify({ data: [{ b64_json: openDockB64 }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected mockFetch call: ${method} ${url}`);
    };

    const queue = new GenerationJobQueue(projects, globalConfig, oauth, mockFetch, 1, 2);

    // These hand-written sheets predate the tail selection. Exercise the real
    // review barrier, then explicitly keep the beats against the current takes.
    const reviewSheet = (shotId: string) => {
      const workspace = projects.openProject(projectId);
      const shot = workspace.shots.find((s) => s.id === shotId)!;
      const { currentDigest } = evaluatePerformanceSheetState(workspace, shot);
      projects.updateShot({
        projectId, shotId,
        performanceSheet: { ...shot.performanceSheet!, dependencyDigest: currentDigest, updatedAt: new Date().toISOString() },
      });
      const reviewed = projects.openProject(projectId);
      const saved = reviewed.shots.find((s) => s.id === shotId)!;
      expect(saved.durationSec).toBe(shot.durationSec);
      expect(saved.trimInSec).toBe(shot.trimInSec);
      expect(saved.trimOutSec).toBe(shot.trimOutSec);
      expect(saved.performanceSheet?.dependencyDigest).toBe(currentDigest);
      expect(saved.performanceSheet?.beats).toEqual(shot.performanceSheet?.beats);
      expect(evaluatePerformanceSheetState(reviewed, saved).status).toBe("ready");
    };
    const unreviewed = queue.preparePlan({ projectId, shotId: shotB.id, kind: "video" });
    expect(unreviewed.canRun).toBe(false);
    expect(unreviewed.blockingReason).toContain("已采用的表演单待复核");
    expect(capturedRequests).toHaveLength(0);
    expect(projects.openProject(projectId).shots.find((s) => s.id === shotB.id)).toMatchObject({
      durationSec: 5, trimInSec: 1, trimOutSec: 3.5,
    });
    reviewSheet(shotB.id);
    reviewSheet(shotC.id);

    // ---- 3A-1. Dispatch REAL Seedance multimodal_ref request for 镜B (露天码头交接钥匙) ----
    const planB = queue.preparePlan({ projectId, shotId: shotB.id, kind: "video" });
    expect(planB.canRun, planB.blockingReason ?? undefined).toBe(true);
    expect(planB.usedPerformanceSheet).toBe(true);
    expect(planB.injectedRefs.map((r) => r.name)).toContain("露天码头");
    expect(planB.injectedRefs.map((r) => r.name)).not.toContain("雨棚");
    expect(planB.continuityDirectives).toEqual(
      expect.arrayContaining([
        expect.stringContaining("露天码头，不回雨棚"),
        expect.stringContaining("灯笼不亮/保持熄灭"),
        expect.stringContaining("钥匙开场由林晚持有，收镜交到沈叔手上"),
      ]),
    );

    const runB = await queue.confirmAndRun(planB);
    expect(runB.ok).toBe(true);
    expect(capturedRequests).toHaveLength(1);
    const seedancePayloadB = capturedRequests[0]!.json as {
      content: Array<{ type: string; text?: string; image_url?: { url: string }; role?: string }>;
    };
    const sentPromptB = seedancePayloadB.content.find((c) => c.type === "text")?.text ?? "";
    const sentImageUrlsB = seedancePayloadB.content
      .filter((c) => c.type === "image_url")
      .map((c) => c.image_url?.url ?? "");

    expect(sentImageUrlsB.some((u) => u.includes(rainCanopyB64))).toBe(false);
    expect(sentImageUrlsB.some((u) => u.includes(openDockB64))).toBe(true);
    expect(sentImageUrlsB.some((u) => u.includes(linWanB64))).toBe(true);
    expect(sentImageUrlsB.some((u) => u.includes(shenShuB64))).toBe(true);
    expect(sentImageUrlsB.some((u) => u.includes(brassKeyB64))).toBe(true);

    expect(sentPromptB).toContain("露天码头，不回雨棚");
    expect(sentPromptB).toContain("灯笼不亮/保持熄灭");
    expect(sentPromptB).toContain("钥匙开场由林晚持有，收镜交到沈叔手上");
    expect(sentPromptB).toContain("钥匙从林晚交到沈叔手上");
    expect(sentPromptB).not.toContain("场景「雨棚」");

    const jobRowB = projects.openProject(projectId).jobs.find((j) => j.id === runB.job.id)!;
    const snapB = JSON.parse(jobRowB.providerSnapshot) as LockedProviderSnapshot;
    expect(snapB.requestSnapshot?.sentReferenceItems.map((r) => r.label)).toEqual(
      expect.arrayContaining(["林晚", "沈叔", "露天码头", "钥匙"]),
    );
    expect(snapB.requestSnapshot?.sentReferenceItems.some((r) => r.label === "雨棚")).toBe(false);
    expect(snapB.requestSnapshot?.upstreamAdoptedTake?.shotId).toBe(shotA.id);
    expect(snapB.requestSnapshot?.upstreamAdoptedTake?.sameZone).toBe(false);
    expect(snapB.requestSnapshot?.upstreamAdoptedTake?.usedTailAnchor).toBe(false);

    // ---- 3A-2. Dispatch REAL Seedance multimodal_ref request for 镜C (沈叔持钥匙目送) ----
    const planC = queue.preparePlan({ projectId, shotId: shotC.id, kind: "video" });
    expect(planC.canRun, planC.blockingReason ?? undefined).toBe(true);
    expect(planC.usedPerformanceSheet).toBe(true);
    expect(planC.upstreamAdoptedTake?.shotId).toBe(shotB.id);
    expect(planC.upstreamAdoptedTake?.takeId).toBe(takeBV1.id);
    expect(planC.upstreamAdoptedTake?.trimInSec).toBe(1.0);
    expect(planC.upstreamAdoptedTake?.trimOutSec).toBe(3.5);
    expect(planC.upstreamAdoptedTake?.sameZone).toBe(true);
    expect(planC.upstreamAdoptedTake?.usedTailAnchor).toBe(true);
    expect(planC.upstreamAdoptedTake?.seamStatus).toBe("aligned");

    const runC = await queue.confirmAndRun(planC);
    expect(runC.ok).toBe(true);
    const seedancePayloadC = capturedRequests[1]!.json as {
      content: Array<{ type: string; text?: string; image_url?: { url: string } }>;
    };
    const sentPromptC = seedancePayloadC.content.find((c) => c.type === "text")?.text ?? "";
    const sentImageUrlsC = seedancePayloadC.content
      .filter((c) => c.type === "image_url")
      .map((c) => c.image_url?.url ?? "");

    expect(sentImageUrlsC.some((u) => u.includes(rainCanopyB64))).toBe(false);
    expect(sentImageUrlsC.some((u) => u.includes(openDockB64))).toBe(true);
    expect(sentImageUrlsC.some((u) => u.includes(shenShuB64))).toBe(true);
    expect(sentImageUrlsC.some((u) => u.includes(brassKeyB64))).toBe(true);
    expect(sentPromptC).toContain("露天码头，不回雨棚");
    expect(sentPromptC).toContain("灯笼不亮/保持熄灭");
    expect(sentPromptC).toContain("钥匙始终由沈叔持有");
    expect(sentPromptC).toContain("采用区间 1.00–3.50s");

    const jobRowC = projects.openProject(projectId).jobs.find((j) => j.id === runC.job.id)!;
    const snapC = JSON.parse(jobRowC.providerSnapshot) as LockedProviderSnapshot;
    expect(snapC.requestSnapshot?.upstreamAdoptedTake?.takeId).toBe(takeBV1.id);
    expect(snapC.requestSnapshot?.upstreamAdoptedTake?.trimInSec).toBe(1.0);
    expect(snapC.requestSnapshot?.upstreamAdoptedTake?.trimOutSec).toBe(3.5);

    // ---- 3A-3. OpenAI Image request for 镜B attaches 露天码头 and NEVER 雨棚 ----
    const planBImg = queue.preparePlan({ projectId, shotId: shotB.id, kind: "image" });
    expect(planBImg.canRun).toBe(true);
    const runBImg = await queue.confirmAndRun(planBImg);
    expect(runBImg.ok).toBe(true);
    const imgBody = capturedRequests[2]!.bodyText;
    const canopySha = createHash("sha256").update(rainCanopyBuf).digest("hex");
    const dockSha = createHash("sha256").update(openDockBuf).digest("hex");
    expect(imgBody).toContain(dockSha);
    expect(imgBody).not.toContain(canopySha);

    // ---- 3B. Flow Prompt & External Pack Export carry exact concrete directives & zero 雨棚 SHA leak ----
    const wsForFlow = projects.openProject(projectId);
    const flowB = formatFlowPromptForShot({
      workspace: wsForFlow,
      shot: wsForFlow.shots.find((s) => s.id === shotB.id)!,
      mode: "performance_sheet",
    });
    expect(flowB.prompt).toContain("露天码头，不回雨棚");
    expect(flowB.prompt).toContain("灯笼不亮/保持熄灭");
    expect(flowB.prompt).toContain("钥匙开场由林晚持有，收镜交到沈叔手上");
    expect(flowB.prompt).not.toContain("场景：雨棚");

    const flowC = formatFlowPromptForShot({
      workspace: wsForFlow,
      shot: wsForFlow.shots.find((s) => s.id === shotC.id)!,
      mode: "performance_sheet",
    });
    expect(flowC.prompt).toContain("钥匙始终由沈叔持有");

    const packOutRoot = path.join(base, "flow-pack");
    expect(exportExternalShotPack({ workspace: wsForFlow, projectDir: wsForFlow.dirPath,
      episodeId: epId, targetDir: packOutRoot }).message).toContain("待复核");
    reviewSheet(shotA.id);
    const packRes = exportExternalShotPack({
      workspace: projects.openProject(projectId),
      projectDir: wsForFlow.dirPath,
      episodeId: epId,
      targetDir: packOutRoot,
    });
    expect(packRes.ok, packRes.message).toBe(true);
    const manifest = readExternalPackManifest(packRes.outputDir!);
    const manifestShotB = manifest?.shots.find((s) => s.shotId === shotB.id);
    expect(manifestShotB?.referenceAssetShas.some((s) => s.includes("露天码头"))).toBe(true);
    expect(manifestShotB?.referenceAssetShas.some((s) => s.includes("雨棚"))).toBe(false);

    // ---- 3C. Unsupported reference model/mode MUST block with explicit reason and 0 HTTP calls! ----
    const callsBeforeBlockTests = capturedRequests.length;

    projects.updateShot({ projectId, shotId: shotB.id, videoGenMode: "first_frame" });
    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: comfyImgProv.id, modelId: "flux-dev" },
      video: { source: "provider", sourceId: klingProv.id, modelId: "kling-v2-1" },
      tts: null,
    });
    const blockedKling = queue.preparePlan({ projectId, shotId: shotB.id, kind: "video" });
    expect(blockedKling.canRun).toBe(false);
    expect(blockedKling.blockingReason).toContain("防静默丢图已拦截提交");
    expect(blockedKling.blockingReason).toContain("露天码头");
    await expect(queue.confirmAndRun(blockedKling)).rejects.toThrow("防静默丢图已拦截提交");

    globalConfig.updateRouting({
      script: null,
      image: { source: "provider", sourceId: comfyImgProv.id, modelId: "flux-dev" },
      video: { source: "provider", sourceId: seedanceProv.id, modelId: "doubao-seedance-2-0-260128" },
      tts: null,
    });
    const blockedSeedanceSingle = queue.preparePlan({ projectId, shotId: shotB.id, kind: "video" });
    expect(blockedSeedanceSingle.canRun).toBe(false);
    expect(blockedSeedanceSingle.blockingReason).toContain("multimodal_ref");

    const blockedComfyImg = queue.preparePlan({ projectId, shotId: shotB.id, kind: "image" });
    expect(blockedComfyImg.canRun).toBe(false);
    expect(blockedComfyImg.blockingReason).toContain("仅支持上传 1 张主参考图");
    expect(blockedComfyImg.blockingReason).toContain("防静默丢图已拦截提交");

    expect(capturedRequests).toHaveLength(callsBeforeBlockTests);

    // ---- 3E. Upstream take switch marks ONLY dependent downstream seam needs_review & preserves ALL selected takes! ----
    projects.importShotTakeFromPath({
      projectId,
      shotId: shotC.id,
      kind: "video",
      sourceFilePath: shotCV1Path,
      durationSec: 4.0,
    });
    projects.updateShot({
      projectId,
      shotId: shotC.id,
      endFrameMediaPath: "assets/locked-end-c.png",
    });
    const wsBeforeSwitch = projects.openProject(projectId);
    const shotCBeforeSwitch = wsBeforeSwitch.shots.find((s) => s.id === shotC.id)!;
    const origCSelectedVideo = shotCBeforeSwitch.selectedVideoTakeId;
    const origCSelectedImage = shotCBeforeSwitch.selectedImageTakeId;
    const origCEndFrame = shotCBeforeSwitch.endFrameMediaPath;
    expect(origCSelectedVideo).toBeTruthy();
    expect(origCSelectedImage).toBeTruthy();

    const preSwitchPlanC = queue.preparePlan({ projectId, shotId: shotC.id, kind: "video" });

    projects.importShotTakeFromPath({
      projectId,
      shotId: shotB.id,
      kind: "video",
      sourceFilePath: shotBV2Path,
      durationSec: 5.0,
      preserveExistingSelection: true,
    });
    const takesB = projects
      .openProject(projectId)
      .takes.filter((t) => t.shotId === shotB.id && t.kind === "video")
      .sort((a, b) => a.versionNumber - b.versionNumber);
    const takeBV2 = takesB[takesB.length - 1]!;
    expect(takeBV2.id).not.toBe(takeBV1.id);

    projects.selectTake({ projectId, shotId: shotB.id, takeId: takeBV2.id, kind: "video" });

    const wsAfterSwitch = projects.openProject(projectId);
    const shotCAfterSwitch = wsAfterSwitch.shots.find((s) => s.id === shotC.id)!;
    const shotAAfterSwitch = wsAfterSwitch.shots.find((s) => s.id === shotA.id)!;

    expect(shotCAfterSwitch.performanceSheet?.upstreamSeam?.status).toBe("needs_review");
    expect(shotCAfterSwitch.selectedVideoTakeId).toBe(origCSelectedVideo);
    expect(shotCAfterSwitch.selectedImageTakeId).toBe(origCSelectedImage);
    expect(shotCAfterSwitch.endFrameMediaPath).toBe(origCEndFrame);
    expect(shotAAfterSwitch.performanceSheet?.upstreamSeam).toBeUndefined();

    const postSwitchPlanC = queue.preparePlan({ projectId, shotId: shotC.id, kind: "video" });
    expect(postSwitchPlanC.upstreamAdoptedTake?.seamStatus).toBe("needs_review");
    expect(postSwitchPlanC.modelPolicyNotice).toContain("待复核");
    const drift = detectGenerationPlanDrift(wsAfterSwitch, preSwitchPlanC);
    expect(drift.drifted).toBe(true);
    expect(drift.reasons).toContain("上一镜采用版本/接缝状态");
  });
});
