import { cp } from "node:fs/promises";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateEpisodeExportReadiness } from "../../shared/media-selection";
import { screenplayAdaptationSource } from "../../shared/screenplay-writing";
import { buildSeamVisualReviewUpdate } from "../../shared/seam-continuity-audit";
import { isCreativeBriefOnly } from "../../shared/story-intake";
import { computeEpisodeExportSnapshotDigest, deriveEpisodeDeliveryEligibility } from "../../shared/studio-truth";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { runEpisodeContentAndSubtitleQc } from "../media/content-qc";
import { hasEpisodeReviewSignOff, recordEpisodeReviewSignOff } from "../media/delivery-journal";
import { commitExternalDropImport, exportExternalShotPack, scanExternalDropFolder } from "../media/external-pack";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { buildOfflineDirectorProposal } from "./director-prompt";
import { DirectorService } from "./director-service";
import { stampDirectorProposalSnapshot } from "./proposal-snapshot";

const DUANQIAO_SCRIPT = [
  "人物：顾玄（青衫剑修，佩青锋剑）、沈清（白衣女修，持霜华剑）",
  "第一场 · 月下断桥 · 外景 · 夜",
  "冷月高悬，江雾漫过石面。顾玄与沈清在断桥两端对峙。",
  "顾玄掐诀施法，青色剑气破空凝聚，衣袂被灵力激荡扬起。",
  "沈清结印催动霜华剑，白芒迎面斩出。",
  "两道剑光在断桥中央激烈碰撞，气浪炸开水雾。",
  "顾玄暴退半步稳住身形，抬手收剑。",
  "沈清：“这一剑，你接住了。”",
].join("\n\n");

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

const cleanupDirs: string[] = [];
const stores: ProjectStore[] = [];
const globalStores: GlobalConfigStore[] = [];

