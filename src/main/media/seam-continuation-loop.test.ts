import { snapshotSeamEpisode, undoSeamAdoption } from "../storage/seam-adoption-history";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveActiveVisualTake } from "../../shared/media-selection";
import { auditEpisodeSeamsContinuity } from "../../shared/seam-continuity-audit";
import { resolveSeamHandoffCompatibility } from "../../shared/seam-continuation-planner";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { GenerationJobQueue } from "../jobs/job-queue";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { saveEpisodeBgmCues } from "../storage/bgm-cues-store";
import { BASE_FFMPEG } from "./ffmpeg-presets";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { probeFileDurationSec } from "./motion-filters";
import { renderSeamCandidateComparisonPreview } from "./seam-clip-extractor";
import { analyzeSeamContinuationTask, exportSeamContinuationFlowPack } from "./seam-continuation-pack";
import {
  adoptSeamContinuationCandidate,
  importSeamContinuationCandidate,
  submitSeamContinuationViaApi,
} from "./seam-continuation-service";

const tempDirs: string[] = [];
const openProjectStores: ProjectStore[] = [];
const openGlobalStores: GlobalConfigStore[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

function createTrackedEnv() {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-seam-loop-"));
  tempDirs.push(base);
  const projects = new ProjectStore(path.join(base, "ws"));
  const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
  openProjectStores.push(projects);
  openGlobalStores.push(globalConfig);
  return { base, projects, globalConfig };
}

afterEach(() => {
  while (openProjectStores.length > 0) {
    try { openProjectStores.pop()!.closeAll(); } catch { /* ignore */ }
  }
  while (openGlobalStores.length > 0) {
    try { openGlobalStores.pop()!.close(); } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makePng(ffmpegPath: string, outPath: string, hexColor: string): Promise<void> {
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG, "-f", "lavfi", "-i", `color=c=${hexColor}:s=96x96:d=0.1`, "-frames:v", "1", outPath,
  ]);
}

async function makeSolidMp4(ffmpegPath: string, outPath: string, hexColor: string, durSec: number): Promise<void> {
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG, "-f", "lavfi", "-i", `color=c=${hexColor}:s=160x90:r=24:d=${durSec}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", outPath,
  ]);
}

async function makeTwoPhaseMp4(ffmpegPath: string, outPath: string, adoptedHex: string, discardedHex: string): Promise<void> {
  // 0.0-2.6s adopted green, 2.6-4.0s discarded red so trim [0, 2.5s] MUST NEVER emit red!
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `color=c=${adoptedHex}:s=160x90:r=24:d=2.6`,
    "-f", "lavfi", "-i", `color=c=${discardedHex}:s=160x90:r=24:d=1.4`,
    "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]",
    "-map", "[v]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", outPath,
  ]);
}

async function sampleCenterRgb(ffmpegPath: string, mediaAbs: string, seekEndTail = false): Promise<[number, number, number]> {
  const raw = `${mediaAbs}.${seekEndTail ? "tail" : "head"}.rgb`;
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    ...(seekEndTail ? ["-sseof", "-0.1"] : []),
    "-i", mediaAbs, "-vf", "scale=1:1:flags=area", "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", raw,
  ]);
  const buf = readFileSync(raw);
  return [buf[0] ?? 0, buf[1] ?? 0, buf[2] ?? 0];
}

describe("《最后一班渡船》第 15→16 镜「看接缝 → 生成接续片段」V1 全闭环", () => {
  it("验证余量检出、裁剪尾段不泄漏、Flow Ingredients 排旧区、Seedance 互斥、回流双边对比与替换/插入局部采用", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const ffmpegPath = ff.ffmpegPath!;

    const { base, projects, globalConfig } = createTrackedEnv();
    const created = projects.createProject({ name: "最后一班渡船", aspectRatio: "16:9", stylePreset: "电影写实雨夜" });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;

    // 1. Seed locked assets with real PNGs (雨棚 vs 露天码头 + 林晚 + 沈叔 + 铜钥匙)
    const canopyPng = path.join(base, "canopy.png");
    const dockPng = path.join(base, "dock.png");
    const linPng = path.join(base, "lin.png");
    const shenPng = path.join(base, "shen.png");
    const keyPng = path.join(base, "key.png");
    await Promise.all([
      makePng(ffmpegPath, canopyPng, "#dd2222"),
      makePng(ffmpegPath, dockPng, "#11aa55"),
      makePng(ffmpegPath, linPng, "#3366cc"),
      makePng(ffmpegPath, shenPng, "#886644"),
      makePng(ffmpegPath, keyPng, "#ddaa11"),
    ]);

    const astCanopy = projects.createAsset({ projectId, kind: "scene", name: "雨棚", description: "候船铁皮雨棚" });
    const astDock = projects.createAsset({ projectId, kind: "scene", name: "露天码头", description: "湿滑青石板露天码头" });
    const astLin = projects.createAsset({ projectId, kind: "character", name: "林晚" });
    const astShen = projects.createAsset({ projectId, kind: "character", name: "沈叔" });
    const astKey = projects.createAsset({ projectId, kind: "prop", name: "铜钥匙" });

    for (const [asset, png] of [
      [astCanopy, canopyPng], [astDock, dockPng], [astLin, linPng], [astShen, shenPng], [astKey, keyPng],
    ] as const) {
      projects.importAssetImageFromPath({ projectId, assetId: asset.id, sourceFilePath: png });
      projects.toggleAssetLock(projectId, asset.id);
    }

    // 2. Build 16 shots (1..14 in 雨棚, 15..16 in 露天码头) with Scene 2 holding both canopy & dock refs to test filtering
    const twoPhase15Mp4 = path.join(base, "shot15_two_phase.mp4");
    const shot16OrigMp4 = path.join(base, "shot16_orig.mp4");
    const blueOtherMp4 = path.join(base, "other_shot.mp4");
    const apiReturnMp4 = path.join(base, "api_return_angle.mp4");
    const returnHandoverMp4 = path.join(base, "flow_return_handover.mp4");
    await Promise.all([
      makeTwoPhaseMp4(ffmpegPath, twoPhase15Mp4, "#00cc44", "#dd2222"),
      makeSolidMp4(ffmpegPath, shot16OrigMp4, "#666699", 3.0),
      makeSolidMp4(ffmpegPath, blueOtherMp4, "#223344", 2.0),
      makeSolidMp4(ffmpegPath, apiReturnMp4, "#33aacc", 3.2),
      makeSolidMp4(ffmpegPath, returnHandoverMp4, "#2277ff", 2.5),
    ]);

    const scene1Id = created.scenes[0]!.id;
    let scene2Id = "";
    projects.withProjectDb(projectId, (db) => {
      scene2Id = "sc_open_dock_2";
      db.run(`UPDATE scenes SET title = '场1：雨棚', location_asset_id = ?, location_zone_id = 'zone_canopy', location_zone_label = '雨棚' WHERE id = ?`, astCanopy.id, scene1Id);
      db.run(
        `INSERT INTO scenes (id, episode_id, order_index, title, location_asset_id, location_zone_id, location_zone_label, scene_ref_asset_ids_json, summary)
         VALUES (?, ?, 1, '场2：露天码头', ?, 'zone_open_dock', '露天码头', ?, '露天渡口交接与目送')`,
        scene2Id, epId, astDock.id, JSON.stringify([astCanopy.id, astDock.id]),
      );
    });

    const shot1 = created.shots[0]!;
    projects.updateShot({ projectId, shotId: shot1.id, title: "镜 01 · 雨棚起手", durationSec: 2, characterAssetIds: [astLin.id] });
    projects.importShotTakeFromPath({ projectId, shotId: shot1.id, kind: "video", sourceFilePath: blueOtherMp4 });

    for (let i = 2; i <= 14; i += 1) {
      const sh = projects.createShot({ projectId, episodeId: epId, sceneId: scene1Id });
      projects.updateShot({ projectId, shotId: sh.id, title: `镜 ${String(i).padStart(2, "0")} · 雨棚戏`, durationSec: 2 });
      projects.importShotTakeFromPath({ projectId, shotId: sh.id, kind: "video", sourceFilePath: blueOtherMp4 });
    }

    const shot15 = projects.createShot({ projectId, episodeId: epId, sceneId: scene2Id });
    projects.updateShot({
      projectId, shotId: shot15.id, title: "镜 15 · 露天码头递钥起势",
      durationSec: 2.5, trimInSec: 0, trimOutSec: 2.5,
      characterAssetIds: [astLin.id], propAssetIds: [astKey.id],
      performanceSheet: {
        intent: "林晚站在露天码头抬起铜钥匙", openingState: "",
        beats: [{ order: 1, timeRange: "0.0-2.5s", action: "林晚走到露天码头，右手握着铜钥匙准备递出" }],
        keepConstraints: ["不回雨棚", "铁灯笼不亮"], endingState: "林晚仍持铜钥匙正要递向沈叔",
        continuityIn: {
          locationZoneId: "zone_open_dock", locationZoneLabel: "露天码头", excludedZoneLabels: ["雨棚"],
          lights: [{ fixture: "铁灯笼", state: "unlit" }],
          propHolders: [{ propName: "铜钥匙", holder: "林晚", hand: "right" }],
        },
        continuityOut: {
          locationZoneId: "zone_open_dock", locationZoneLabel: "露天码头", excludedZoneLabels: ["雨棚"],
          lights: [{ fixture: "铁灯笼", state: "unlit" }],
          propHolders: [{ propName: "铜钥匙", holder: "林晚", hand: "right" }],
        },
        sourceMode: "ai", providerSummary: "test", dependencyDigest: "", updatedAt: new Date().toISOString(),
      },
    });
    projects.importShotTakeFromPath({ projectId, shotId: shot15.id, kind: "video", sourceFilePath: twoPhase15Mp4 });

    const shot16 = projects.createShot({ projectId, episodeId: epId, sceneId: scene2Id });
    projects.updateShot({
      projectId, shotId: shot16.id, title: "镜 16 · 沈叔握钥目送反应",
      scale: "近景", durationSec: 3, trimInSec: 0, trimOutSec: 3,
      dialogue: "一路顺风。", subtitle: "一路顺风。",
      characterAssetIds: [astShen.id], propAssetIds: [astKey.id],
      performanceSheet: {
        intent: "沈叔接过钥匙后的反应特写", openingState: "",
        beats: [{ order: 1, timeRange: "0.0-3.0s", action: "沈叔左掌握住铜钥匙抬头目送" }],
        keepConstraints: ["不回雨棚", "铁灯笼不亮"], endingState: "沈叔握钥目送渡船",
        continuityIn: {
          locationZoneId: "zone_open_dock", locationZoneLabel: "露天码头", excludedZoneLabels: ["雨棚"],
          lights: [{ fixture: "铁灯笼", state: "unlit" }],
          characters: [{ characterName: "沈叔", position: "画面右侧", facing: "左前林晚方向" }],
          propHolders: [{ propName: "铜钥匙", holder: "沈叔", hand: "left" }],
        },
        sourceMode: "ai", providerSummary: "test", dependencyDigest: "", updatedAt: new Date().toISOString(),
      },
    });
    projects.importShotTakeFromPath({ projectId, shotId: shot16.id, kind: "video", sourceFilePath: shot16OrigMp4 });
    // Re-apply trimOutSec=2.5 on shot15 because importShotTakeFromPath sets full video duration; keep 2.5s trim + 4.0s source!
    projects.updateShot({ projectId, shotId: shot15.id, trimInSec: 0, trimOutSec: 2.5 });
    const cutTimeSec = 14 * 2 + 2.5;
    projects.withProjectDb(projectId, (db) => {
      db.run(
        `UPDATE episodes SET subtitle_cues_json = ? WHERE id = ?`,
        JSON.stringify([
          { id: "sub_pre", startSec: 2.0, endSec: 4.0, text: "前段台词" },
          { id: "sub_post", startSec: cutTimeSec + 0.5, endSec: cutTimeSec + 2.5, text: "一路顺风。" },
        ]),
        epId,
      );
    });
    saveEpisodeBgmCues(projects, {
      projectId, episodeId: epId,
      bgmCues: [{ id: "bgm_dock", startShotIndex: 14, endShotIndex: 15, assetId: null, mood: "阴雨码头", startOffsetSec: 0, volumeDb: -16, fadeInSec: 0.5, fadeOutSec: 0.5 }],
    });

    // Assertion 1: Spare tail detection & insert_bridge recommendation for 15->16 handover gap
    const analysis = await analyzeSeamContinuationTask({ projects, globalConfig }, { projectId, episodeId: epId, prevShotId: shot15.id, nextShotId: shot16.id });
    expect(analysis.prevShotIndex).toBe(15);
    expect(analysis.nextShotIndex).toBe(16);
    expect(analysis.canFixWithoutGeneration).toBe(true);
    expect(analysis.sparePrevTailSec).toBeGreaterThanOrEqual(1.4);
    expect(analysis.recommendedStrategy).toBe("insert_bridge");
    expect(analysis.recommendedPlacement).toBe("insert_between");
    expect(analysis.groundedRefs.some((r) => r.name === "露天码头")).toBe(true);
    expect(analysis.groundedRefs.some((r) => r.name === "雨棚")).toBe(false);

    // Assertion 2: Tail clip & frame extraction strictly stop at trimOutSec (green, NEVER discarded red past 2.6s)
    const packDirRoot = path.join(base, "packs");
    const extendPack = await exportSeamContinuationFlowPack({ projects, globalConfig }, {
      projectId, episodeId: epId, prevShotId: shot15.id, nextShotId: shot16.id,
      strategy: "extend_tail", placement: "replace_next", handoffTarget: "flow_extend",
      targetDir: path.join(packDirRoot, "extend"),
    });
    expect(extendPack.ok).toBe(true);
    const tailClipFile = extendPack.packedFiles!.find((f) => f.endsWith(".mp4"))!;
    const tailRgb = await sampleCenterRgb(ffmpegPath, tailClipFile, true);
    expect(tailRgb[1]).toBeGreaterThan(150);
    expect(tailRgb[0]).toBeLessThan(70);

    // Assertion 3: 15->16「完整递钥匙」Flow Ingredients pack filters out 雨棚 + zero prompt contradictions + honest Flow status
    const blockedContradiction = await exportSeamContinuationFlowPack({ projects, globalConfig }, {
      projectId, episodeId: epId, prevShotId: shot15.id, nextShotId: shot16.id,
      strategy: "insert_bridge", placement: "insert_between", handoffTarget: "flow_ingredients",
      promptOverride: "林晚在雨棚下把铁灯笼点亮亮起再递出铜钥匙。",
      targetDir: path.join(packDirRoot, "bad"),
    });
    expect(blockedContradiction.ok).toBe(false);
    expect(blockedContradiction.message).toContain("矛盾");

    const ingredientsPack = await exportSeamContinuationFlowPack({ projects, globalConfig }, {
      projectId, episodeId: epId, prevShotId: shot15.id, nextShotId: shot16.id,
      strategy: "insert_bridge", placement: "insert_between", handoffTarget: "flow_ingredients",
      actionBeat: "露天码头夜雨下，林晚右手递出铜钥匙，沈叔左掌接稳，一镜内完成交接",
      targetDir: path.join(packDirRoot, "ing"),
    });
    expect(ingredientsPack.ok).toBe(true);
    expect(ingredientsPack.candidate?.status).toBe("packed_awaiting_manual_flow");
    const packedUploadNames = readdirSync(path.join(ingredientsPack.outputDir!, "上传素材"));
    expect(packedUploadNames.some((n) => n.includes("露天码头"))).toBe(true);
    expect(packedUploadNames.some((n) => n.includes("林晚"))).toBe(true);
    expect(packedUploadNames.some((n) => n.includes("沈叔"))).toBe(true);
    expect(packedUploadNames.some((n) => n.includes("铜钥匙"))).toBe(true);
    expect(packedUploadNames.some((n) => n.includes("雨棚"))).toBe(false);
    const compiledTxt = readFileSync(ingredientsPack.promptFilePath!, "utf8");
    expect(compiledTxt).toContain("露天码头");
    expect(compiledTxt).toContain("不回雨棚");
    expect(compiledTxt).toContain("铁灯笼保持熄灭");
    expect(compiledTxt).toContain("林晚右手递出");

    // Assertion 4: Seedance mutual exclusion & API candidate-only submit + Kling multi-ref guard
    const seedCompatExt = resolveSeamHandoffCompatibility({
      strategy: "extend_tail", handoffTarget: "api", sameZone: true, excludedPrevFromNext: false,
      hasPrevVideo: true, hasNextVideo: true, hasGroundedRefs: true, protocol: "seedance-video", modelId: "doubao-seedance-2-0", durationSec: 4,
    });
    expect(seedCompatExt.effectiveVideoGenMode).toBe("first_last");
    expect(seedCompatExt.includeLockedRefs).toBe(false); // Never mix first_last & ref_images on Seedance!

    const klingBlocked = resolveSeamHandoffCompatibility({
      strategy: "insert_bridge", handoffTarget: "api", sameZone: true, excludedPrevFromNext: false,
      hasPrevVideo: true, hasNextVideo: true, hasGroundedRefs: true, protocol: "kling-video", modelId: "kling-v2-1", durationSec: 4,
    });
    expect(klingBlocked.blockingReason).toContain("不支持多参考图");

    globalConfig.saveProvider({ id: "prov_seed", name: "Seedance", protocol: "seedance-video", baseUrl: "https://ark.example.com/api/v3", models: ["doubao-seedance-2-0"], apiKey: "k_test", enabled: true });
    const seed = globalConfig.getProviderCredentials("prov_seed", "catalog");
    expect(seed).toBeTruthy();
    expect(globalConfig.saveProviderModelsIfUnchanged(seed!, ["doubao-seedance-2-0"])).toBe(true);
    globalConfig.updateRouting({ script: null, image: null, video: { source: "provider", sourceId: "prov_seed", modelId: "doubao-seedance-2-0" }, tts: null });
    const fakeMp4 = readFileSync(apiReturnMp4);
    const oauth = new OAuthManager(globalConfig, async () => undefined);
    const stubFetch: typeof fetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.endsWith("/contents/generations/tasks")) return new Response(JSON.stringify({ id: "task_seam_1" }), { status: 200 });
      if (u.includes("/contents/generations/tasks/task_seam_1")) return new Response(JSON.stringify({ status: "succeeded", content: { video_url: "https://cdn.example.com/seam.mp4" } }), { status: 200 });
      return new Response(new Uint8Array(fakeMp4), { status: 200 });
    });
    const queue = new GenerationJobQueue(projects, globalConfig, oauth, stubFetch, 1, 5);
    // Simulate another task returning on this shot before the seam continuation consumes its own result.
    const run = queue.confirmAndRunSeamPlan.bind(queue);
    let expectedSeamTake: string | undefined;
    vi.spyOn(queue, "confirmAndRunSeamPlan").mockImplementation(async (plan, approve) => {
      const result = await run(plan, approve);
      expectedSeamTake = result.takeId;
      projects.importShotTakeFromPath({
        projectId, shotId: shot16.id, kind: "video", sourceFilePath: returnHandoverMp4, preserveExistingSelection: true,
      });
      return result;
    });
    const shot16SelectedBeforeApi = projects.openProject(projectId).shots.find((s) => s.id === shot16.id)!.selectedVideoTakeId;
    const approve = vi.fn(async () => true);
    const apiSubmit = await submitSeamContinuationViaApi({ projects, globalConfig, jobQueue: queue, approve }, {
      projectId, episodeId: epId, prevShotId: shot15.id, nextShotId: shot16.id,
      strategy: "new_angle", placement: "replace_next",
      actionBeat: "多参考重拍递钥匙反应切入",
    });
    expect(apiSubmit.ok, apiSubmit.message).toBe(true);
    expect(approve).toHaveBeenCalledOnce();
    expect(expectedSeamTake).toBeTruthy();
    expect(apiSubmit.candidate?.candidateTakeId).toBe(expectedSeamTake);
    expect(apiSubmit.candidate?.status).toBe("returned_candidate");
    expect(apiSubmit.workspace!.shots.find((s) => s.id === shot16.id)!.selectedVideoTakeId).toBe(shot16SelectedBeforeApi);

    // Assertion 5: Drop-folder scan ignores temp files, preserves adopted takes, and renders A/B previews
    writeFileSync(path.join(ingredientsPack.dropDir!, "partial.mp4.crdownload"), "partial");
    copyFileSync(returnHandoverMp4, path.join(ingredientsPack.dropDir!, "递钥匙回片.mp4"));
    const importedBridge = await importSeamContinuationCandidate({ projects }, {
      projectId, episodeId: epId, prevShotId: shot15.id, nextShotId: shot16.id,
      candidateId: ingredientsPack.candidate!.id,
      strategy: "insert_bridge", placement: "insert_between", handoffTarget: "flow_ingredients",
      scanDropDir: ingredientsPack.dropDir!,
    });
    expect(importedBridge.ok).toBe(true);
    expect(importedBridge.candidate?.status).toBe("returned_candidate");
    const wsAfterDrop = importedBridge.workspace!;
    expect(wsAfterDrop.shots.filter((s) => s.episodeId === epId)).toHaveLength(16);
    expect(wsAfterDrop.shots.find((s) => s.id === shot15.id)!.selectedVideoTakeId).not.toBeNull();
    expect(wsAfterDrop.shots.find((s) => s.id === shot16.id)!.selectedVideoTakeId).toBe(shot16SelectedBeforeApi);

    const abPreview = await renderSeamCandidateComparisonPreview({
      workspace: wsAfterDrop, projectDir: wsAfterDrop.dirPath, episodeId: epId,
      prevShotId: shot15.id, nextShotId: shot16.id, placement: "insert_between",
      candidateMediaPath: importedBridge.candidate!.mediaPath!, candidateDurationSec: importedBridge.candidate!.durationSec,
    });
    expect(abPreview.ok).toBe(true);
    expect(abPreview.originalMediaPath?.startsWith("exports/.seam-previews/")).toBe(true);
    expect(abPreview.candidateMediaPath?.startsWith("exports/.seam-previews/")).toBe(true);
    expect(existsSync(path.join(wsAfterDrop.dirPath, abPreview.originalMediaPath!))).toBe(true);
    expect(existsSync(path.join(wsAfterDrop.dirPath, abPreview.candidateMediaPath!))).toBe(true);
    expect(await probeFileDurationSec(path.join(wsAfterDrop.dirPath, abPreview.candidateMediaPath!), "video")).toBeGreaterThan(1.5);

    const renderGrade = (level: "episode" | "shot") => renderSeamCandidateComparisonPreview({
      workspace: {
        ...wsAfterDrop,
        episodes: wsAfterDrop.episodes.map(ep => ep.id === epId && level === "episode"
          ? { ...ep, colorGradePreset: "warm_ancient" as const } : ep),
        shots: wsAfterDrop.shots.map(item => item.id === shot16.id && level === "shot"
          ? { ...item, colorGradePreset: "warm_ancient" as const } : item),
      }, projectDir: wsAfterDrop.dirPath, episodeId: epId,
      prevShotId: shot15.id, nextShotId: shot16.id, placement: "insert_between",
      candidateMediaPath: importedBridge.candidate!.mediaPath!, candidateDurationSec: importedBridge.candidate!.durationSec,
    });
    const newGrade = await renderGrade("episode");
    const localGrade = await renderGrade("shot");
    expect(newGrade.ok, newGrade.message).toBe(true);
    expect(localGrade.ok, localGrade.message).toBe(true);
    expect(new Set([abPreview.candidateMediaPath, newGrade.candidateMediaPath, localGrade.candidateMediaPath]).size).toBe(3);

    // Assertion 6: Local adoption replace_next switches only shot 16 video, keeps dialogue/subtitle & count=16, resets pending_watch
    const replace = { projectId, episodeId: epId, nextShotId: shot16.id, candidateId: apiSubmit.candidate!.id, keepOriginalAudio: true };
    const snapshot = () => snapshotSeamEpisode(projects, projectId, epId);
    const otherEpisode = projects.createEpisode(projectId);
    const otherScene = projects.openProject(projectId).scenes.find((s) => s.episodeId === otherEpisode.id)!;
    const otherShot = projects.createShot({ projectId, episodeId: otherEpisode.id, sceneId: otherScene.id });
    const beforeReplace = snapshot();
    expect((await adoptSeamContinuationCandidate({ projects }, { ...replace, episodeId: otherEpisode.id })).ok).toBe(false);
    projects.withProjectDb(projectId, (db) => db.exec(`
      CREATE TRIGGER fail_seam BEFORE UPDATE OF is_selected ON takes
      WHEN (SELECT native_audio_enabled FROM shots WHERE id = OLD.shot_id) = 0
      BEGIN SELECT RAISE(ABORT, 'injected after audio'); END;`));
    const failed = await adoptSeamContinuationCandidate({ projects }, replace);
    expect(failed.message).toContain("injected after audio");
    expect(snapshot()).toBe(beforeReplace);
    projects.withProjectDb(projectId, (db) => db.exec("DROP TRIGGER fail_seam"));
    const adoptReplace = await adoptSeamContinuationCandidate({ projects }, replace);
    expect(adoptReplace.ok, adoptReplace.message).toBe(true);
    expect(() => undoSeamAdoption(projects, { ...replace, episodeId: otherEpisode.id })).toThrow();
    const wsReplaced = adoptReplace.workspace!;
    expect(wsReplaced.shots.filter((s) => s.episodeId === epId)).toHaveLength(16);
    const shot16Replaced = wsReplaced.shots.find((s) => s.id === shot16.id)!;
    expect(shot16Replaced.selectedVideoTakeId).toBe(apiSubmit.candidate!.candidateTakeId);
    expect(shot16Replaced.selectedVideoTakeId).not.toBe(shot16SelectedBeforeApi);
    expect(shot16Replaced.dialogue).toBe("一路顺风。");
    expect(shot16Replaced.subtitle).toBe("一路顺风。");
    expect(auditEpisodeSeamsContinuity(wsReplaced, epId).seams[14]!.visualStatus).toBe("pending_watch");

    // Assertion 7: insert_between requires explicit shift confirmation, then atomically inserts #16 bridge and shifts #17 & SRT/BGM
    const blockedShift = await adoptSeamContinuationCandidate({ projects }, {
      projectId, episodeId: epId, nextShotId: shot16.id, candidateId: importedBridge.candidate!.id,
      confirmTimelineShift: false,
    });
    expect(blockedShift.ok).toBe(false);
    expect(blockedShift.requiresShiftConfirmation).toBe(true);
    expect(blockedShift.impact!.downstreamShotCount).toBe(1);
    expect(blockedShift.impact!.affectedSubtitleCueCount).toBe(1);
    expect(blockedShift.impact!.affectedBgmCueCount).toBe(1);

    const beforeInsert = snapshot();
    // Same bytes rejected elsewhere cannot bypass the rejection through a new bridge.
    projects.importShotTakeFromPath({
      projectId, shotId: otherShot.id, kind: "video", sourceFilePath: returnHandoverMp4, preserveExistingSelection: true,
    });
    const markRejected = (value: number) => projects.withProjectDb(projectId, (db) =>
      db.run("UPDATE takes SET rejected = ? WHERE shot_id = ? AND media_sha256 = ?", value, otherShot.id, importedBridge.candidate!.mediaSha256));
    expect(markRejected(1).changes).toBe(1);
    const rejectedInsert = await adoptSeamContinuationCandidate({ projects }, {
      projectId, episodeId: epId, nextShotId: shot16.id, candidateId: importedBridge.candidate!.id, confirmTimelineShift: true,
    });
    expect(rejectedInsert.message).toContain("已被拒绝");
    expect(snapshot()).toBe(beforeInsert);
    markRejected(0);
    const confirmedInsert = await adoptSeamContinuationCandidate({ projects }, {
      projectId, episodeId: epId, nextShotId: shot16.id, candidateId: importedBridge.candidate!.id,
      confirmTimelineShift: true, shiftEpisodeSubtitles: true,
    });
    expect(confirmedInsert.ok).toBe(true);
    const wsInserted = confirmedInsert.workspace!;
    const finalEpShots = wsInserted.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex);
    expect(finalEpShots).toHaveLength(17);
    expect(finalEpShots[14]!.id).toBe(shot15.id);
    expect(finalEpShots[15]!.id).toBe(confirmedInsert.insertedShotId);
    expect(finalEpShots[16]!.id).toBe(shot16.id);
    expect(resolveActiveVisualTake(finalEpShots[15]!, wsInserted.takes)?.mediaPath).toBe(importedBridge.candidate!.mediaPath);

    const finalEp = wsInserted.episodes.find((e) => e.id === epId)!;
    expect(finalEp.subtitleCues!.find((c) => c.id === "sub_pre")!.startSec).toBe(2.0); // Pre-cut cue preserved!
    expect(finalEp.subtitleCues!.find((c) => c.id === "sub_post")!.startSec).toBeGreaterThan(cutTimeSec + 2.5); // Post-cut cue shifted by +bridgeDur!
    expect(finalEp.bgmCues![0]!.endShotIndex).toBe(16);
    const finalSeams = auditEpisodeSeamsContinuity(wsInserted, epId).seams;
    expect(finalSeams[14]!.planConflictCheck.status).toBe("consistent");
    expect(finalSeams[14]!.visualStatus).toBe("pending_watch");
    expect(finalSeams[15]!.planConflictCheck.status).toBe("consistent");
    expect(finalSeams[15]!.visualStatus).toBe("pending_watch");

    projects.updateShot({ projectId, shotId: otherShot.id, title: "另一集继续创作" });
    const unrelated = snapshotSeamEpisode(projects, projectId, otherEpisode.id);
    projects.closeAll();
    const insert = { projectId, episodeId: epId, candidateId: importedBridge.candidate!.id };
    expect(() => undoSeamAdoption(projects, { ...insert, episodeId: otherEpisode.id })).toThrow();
    expect(() => undoSeamAdoption(projects, replace)).toThrow(/新工作/);
    projects.withProjectDb(projectId, (db) => {
      db.exec("CREATE TABLE seam_test_dependencies (shot_id TEXT)");
      db.run("INSERT INTO seam_test_dependencies VALUES (?)", confirmedInsert.insertedShotId!);
    });
    expect(() => undoSeamAdoption(projects, insert)).toThrow(/关联数据/);
    projects.withProjectDb(projectId, (db) => db.exec("DROP TABLE seam_test_dependencies"));
    expect(undoSeamAdoption(projects, insert).ok).toBe(true);
    expect(snapshot()).toBe(beforeInsert);
    expect(undoSeamAdoption(projects, replace).ok).toBe(true);
    expect(snapshot()).toBe(beforeReplace);
    expect(snapshotSeamEpisode(projects, projectId, otherEpisode.id)).toBe(unrelated);
    expect(() => undoSeamAdoption(projects, replace)).toThrow();
  }, 120_000);
});
