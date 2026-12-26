import { submitSeamContinuationViaApi } from "./seam-continuation-api";
import type { GenerationPlan } from "../../shared/types/jobs";
import type { GenerationJobQueue } from "../jobs/job-queue";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateEpisodeExportReadiness } from "../../shared/media-selection";
import { evaluateEpisodeScriptSyncStatus, SCRIPT_STALE_ISSUE_SHOT_ID } from "../../shared/script-sync";
import {
  computeEpisodeExportSnapshotDigest,
  deriveEpisodeDeliveryEligibility,
} from "../../shared/studio-truth";
import { createSecretVault } from "../auth/secret-vault";
import { applyDirectorProposalToDb } from "../skills/director-apply-proposal";
import { buildOfflineDirectorProposal } from "../skills/director-prompt";
import { stampDirectorProposalSnapshot } from "../skills/proposal-snapshot";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { runEpisodeContentAndSubtitleQc } from "./content-qc";
import { hasEpisodeReviewSignOff, recordEpisodeReviewSignOff } from "./delivery-journal";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { exportExternalShotPack } from "./external-pack";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { BASE_FFMPEG } from "./ffmpeg-presets";
import { analyzeSeamContinuationTask, exportSeamContinuationFlowPack } from "./seam-continuation-pack";