afterEach(() => {
  for (const s of stores.splice(0)) s.closeAll();
  for (const g of globalStores.splice(0)) g.close();
  for (const d of cleanupDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function createHarness() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v288-duel-"));
  cleanupDirs.push(root);
  const store = new ProjectStore(path.join(root, "projects"));
  stores.push(store);
  const globalConfig = new GlobalConfigStore(path.join(root, "global"), mockVault);
  globalStores.push(globalConfig);
  const oauth = new OAuthManager(globalConfig, async () => undefined);
  const director = new DirectorService(store, globalConfig, oauth);
  return { root, store, director };
}

describe("v2.8.8 《断桥试剑》实测四项回归（一句创意拦截、顾玄建档、施法碰撞入包、标穿帮禁出正片）", () => {
  it("1. bare 1-line creative brief '两人在月下断桥斗法' is treated as creative brief and blocked from false split/review pass", async () => {
    const { store, director } = createHarness();
    const ws = store.createProject({ name: "断桥空白测试", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;

    expect(isCreativeBriefOnly("两人在月下断桥斗法")).toBe(true);
    store.updateEpisode({ projectId, episodeId, scriptText: "两人在月下断桥斗法" });
    const updatedEp = store.openProject(projectId).episodes[0]!;
    expect(screenplayAdaptationSource(updatedEp)).toBe("");

    const outlineRes = director.proposeScreenwriterOutline({
      projectId,
      rawText: "两人在月下断桥斗法",
    });
    expect(outlineRes.ok).toBe(false);
    expect(outlineRes.message).toContain("从创意写剧本");

    const splitRes = await director.proposeSplit({ projectId, episodeId, mode: "offline" });
    expect(splitRes.ok).toBe(false);
    expect(splitRes.message).toContain("从创意写剧本");

    const offlineRaw = buildOfflineDirectorProposal("第 1 集", "两人在月下断桥斗法");
    expect(offlineRaw.reviewReport?.ok).toBe(false);
    expect(offlineRaw.reviewReport?.issues.filter((i) => i.severity === "error").length).toBeGreaterThan(0);
  });

  it("2. 《断桥试剑》 registers 顾玄 & 沈清 + deduplicated 月下断桥 without fake metadata shots and schedules spellcasting/collision into Flow pack", async () => {
    const { root, store, director } = createHarness();
    const ws = store.createProject({ name: "断桥试剑", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;
    store.updateEpisode({ projectId, episodeId, scriptText: DUANQIAO_SCRIPT });

    const currentWs = store.openProject(projectId);
    const proposal = stampDirectorProposalSnapshot(
      currentWs,
      episodeId,
      buildOfflineDirectorProposal("断桥试剑", DUANQIAO_SCRIPT),
    );
    expect(proposal.scenes).toHaveLength(1);
    const charNames = proposal.assets.filter((a) => a.kind === "character").map((a) => a.name);
    expect(charNames).toContain("顾玄");
    expect(charNames).toContain("沈清");
    const sceneNames = proposal.assets.filter((a) => a.kind === "scene").map((a) => a.name);
    expect(sceneNames).toEqual(["月下断桥"]);

    const shots = proposal.scenes[0]!.shots;
    expect(shots).toHaveLength(6);
    expect(shots.some((s) => s.visualPrompt.startsWith("人物："))).toBe(false);

    const spellShot = shots.find((s) => s.visualPrompt.includes("掐诀施法"));
    const collideShot = shots.find((s) => s.visualPrompt.includes("碰撞"));
    expect(spellShot?.videoPlanMode).toBe("paid_video");
    expect(collideShot?.videoPlanMode).toBe("paid_video");

    const applied = director.applyProposal({ projectId, episodeId, proposal });
    expect(applied.ok).toBe(true);
    const afterWs = store.openProject(projectId);
    expect(afterWs.assets.filter((a) => a.kind === "character").map((a) => a.name)).toEqual(
      expect.arrayContaining(["顾玄", "沈清"]),
    );
    expect(afterWs.assets.filter((a) => a.kind === "scene").map((a) => a.name)).toEqual(["月下断桥"]);

    const packDir = path.join(root, "flow-pack");
    const pack = exportExternalShotPack({
      workspace: afterWs,
      projectDir: afterWs.dirPath,
      episodeId,
      targetDir: packDir,
    });
    expect(pack.ok).toBe(true);
    const promptTable = readFileSync(path.join(pack.outputDir!, "提示词总表.txt"), "utf8");
    expect(promptTable).toContain("掐诀施法");
    expect(promptTable).toContain("碰撞");

    // A stale renderer may still send the retired immediate-adopt flag.
    const dropDir = path.join(pack.outputDir!, "回流放入这里");
    const dropMp4 = path.join(dropDir, "02.mp4");
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    await runMediaBinary(ff.ffmpegPath!, [
      "-nostdin", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=24:d=4",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", dropMp4,
    ]);
    const scan = scanExternalDropFolder({ workspace: afterWs, episodeId, folderDir: dropDir });
    expect(scan.matchedCount).toBe(1);
    const item = scan.items[0]!;
    const commitRes = await commitExternalDropImport(store, {
      projectId,
      episodeId,
      overwriteSelectedVideo: true,
      items: [{ filePath: item.filePath, shotId: item.matchedShotId!, mediaKind: "video", expectedSha256: item.sha256 }],
    });
    expect(commitRes.ok).toBe(true);
    const shot2After = commitRes.workspace!.shots.find((s) => s.id === item.matchedShotId)!;
    expect(shot2After.selectedVideoTakeId).toBeNull();
    expect(commitRes.workspace!.takes.some((t) => t.shotId === shot2After.id && t.kind === "video" && !t.isSelected)).toBe(true);
  });

  it("3. marking a seam '画面穿帮待修' after sign-off immediately invalidates snapshot sign-off and blocks formal export/delivery", async () => {
    const { root, store } = createHarness();
    const ws = store.createProject({ name: "穿帮拦截回归", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;
    const sceneId = ws.scenes[0]!.id;

    const shot1 = ws.shots[0]!;
    const shot2 = store.createShot({ projectId, episodeId, sceneId });
    store.updateShot({ projectId, shotId: shot1.id, dialogue: "", subtitle: "" });
    store.updateShot({ projectId, shotId: shot2.id, dialogue: "", subtitle: "" });

    const clipA = path.join(root, "clipA.mp4");
    const clipB = path.join(root, "clipB.mp4");
    writeFileSync(clipA, Buffer.from("fake-mp4-content-a"));
    writeFileSync(clipB, Buffer.from("fake-mp4-content-b"));
    store.importShotTakeFromPath({ projectId, shotId: shot1.id, kind: "video", sourceFilePath: clipA, durationSec: 3 });
    store.importShotTakeFromPath({ projectId, shotId: shot2.id, kind: "video", sourceFilePath: clipB, durationSec: 3 });

    const cleanWs = store.openProject(projectId);
    const cleanDigest = computeEpisodeExportSnapshotDigest(cleanWs, episodeId);
    // Retain the actual pre-sign-off edit, in a separate workspace, before freezing the source.
    store.closeAll();
    const editRoot = path.join(root, "edit");
    await cp(cleanWs.dirPath, path.join(editRoot, path.basename(cleanWs.dirPath)), { recursive: true });
    const editable = new ProjectStore(editRoot);
    stores.push(editable);
    expect(computeEpisodeExportSnapshotDigest(editable.openProject(projectId), episodeId)).toBe(cleanDigest);
    store.openProject(projectId);
    store.withProjectDb(projectId, (db) => recordEpisodeReviewSignOff(db, episodeId, cleanDigest));

    const signedWs = store.openProject(projectId);
    expect(evaluateEpisodeExportReadiness(signedWs, episodeId).canFormalExport).toBe(true);
    expect(deriveEpisodeDeliveryEligibility({ workspace: signedWs, episodeId }).canFormalDeliver).toBe(true);
    expect(deriveEpisodeDeliveryEligibility({ workspace: signedWs, episodeId }).humanReviewed).toBe(true);

    // Mark seam 01 -> 02 as 画面穿帮待修 AFTER sign-off
    const patch = buildSeamVisualReviewUpdate(signedWs, { prevShotId: shot1.id, nextShotId: shot2.id }, "issue")!;
    expect(() => store.updateShot({ projectId, ...patch })).toThrow(/冻结/);
    expect(computeEpisodeExportSnapshotDigest(store.openProject(projectId), episodeId)).toBe(cleanDigest);
    expect(store.withProjectDb(projectId, db => hasEpisodeReviewSignOff(db, episodeId, cleanDigest))).toBe(true);
    editable.updateShot({ projectId, ...patch });
    const flaggedWs = editable.openProject(projectId);
    const flaggedDigest = computeEpisodeExportSnapshotDigest(flaggedWs, episodeId);
    expect(flaggedDigest).not.toBe(cleanDigest);
    expect(store.withProjectDb(projectId, (db) => hasEpisodeReviewSignOff(db, episodeId, flaggedDigest))).toBe(false);
    expect(editable.withProjectDb(projectId, db => hasEpisodeReviewSignOff(db, episodeId, flaggedDigest))).toBe(false);

    const readiness = evaluateEpisodeExportReadiness(flaggedWs, episodeId);
    expect(readiness.canExport).toBe(true); // Preview export still allowed
    expect(readiness.canFormalExport).toBe(false);
    expect(readiness.formalBlockingIssues.some((i) => i.reason.includes("画面穿帮待修"))).toBe(true);

    const truth = deriveEpisodeDeliveryEligibility({ workspace: flaggedWs, episodeId });
    expect(truth.eligibility).toBe("preview_only");
    expect(truth.canPreviewExport).toBe(true);
    expect(truth.canFormalDeliver).toBe(false);
    expect(truth.humanReviewed).toBe(false);

    const qc = runEpisodeContentAndSubtitleQc({ workspace: flaggedWs, episodeId, humanSignedOff: false });
    expect(qc.ok).toBe(false);
    expect(qc.issues.some((i) => i.category === "seam_needs_repair" && i.severity === "error")).toBe(true);
  });
});
