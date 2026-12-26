import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { BatchJobScheduler } from "../jobs/batch-scheduler";
import { GenerationJobQueue } from "../jobs/job-queue";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import {
  assignSharedTakeSegmentsToShotsInDb,
  splitShotByMultiCutPointsInDb,
  validateLongTakeCutRanges,
} from "./shared-long-take-split";
import { splitShotAtTimeInDb } from "./shot-timeline-ops";

const tempDirs: string[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("v3.2 P0-1: Per-shot lock guards & shared long-take multi-cut slicing", () => {
  it("enforces per-shot lock across edit, delete, split, take-select, plan-builder, and batch scheduler until unlocked", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-lock-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    try {
      const oauth = new OAuthManager(globalConfig, async () => undefined);
      const prov = globalConfig.saveProvider({
        name: "测试视频模型",
        protocol: "seedance-video",
        baseUrl: "https://example.test/v1",
        models: ["doubao-seedance-2-6-pro"],
        apiKey: "ark-test",
        enabled: true,
      });
      const route = {
        script: null,
        image: null,
        video: { source: "provider" as const, sourceId: prov.id, modelId: "doubao-seedance-2-6-pro" },
        tts: null,
      };
      expect(() => globalConfig.updateRouting(route)).toThrow("模型待核");
      const catalog = globalConfig.getProviderCredentials(prov.id, "catalog")!;
      expect(globalConfig.saveProviderModelsIfUnchanged(catalog, prov.models)).toBe(true);
      globalConfig.updateRouting(route);
      const queue = new GenerationJobQueue(projects, globalConfig, oauth, async () => {
        throw new Error("unexpected network request");
      });
      const batch = new BatchJobScheduler(projects, queue);
      const ws = projects.openDemoProject();
      const epId = ws.episodes[0]!.id;
      const epShots = ws.shots.filter((s) => s.episodeId === epId).sort((a, b) => a.orderIndex - b.orderIndex);
      const s1 = epShots[0]!;
      const s2 = epShots[1]!;

      // Lock Shot 1
      const afterLock = projects.updateShot({ projectId: ws.project.id, shotId: s1.id, locked: true });
      expect(afterLock.locked).toBe(true);

      // Locked shot blocks edits, deletes, splits, and single generation plan
      expect(() =>
        projects.updateShot({ projectId: ws.project.id, shotId: s1.id, visualPrompt: "非法篡改" }),
      ).toThrow(/已锁定/);
      expect(() =>
        projects.deleteShot({ projectId: ws.project.id, shotId: s1.id }),
      ).toThrow(/已锁定/);
      expect(() =>
        projects.withProjectDb(ws.project.id, (db) =>
          splitShotAtTimeInDb(db, { projectId: ws.project.id, shotId: s1.id, splitOffsetSec: 1.5 }),
        ),
      ).toThrow(/已锁定/);

      const singlePlan = queue.preparePlan({ projectId: ws.project.id, shotId: s1.id, kind: "video" });
      expect(singlePlan.canRun).toBe(false);
      expect(singlePlan.blockingReason).toContain("已单镜锁定");

      // Batch scheduler skips locked Shot 1 and only includes unlocked Shot 2
      const batchPlan = batch.prepareBatchPlan({
        projectId: ws.project.id,
        episodeId: epId,
        mode: "video",
        shotIds: [s1.id, s2.id],
      });
      expect(batchPlan.plans.map((p) => p.shotId)).toEqual([s2.id]);
      expect(batchPlan.selectedShotIds).toEqual([s1.id, s2.id]);
      expect(batchPlan.canRun).toBe(false);
      expect(batchPlan.blockingReason).toContain("锁镜");

      // All-locked batch clearly explains why 0 plans were queued
      const allLockedBatch = batch.prepareBatchPlan({
        projectId: ws.project.id,
        episodeId: epId,
        mode: "video",
        shotIds: [s1.id],
      });
      expect(allLockedBatch.plans).toHaveLength(0);
      expect(allLockedBatch.blockingReason).toContain("已单镜锁定");

      // Unlock resumes normal editing
      const unlocked = projects.updateShot({ projectId: ws.project.id, shotId: s1.id, locked: false });
      expect(unlocked.locked).toBeUndefined();
      const edited = projects.updateShot({ projectId: ws.project.id, shotId: s1.id, visualPrompt: "解锁后可修改" });
      expect(edited.visualPrompt).toBe("解锁后可修改");
      const fields = { projectId: ws.project.id, shotId: s1.id };
      projects.updateShot({ ...fields, frameCadence: "stop_motion_12fps", visibleTextConstraint: "仅片名" });
      projects.updateShot({ ...fields, locked: true, expectedFields: { locked: false } });
      projects.closeAll();
      const saved = projects.openProject(ws.project.id).shots.find(s => s.id === s1.id);
      expect(saved).toMatchObject({ locked: true, frameCadence: "stop_motion_12fps", visibleTextConstraint: "仅片名" });
      expect(() => projects.updateShot({ ...fields, locked: false, title: "stale" })).toThrow(/已锁定/);
      expect(() => projects.selectTake({ ...fields, takeId: "ignored", kind: "video" })).toThrow(/已锁定/);
    } finally {
      globalConfig.close();
      projects.closeAll();
    }
  });

  it("splits a long video take into N sub-shots sharing identical media_path/sha256 (Mode A) and distributes candidates without overwriting adopted takes or locked shots (Mode B)", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-longtake-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    try {
      expect(validateLongTakeCutRanges(10, [{ trimInSec: 0, trimOutSec: 0.3 }]).ok).toBe(false);
      expect(validateLongTakeCutRanges(10, [{ trimInSec: 0, trimOutSec: 5 }, { trimInSec: 4.5, trimOutSec: 10 }]).ok).toBe(false);

      const ws = projects.createProject({ name: "长镜拆分测试", aspectRatio: "16:9" });
      const epId = ws.episodes[0]!.id;
      const sceneId = ws.scenes[0]!.id;
      const s1 = ws.shots[0]!;
      const s2 = projects.createShot({ projectId: ws.project.id, episodeId: epId, sceneId });
      const s3 = projects.createShot({ projectId: ws.project.id, episodeId: epId, sceneId });

      // Import a synthetic mp4 file onto Shot 1 and set its real duration to 12s
      const fakeMp4 = path.join(base, "master_12s.mp4");
      writeFileSync(fakeMp4, Buffer.from("fake-master-12s-video-bytes"));
      const imported = projects.importShotTakeFromPath({
        projectId: ws.project.id,
        shotId: s1.id,
        kind: "video",
        sourceFilePath: fakeMp4,
      });
      const masterTake = imported.takes.find((t) => t.shotId === s1.id && t.kind === "video")!;
      projects.withProjectDb(ws.project.id, (db) => {
        db.run(`UPDATE takes SET duration_sec = 12, rating = 4, favorite = 1 WHERE id = ?`, masterTake.id);
        db.run(`UPDATE shots SET duration_sec = 12, trim_in_sec = 0, trim_out_sec = 12 WHERE id = ?`, s1.id);
      });

      // Mode B: Distribute shared take ranges to s2 (unlocked) and s3 (locked)
      projects.updateShot({ projectId: ws.project.id, shotId: s3.id, locked: true });
      const assignRes = projects.withProjectDb(ws.project.id, (db) =>
        assignSharedTakeSegmentsToShotsInDb(db, {
          projectId: ws.project.id,
          sourceTakeId: masterTake.id,
          assignments: [
            { shotId: s2.id, trimInSec: 0, trimOutSec: 4 },
            { shotId: s3.id, trimInSec: 4, trimOutSec: 8 },
          ],
        }),
      );
      expect(assignRes.ok).toBe(true);
      expect(assignRes.assignedShotIds).toEqual([s2.id]);
      expect(assignRes.skippedLockedShotIds).toEqual([s3.id]);

      const afterAssign = projects.openProject(ws.project.id);
      const s2Cand = afterAssign.takes.find((t) => t.shotId === s2.id && t.kind === "video")!;
      expect(s2Cand.isSelected).toBe(false); // Strict F04 candidate-only guard!
      expect(s2Cand.mediaPath).toBe(masterTake.mediaPath);
      expect(s2Cand.mediaSha256).toBe(masterTake.mediaSha256);

      const otherEpisode = projects.createEpisode(ws.project.id);
      const otherScene = projects.openProject(ws.project.id).scenes.find(s => s.episodeId === otherEpisode.id)!;
      const otherShot = projects.createShot({ projectId: ws.project.id, episodeId: otherEpisode.id, sceneId: otherScene.id });
      projects.withProjectDb(ws.project.id, db => {
        const assign = (shotId: string) => assignSharedTakeSegmentsToShotsInDb(db, {
          projectId: ws.project.id, sourceTakeId: masterTake.id,
          assignments: [{ shotId: s2.id, trimInSec: 1, trimOutSec: 2 }, { shotId, trimInSec: 3, trimOutSec: 4 }],
        });
        expect(() => assign("foreign")).toThrow("目标镜头不存在或不属于当前作品。");
        expect(() => assign(otherShot.id)).toThrow("目标镜头不在当前分集，已取消整批分配。");
        expect(db.all("SELECT id FROM takes WHERE shot_id=?", otherShot.id)).toHaveLength(0);
        expect(db.all("SELECT id FROM takes WHERE shot_id=?", s2.id)).toHaveLength(1);
        db.run("UPDATE takes SET rejected=1 WHERE id=?", masterTake.id);
        expect(() => assign(s2.id)).toThrow(/源视频/);
        db.run("UPDATE takes SET rejected=0 WHERE id=?", masterTake.id);
        db.run("UPDATE shots SET playback_rate=2 WHERE id=?", s1.id);
        expect(() => splitShotByMultiCutPointsInDb(db, {
          projectId: ws.project.id, shotId: s1.id, cutPointsSec: [4, 4.6],
        })).toThrow();
        expect(db.all("SELECT id FROM shots WHERE episode_id=?", epId)).toHaveLength(3);
        db.run("UPDATE shots SET playback_rate=1 WHERE id=?", s1.id);
      });
      // Mode A: Split Shot 1 at 4s and 8.5s -> 3 consecutive sub-shots sharing the exact same master file
      const splitRes = projects.withProjectDb(ws.project.id, (db) =>
        splitShotByMultiCutPointsInDb(db, {
          projectId: ws.project.id,
          shotId: s1.id,
          cutPointsSec: [4, 8.5],
        }),
      );
      expect(splitRes.ok).toBe(true);
      expect(splitRes.shotIds).toHaveLength(3);
      expect(splitRes.segments).toEqual([
        { trimInSec: 0, trimOutSec: 4, durationSec: 4 },
        { trimInSec: 4, trimOutSec: 8.5, durationSec: 4.5 },
        { trimInSec: 8.5, trimOutSec: 12, durationSec: 3.5 },
      ]);

      const afterSplit = projects.openProject(ws.project.id);
      const subShots = splitRes.shotIds.map((id) => afterSplit.shots.find((s) => s.id === id)!);
      expect(subShots.map((s) => [s.trimInSec, s.trimOutSec])).toEqual([
        [0, 4],
        [4, 8.5],
        [8.5, 12],
      ]);
      // All 3 sub-shots share the exact same underlying mediaPath & SHA-256 (zero disk duplication)
      const subTakes = subShots.map((s) => afterSplit.takes.find((t) => t.id === s.selectedVideoTakeId)!);
      for (const take of subTakes) expect(take).toMatchObject({ rating: 4, favorite: true });
      expect(new Set(subTakes.map((t) => t.mediaPath)).size).toBe(1);
      expect(new Set(subTakes.map((t) => t.mediaSha256)).size).toBe(1);
    } finally {
      projects.closeAll();
    }
  });
});