const tempDirs: string[] = [];
const openProjectStores: ProjectStore[] = [];
const openGlobalStores: GlobalConfigStore[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

function createEnv() {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-v285-blockers-"));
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

const SCRIPT_V1 = [
  "第一场 · 仙魔洞 · 内景 · 夜",
  "李七夜立于残碑前，黑羽自肩头翻卷而起，转身化作阴鸦冲出石窟。",
  "第二场 · 山脊 · 外景 · 夜",
  "黑鸦掠过山脊松林，下方暴雨冲刷碎石。",
].join("\n\n");

const SCRIPT_V2_REWRITTEN = [
  "第一场 · 古渡河滩 · 外景 · 暴雨夜",
  "三鬼爷将少年拖上卵石滩，雨水顺着斗笠滴落，火把在狂风里明灭不定。",
  "第二场 · 河岸木屋 · 内景 · 夜",
  "屋内炭火微亮，少年睁开眼望向窗外雷声。",
].join("\n\n");

describe("v2.8.5 real dogfooding blockers regression", () => {
  it("1. invalidates old shots, old sign-off, formal QC, and formal MP4 export after whole-paragraph script rewrite, and clears after re-split", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const ffmpegPath = ff.ffmpegPath!;

    const { base, projects, globalConfig } = createEnv();
    const created = projects.createProject({ name: "帝霸改稿回归", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;

    projects.updateEpisode({ projectId, episodeId: epId, scriptText: SCRIPT_V1 });
    const wsBeforeApply = projects.openProject(projectId);
    const proposalV1 = stampDirectorProposalSnapshot(
      wsBeforeApply,
      epId,
      buildOfflineDirectorProposal(wsBeforeApply.episodes[0]!.title, SCRIPT_V1),
    );
    const applyResV1 = applyDirectorProposalToDb(projects, { projectId, episodeId: epId, proposal: proposalV1 });
    expect(applyResV1.ok, applyResV1.message).toBe(true);

    // Import real video takes so the episode is fully formal-deliverable on Script V1
    const clipA = path.join(base, "clip_a.mp4");
    const wsSplit = projects.openProject(projectId);
    const sourceDuration = Math.max(4, ...wsSplit.shots.filter((s) => s.episodeId === epId).map((s) => Math.max(s.trimOutSec ?? 0, (s.trimInSec ?? 0) + s.durationSec))) + 0.2;
    await makeSolidMp4(ffmpegPath, clipA, "#224466", sourceDuration);
    for (const shot of wsSplit.shots.filter((s) => s.episodeId === epId)) {
      projects.importShotTakeFromPath({ projectId, shotId: shot.id, kind: "video", sourceFilePath: clipA, durationSec: sourceDuration });
      if (shot.dialogue.trim()) {
        projects.updateShot({ projectId, shotId: shot.id, dialogue: "", subtitle: "", speaker: "", speakerStatus: "none" });
      }
    }

    const wsReady = projects.openProject(projectId);
    expect(evaluateEpisodeScriptSyncStatus(wsReady, epId).isStale).toBe(false);
    expect(evaluateEpisodeExportReadiness(wsReady, epId).canFormalExport).toBe(true);

    const digestV1 = computeEpisodeExportSnapshotDigest(wsReady, epId);
    projects.withProjectDb(projectId, (db) => recordEpisodeReviewSignOff(db, epId, digestV1));
    const wsSigned = projects.openProject(projectId);
    const truthV1 = deriveEpisodeDeliveryEligibility({ workspace: wsSigned, episodeId: epId });
    expect(truthV1.humanReviewed).toBe(true);
    expect(truthV1.canFormalDeliver).toBe(true);
    expect(runEpisodeContentAndSubtitleQc({ workspace: wsSigned, episodeId: epId, humanSignedOff: true }).ok).toBe(true);

    // Whole-paragraph rewrite -> MUST immediately invalidate old shots AND old sign-off!
    const updatedEp = projects.updateEpisode({ projectId, episodeId: epId, scriptText: SCRIPT_V2_REWRITTEN });
    expect(updatedEp.appliedScriptDigest).toBeTruthy();

    const wsRewritten = projects.openProject(projectId);
    const digestV2 = computeEpisodeExportSnapshotDigest(wsRewritten, epId);
    expect(digestV2).not.toBe(digestV1);
    expect(
      projects.withProjectDb(projectId, (db) => hasEpisodeReviewSignOff(db, epId, digestV2)),
    ).toBe(false);

    const syncAfterRewrite = evaluateEpisodeScriptSyncStatus(wsRewritten, epId);
    expect(syncAfterRewrite.isStale).toBe(true);

    const stalePackDir = path.join(base, "stale seam");
    const [prev, next] = wsRewritten.shots
      .filter((shot) => shot.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    const staleSeam = await exportSeamContinuationFlowPack({ projects, globalConfig }, {
      projectId,
      episodeId: epId,
      prevShotId: prev!.id,
      nextShotId: next!.id,
      strategy: "extend_tail",
      placement: "replace_next",
      handoffTarget: "flow_frames",
      targetDir: stalePackDir,
    });
    expect(staleSeam).toMatchObject({ ok: false, message: expect.stringContaining("重新拆镜") });
    expect(existsSync(stalePackDir)).toBe(false);

    const readinessAfterRewrite = evaluateEpisodeExportReadiness(wsRewritten, epId);
    expect(readinessAfterRewrite.canExport).toBe(true);
    expect(readinessAfterRewrite.canFormalExport).toBe(false);
    expect(readinessAfterRewrite.formalBlockingIssues[0]?.shotId).toBe(SCRIPT_STALE_ISSUE_SHOT_ID);

    const truthAfterRewrite = deriveEpisodeDeliveryEligibility({ workspace: wsRewritten, episodeId: epId });
    expect(truthAfterRewrite.humanReviewed).toBe(false);
    expect(truthAfterRewrite.canFormalDeliver).toBe(false);
    expect(truthAfterRewrite.canPreviewExport).toBe(true);
    expect(truthAfterRewrite.eligibility).toBe("preview_only");

    const qcAfterRewrite = runEpisodeContentAndSubtitleQc({
      workspace: wsRewritten,
      episodeId: epId,
      humanSignedOff: true,
    });
    expect(qcAfterRewrite.ok).toBe(false);
    expect(qcAfterRewrite.humanSignedOff).toBe(false);
    expect(qcAfterRewrite.issues.some((i) => i.severity === "error" && i.category === "stale_script_shots")).toBe(true);

    // Formal MP4 export MUST reject and write 0 files; preview export still succeeds!
    const formalOut = path.join(base, "formal_should_fail.mp4");
    const formalRes = await exportEpisodeToMp4({
      workspace: wsRewritten,
      projectDir: wsRewritten.dirPath,
      episodeId: epId,
      outputPath: formalOut,
      exportMode: "formal",
      projects,
    });
    expect(formalRes.ok).toBe(false);
    expect(formalRes.message).toContain("剧本");
    expect(existsSync(formalOut)).toBe(false);

    const previewOut = path.join(base, "preview_still_ok.mp4");
    const previewRes = await exportEpisodeToMp4({
      workspace: wsRewritten,
      projectDir: wsRewritten.dirPath,
      episodeId: epId,
      outputPath: previewOut,
      exportMode: "preview",
      runQc: false,
      projects,
    });
    expect(previewRes.ok, previewRes.message).toBe(true);
    expect(existsSync(previewOut)).toBe(true);

    // Re-splitting for Script V2 clears the stale state cleanly
    const proposalV2 = stampDirectorProposalSnapshot(
      wsRewritten,
      epId,
      buildOfflineDirectorProposal(wsRewritten.episodes[0]!.title, SCRIPT_V2_REWRITTEN),
    );
    const applyResV2 = applyDirectorProposalToDb(projects, { projectId, episodeId: epId, proposal: proposalV2 });
    expect(applyResV2.ok, applyResV2.message).toBe(true);
    expect(evaluateEpisodeScriptSyncStatus(applyResV2.workspace!, epId).isStale).toBe(false);
  });

  it("2. detects already-rewritten legacy v2.8.5 project DBs via applied_director_proposals fallback", () => {
    const { projects } = createEnv();
    const created = projects.createProject({ name: "旧库升级回归", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;

    projects.updateEpisode({ projectId, episodeId: epId, scriptText: SCRIPT_V1 });
    const ws0 = projects.openProject(projectId);
    const prop = stampDirectorProposalSnapshot(ws0, epId, buildOfflineDirectorProposal(ws0.episodes[0]!.title, SCRIPT_V1));
    expect(applyDirectorProposalToDb(projects, { projectId, episodeId: epId, proposal: prop }).ok).toBe(true);

    // Simulate pre-migration-015 DB where applied_script_digest is NULL, while applied_director_proposals holds Script V1 SHA
    projects.withProjectDb(projectId, (db) => {
      db.run(`UPDATE episodes SET applied_script_digest = NULL WHERE id = ?`, epId);
    });

    // Matching script opens clean, then live edit flips stale
    const wsLegacyMatched = projects.openProject(projectId);
    expect(evaluateEpisodeScriptSyncStatus(wsLegacyMatched, epId).isStale).toBe(false);
    expect(wsLegacyMatched.episodes[0]!.appliedScriptDigest).toBeTruthy();

    // Rewriting script directly in DB (as happened in the pre-fix v2.8.5 Linux test!) opens IMMEDIATELY stale
    projects.withProjectDb(projectId, (db) => {
      db.run(`UPDATE episodes SET script_text = ?, applied_script_digest = NULL WHERE id = ?`, SCRIPT_V2_REWRITTEN, epId);
    });
    const wsLegacyRewritten = projects.openProject(projectId);
    expect(evaluateEpisodeScriptSyncStatus(wsLegacyRewritten, epId).isStale).toBe(true);
    expect(deriveEpisodeDeliveryEligibility({ workspace: wsLegacyRewritten, episodeId: epId }).canFormalDeliver).toBe(false);
  });

  it("3. isolates seam packs and requires confirmed frames for target retention, removal and substitution", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const ffmpegPath = ff.ffmpegPath!;

    const { base, projects, globalConfig } = createEnv();
    const created = projects.createProject({ name: "帝霸接缝切模式", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;

    const scenePng = path.join(base, "ridge.png");
    const heroPng = path.join(base, "liqiye.png");
    const vid1 = path.join(base, "shot1.mp4");
    const vid2 = path.join(base, "shot2.mp4");
    await Promise.all([
      makePng(ffmpegPath, scenePng, "#1e3a5f"),
      makePng(ffmpegPath, heroPng, "#5b21b6"),
      runMediaBinary(ffmpegPath, [
        ...BASE_FFMPEG, "-f", "lavfi", "-i", "color=c=blue:s=160x90:r=24:d=3,drawbox=x=0:y=0:w=80:h=90:color=red:t=fill,drawbox=x=0:y=0:w=80:h=90:color=yellow:t=fill:enable='lt(t,1.4)'",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", vid1,
      ]),
      makeSolidMp4(ffmpegPath, vid2, "#065f46", 3.0),
    ]);

    const ridge = projects.createAsset({ projectId, kind: "scene", name: "山脊松林", description: "暴雨夜山脊" });
    const hero = projects.createAsset({ projectId, kind: "character", name: "阴鸦", description: "漆黑羽翼阴鸦" });
    projects.importAssetImageFromPath({ projectId, assetId: ridge.id, sourceFilePath: scenePng });
    projects.importAssetImageFromPath({ projectId, assetId: hero.id, sourceFilePath: heroPng });
    projects.updateAsset({ projectId, assetId: ridge.id, lockedRef: true });
    projects.updateAsset({ projectId, assetId: hero.id, lockedRef: true });

    projects.withProjectDb(projectId, (db) => {
      db.run(`UPDATE scenes SET location_asset_id = ?, location_zone_id = 'ridge', location_zone_label = '山脊松林' WHERE id = ?`, ridge.id, sceneId);
    });

    const shot1 = created.shots[0]!;
    const shot2 = projects.createShot({ projectId, episodeId: epId, sceneId });
    projects.updateShot({ projectId, shotId: shot1.id, title: "镜 01 · 阴鸦出洞", durationSec: 3, visualPrompt: "漆黑阴鸦振翅飞过山脊松林", characterAssetIds: [hero.id] });
    projects.updateShot({ projectId, shotId: shot2.id, title: "镜 02 · 山脊疾飞", durationSec: 3, visualPrompt: "阴鸦在山脊松林间俯冲掠过", characterAssetIds: [hero.id] });

    projects.importShotTakeFromPath({ projectId, shotId: shot1.id, kind: "video", sourceFilePath: vid1, durationSec: 3 });
    projects.importShotTakeFromPath({ projectId, shotId: shot2.id, kind: "video", sourceFilePath: vid2, durationSec: 3 });

    projects.updateShot({
      projectId, shotId: shot1.id, trimInSec: 0.5, trimOutSec: 2.5, playbackRate: 0.5,
      reframe: { zoom: 2, panX: -1, panY: 0 },
    });
    projects.updateShot({ projectId, shotId: shot2.id, colorGradePreset: "bw_flashback" });
    async function meanRgb(input: string, tag: string): Promise<number[]> {
      const output = path.join(base, `${tag}.rgb`);
      await runMediaBinary(ffmpegPath, [
        ...BASE_FFMPEG, "-i", input, "-vf", "scale=1:1:flags=area", "-frames:v", "1",
        "-pix_fmt", "rgb24", "-f", "rawvideo", output,
      ]);
      return [...readFileSync(output)];
    }

    const packRoot = path.join(base, "seam_packs");

    // Pack 1: flow_ingredients -> writes locked reference PNGs into 上传素材/
    const packIng = await exportSeamContinuationFlowPack(
      { projects, globalConfig },
      {
        projectId, episodeId: epId, prevShotId: shot1.id, nextShotId: shot2.id,
        strategy: "new_angle", placement: "replace_next",
        handoffTarget: "flow_ingredients", targetDir: packRoot,
      },
    );
    expect(packIng.ok, packIng.message).toBe(true);
    const uploadDir = path.join(packIng.outputDir!, "上传素材");
    const dropDir = packIng.dropDir!;
    const ingFiles = readdirSync(uploadDir).sort();
    expect(ingFiles.some((f) => f.includes("山脊松林"))).toBe(true);
    expect(ingFiles.some((f) => f.includes("阴鸦"))).toBe(true);

    // Place a user Flow return clip in 回流放入这里/ — re-packing MUST NEVER wipe it!
    const preservedDrop = path.join(dropDir, "keep_existing_flow_clip.mp4");
    writeFileSync(preservedDrop, "keep-me", "utf8");

    // Pack 2: switch SAME seam to flow_extend -> MUST wipe previous PNGs so only 01_上镜采用尾段.mp4 remains!
    const packExt = await exportSeamContinuationFlowPack(
      { projects, globalConfig },
      {
        projectId, episodeId: epId, prevShotId: shot1.id, nextShotId: shot2.id,
        strategy: "extend_tail", placement: "replace_next",
        handoffTarget: "flow_extend", targetDir: packRoot,
      },
    );
    expect(packExt.ok, packExt.message).toBe(true);
    expect(packExt.outputDir).not.toBe(packIng.outputDir);
    const extUploadDir = path.join(packExt.outputDir!, "上传素材");
    const extFiles = readdirSync(extUploadDir).sort();
    expect(extFiles).toEqual(["01_上镜采用尾段.mp4"]);
    const extManifest = JSON.parse(readFileSync(packExt.manifestPath!, "utf8")) as {
      referenceLabels: string[];
      packedFiles: string[];
    };
    expect(extManifest.referenceLabels).toEqual([]);
    expect(extManifest.packedFiles).toEqual(["01_上镜采用尾段.mp4"]);
    expect(existsSync(preservedDrop)).toBe(true);
    const [clipRed, , clipBlue] = await meanRgb(path.join(extUploadDir, extFiles[0]!), "clip");
    expect(clipRed!).toBeGreaterThan(200);
    expect(clipBlue!).toBeLessThan(20);
    const extAudio = await runMediaBinary(ff.ffprobePath!, [
      "-v", "error", "-select_streams", "a", "-show_entries", "stream=index",
      "-of", "csv=p=0", path.join(extUploadDir, extFiles[0]!),
    ]);
    expect(extAudio.stdout.trim()).toBe("");

    // Pack 3: explicitly review both frames; prior packages and returned media remain intact.
    const frameAnalysis = await analyzeSeamContinuationTask({ projects, globalConfig }, { projectId, episodeId: epId, prevShotId: shot1.id, nextShotId: shot2.id, previewFrames: true });
    const frameReview = { firstSha256: frameAnalysis.framePreviews!.first!.mediaSha256, targetSha256: frameAnalysis.framePreviews!.next!.mediaSha256, targetChoice: "next", prompt: "测试接缝", strategy: "extend_tail" as const, placement: "replace_next" as const };
    const rejected = await exportSeamContinuationFlowPack({ projects, globalConfig }, { projectId, episodeId: epId, prevShotId: shot1.id, nextShotId: shot2.id, strategy: "extend_tail", placement: "replace_next", handoffTarget: "flow_frames", targetDir: packRoot, promptOverride: "测试接缝" });
    expect(rejected.ok).toBe(false);
    const packFrames = await exportSeamContinuationFlowPack(
      { projects, globalConfig },
      {
        projectId, episodeId: epId, prevShotId: shot1.id, nextShotId: shot2.id,
        strategy: "extend_tail", placement: "replace_next",
        handoffTarget: "flow_frames", targetDir: packRoot, promptOverride: "测试接缝", frameReview,
      },
    );
    expect(packFrames.ok, packFrames.message).toBe(true);
    const frameUploadDir = path.join(packFrames.outputDir!, "上传素材");
    const frameFiles = readdirSync(frameUploadDir).sort();
    expect(frameFiles).toEqual(["01_首帧_上镜出点.png", "02_尾帧_下镜入点.png"]);
    expect(existsSync(preservedDrop)).toBe(true);
    const [tailRed, , tailBlue] = await meanRgb(path.join(frameUploadDir, frameFiles[0]!), "tail");
    expect(tailRed!).toBeGreaterThan(200);
    expect(tailBlue!).toBeLessThan(20);
    const head = await meanRgb(path.join(frameUploadDir, frameFiles[1]!), "head");
    expect(Math.max(...head) - Math.min(...head)).toBeLessThan(15);
    const firstOnly = await exportSeamContinuationFlowPack({ projects, globalConfig }, {
      projectId, episodeId: epId, prevShotId: shot1.id, nextShotId: shot2.id, strategy: "extend_tail", placement: "replace_next", handoffTarget: "flow_frames", targetDir: packRoot, promptOverride: "测试接缝",
      frameReview: { ...frameReview, targetChoice: "none", targetSha256: null },
    });
    expect(firstOnly.ok, firstOnly.message).toBe(true);
    expect(readdirSync(path.join(firstOnly.outputDir!, "上传素材"))).toEqual(["01_首帧_上镜出点.png"]);
    const actualHero = projects.openProject(projectId).assets.find((asset) => asset.id === hero.id)!;
    const replacement = await exportSeamContinuationFlowPack({ projects, globalConfig }, {
      projectId, episodeId: epId, prevShotId: shot1.id, nextShotId: shot2.id, strategy: "extend_tail", placement: "replace_next", handoffTarget: "flow_frames", targetDir: packRoot, promptOverride: "测试接缝",
      frameReview: { ...frameReview, targetChoice: `asset:${hero.id}`, targetSha256: actualHero.mediaSha256 },
    });
    expect(replacement.ok, replacement.message).toBe(true);
    expect(readFileSync(path.join(replacement.outputDir!, "上传素材", "02_尾帧_下镜入点.png"))).toEqual(readFileSync(path.join(projects.openProject(projectId).dirPath, actualHero.mediaPath!)));

    const fixture = globalConfig.saveProvider({ id: "fixture", name: "Seedance", protocol: "seedance-video", baseUrl: "https://ark.example.invalid/api/v3", models: ["doubao-seedance-2-0"], apiKey: "fixture", enabled: true });
    expect(globalConfig.saveProviderModelsIfUnchanged(globalConfig.getProviderCredentials(fixture.id, "catalog")!, fixture.models)).toBe(true);
    globalConfig.updateRouting({ script: null, image: null, video: { source: "provider", sourceId: "fixture", modelId: "doubao-seedance-2-0" }, tts: null });
    const captured: GenerationPlan[] = [];
    const approvals: GenerationPlan[] = [];
    const approve = async (plan: GenerationPlan) => { approvals.push(plan); return true; };
    const jobQueue = { confirmAndRunSeamPlan: async (plan: GenerationPlan, confirm: typeof approve) => {
      expect(await confirm(structuredClone(plan))).toBe(true);
      captured.push(plan);
      throw Error("fixture-stop");
    } } as unknown as GenerationJobQueue;
    const deps = { projects, globalConfig, jobQueue, approve };
    const apiInput = { projectId, episodeId: epId, prevShotId: shot1.id, nextShotId: shot2.id, strategy: frameReview.strategy, placement: frameReview.placement, promptOverride: frameReview.prompt };
    expect((await submitSeamContinuationViaApi(deps, apiInput)).message).toContain("确认起帧");
    expect(captured).toHaveLength(0);
    expect(approvals).toHaveLength(0);
    await expect(submitSeamContinuationViaApi(deps, { ...apiInput, frameReview: { ...frameReview, targetChoice: "none", targetSha256: null } })).rejects.toThrow("fixture-stop");
    expect(approvals).toHaveLength(1);
    expect(approvals).toEqual(captured);
    expect(captured[0]?.lockedInput).toMatchObject({ videoGenMode: "first_frame", firstFrameMediaSha256: frameReview.firstSha256, lastFrameMediaPath: null, lastFrameMediaSha256: null });

    // A 2.5-second editor hold would fill the entire Extend tail; keep the last valid pack.
    projects.updateShot({ projectId, shotId: shot1.id, freezeTailSec: 2.5 });
    await expect(exportSeamContinuationFlowPack({ projects, globalConfig }, {
      projectId, episodeId: epId, prevShotId: shot1.id, nextShotId: shot2.id,
      strategy: "extend_tail", placement: "replace_next", handoffTarget: "flow_extend", targetDir: packRoot,
    })).rejects.toThrow("只有定格");
    expect(readdirSync(frameUploadDir).sort()).toEqual(frameFiles);
    expect(existsSync(preservedDrop)).toBe(true);
  });

  it("4. clears stale first-frame PNGs in 首帧图/ on external pack re-export while preserving 回流放入这里/", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const ffmpegPath = ff.ffmpegPath!;

    const { base, projects } = createEnv();
    const created = projects.createProject({ name: "外采包防残留", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const epId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;

    const frame1 = path.join(base, "f1.png");
    const frame2 = path.join(base, "f2.png");
    await Promise.all([makePng(ffmpegPath, frame1, "#112233"), makePng(ffmpegPath, frame2, "#334455")]);

    const shot1 = created.shots[0]!;
    const shot2 = projects.createShot({ projectId, episodeId: epId, sceneId });
    projects.updateShot({ projectId, shotId: shot1.id, title: "镜 01 · 开场", videoPlanMode: "paid_video" });
    projects.updateShot({ projectId, shotId: shot2.id, title: "镜 02 · 次镜", videoPlanMode: "paid_video" });
    projects.importShotTakeFromPath({ projectId, shotId: shot1.id, kind: "image", sourceFilePath: frame1 });
    projects.importShotTakeFromPath({ projectId, shotId: shot2.id, kind: "image", sourceFilePath: frame2 });

    const packRoot = path.join(base, "ext_packs");
    const ws1 = projects.openProject(projectId);
    const res1 = exportExternalShotPack({ workspace: ws1, projectDir: ws1.dirPath, episodeId: epId, targetDir: packRoot });
    expect(res1.ok, res1.message).toBe(true);
    const framesDir = path.join(res1.outputDir!, "首帧图");
    expect(readdirSync(framesDir).length).toBe(2);

    const dropFile = path.join(res1.outputDir!, "回流放入这里", "01_returned.mp4");
    writeFileSync(dropFile, "keep-return", "utf8");

    // Switch shot2 to still_motion -> re-export MUST drop stale shot2 PNG from 首帧图/ while keeping 回流放入这里/
    projects.updateShot({ projectId, shotId: shot2.id, videoPlanMode: "still_motion" });
    const ws2 = projects.openProject(projectId);
    const res2 = exportExternalShotPack({ workspace: ws2, projectDir: ws2.dirPath, episodeId: epId, targetDir: packRoot });
    expect(res2.ok, res2.message).toBe(true);
    expect(res2.outputDir).not.toBe(res1.outputDir);
    expect(readdirSync(framesDir)).toHaveLength(2);
    expect(existsSync(path.join(res2.outputDir!, "回流放入这里", "01_returned.mp4"))).toBe(false);
    const remaining = readdirSync(path.join(res2.outputDir!, "首帧图"));
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatch(/^01_/);
    expect(existsSync(dropFile)).toBe(true);
  });
});
