import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveActiveVisualTake, resolvePreviewVisualTake } from "../../shared/media-selection";
import { sha256FileSyncChunked, stageContentAddressedAsset } from "../storage/cas-file";
import { ProjectStore } from "../storage/project-store";
import { openSqlite } from "../storage/sqlite-driver";
import { hasPassedFormalDeliveryRecord, recordEpisodeReviewSignOff } from "./delivery-journal";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { mapWithConcurrency } from "./parallel-map";
import { renderShotSeamPreview } from "./seam-preview";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";

const tempDirs: string[] = [];
const stores: ProjectStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (stores.length > 0) {
    stores.pop()?.closeAll();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 1 Principal Engineering Regressions & Speedups", () => {
  it("SQLite engine enables WAL NORMAL sync, memory temp_store, composite indexes, DDL-safe statement cache, and O(1) updateShot", () => {
    const root = makeTempDir("aivora-p1-sql-");
    const store = new ProjectStore(root);
    stores.push(store);
    const ws = store.createProject({ name: "SQLite 索引与缓存验证", aspectRatio: "16:9", stylePreset: "电影" });
    const shot0 = ws.shots[0]!;

    // Verify O(1) updateShot preserves split-clip offset (trimInSec + durationSec) and resets non-split trimOutSec
    store.updateShot({ projectId: ws.project.id, shotId: shot0.id, trimInSec: 1, trimOutSec: 4 });
    const updatedSplitShot = store.updateShot({
      projectId: ws.project.id,
      shotId: shot0.id,
      durationSec: 6,
      dialogue: "门外是谁？",
      speaker: "林晚",
    });
    expect(updatedSplitShot.durationSec).toBe(6);
    expect(updatedSplitShot.trimOutSec).toBe(7);
    expect(updatedSplitShot.speakerStatus).toBe("confirmed");

    store.updateShot({ projectId: ws.project.id, shotId: shot0.id, trimInSec: 0, trimOutSec: 4 });
    const updatedShot = store.updateShot({ projectId: ws.project.id, shotId: shot0.id, durationSec: 6 });
    expect(updatedShot.trimOutSec).toBe(0);

    store.withProjectDb(ws.project.id, (db) => {
      const syncMode = db.get<{ synchronous: number }>(`PRAGMA synchronous`)?.synchronous;
      const tempStore = db.get<{ temp_store: number }>(`PRAGMA temp_store`)?.temp_store;
      const journalMode = db.get<{ journal_mode: string }>(`PRAGMA journal_mode`)?.journal_mode;
      expect(syncMode).toBe(1); // NORMAL
      expect(tempStore).toBe(2); // MEMORY
      expect(journalMode?.toLowerCase()).toBe("wal");

      const indexes = new Set(
        db
          .all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index'`)
          .map((r) => r.name),
      );
      expect(indexes.has("idx_episodes_project_order")).toBe(true);
      expect(indexes.has("idx_assets_project_kind")).toBe(true);
      expect(indexes.has("idx_scenes_episode_order")).toBe(true);
      expect(indexes.has("idx_shots_episode_order")).toBe(true);
      expect(indexes.has("idx_shots_scene_order")).toBe(true);
      expect(indexes.has("idx_takes_shot_kind_ver")).toBe(true);
      expect(indexes.has("idx_jobs_project_created")).toBe(true);
      expect(indexes.has("idx_archived_takes_episode")).toBe(true);

      // Verify statement cache invalidates cleanly across DDL + vacuumInto
      db.exec(`CREATE TABLE custom_cache_probe (id TEXT PRIMARY KEY, val INTEGER NOT NULL);`);
      db.run(`INSERT INTO custom_cache_probe (id, val) VALUES (?, ?)`, "k1", 42);
      expect(db.get<{ val: number }>(`SELECT val FROM custom_cache_probe WHERE id = ?`, "k1")?.val).toBe(42);
      db.exec(`ALTER TABLE custom_cache_probe ADD COLUMN extra TEXT NOT NULL DEFAULT 'ok';`);
      expect(
        db.get<{ extra: string }>(`SELECT * FROM custom_cache_probe WHERE id = ?`, "k1")?.extra,
      ).toBe("ok");

      const vacuumCopy = path.join(root, "vacuum_check.db");
      db.vacuumInto(vacuumCopy);
      expect(db.integrityCheck()).toBe(true);
    });
  });

  it("BUG-B: validates take existence in selectTake and supports explicit fallback to confirmed still image while retaining video candidate", async () => {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath) return;

    const root = makeTempDir("aivora-p1-bugb-");
    const store = new ProjectStore(root);
    stores.push(store);
    const ws = store.createProject({ name: "静帧切换与选版校验", aspectRatio: "16:9", stylePreset: "电影" });
    const shotId = ws.shots[0]!.id;

    const imgFile = path.join(root, "still.png");
    const vidFile = path.join(root, "clip.mp4");
    await runMediaBinary(ff.ffmpegPath, ["-y", "-f", "lavfi", "-i", "color=c=navy:s=320x180:d=0.1", "-frames:v", "1", imgFile]);
    await runMediaBinary(ff.ffmpegPath, ["-y", "-f", "lavfi", "-i", "color=c=teal:s=320x180:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", vidFile]);

    store.updateShot({ projectId: ws.project.id, shotId, durationSec: 1, trimInSec: 0, trimOutSec: 1 });
    store.importShotTakeFromPath({ projectId: ws.project.id, shotId, kind: "image", sourceFilePath: imgFile });
    const afterBoth = store.importShotTakeFromPath({ projectId: ws.project.id, shotId, kind: "video", sourceFilePath: vidFile, durationSec: 1 });
    const shotWithVid = afterBoth.shots.find((s) => s.id === shotId)!;
    const vidTakeId = shotWithVid.selectedVideoTakeId!;

    // 1. Dangling / nonexistent / wrong-kind takeId MUST throw instead of corrupting shot pointers
    expect(() =>
      store.selectTake({ projectId: ws.project.id, shotId, takeId: "tk_nonexistent", kind: "video" }),
    ).toThrow(/不存在/);
    expect(() =>
      store.selectTake({ projectId: ws.project.id, shotId, takeId: vidTakeId, kind: "image" }),
    ).toThrow(/不存在/);

    // 2. Active visual is video; explicitly switching back to still image (selectedVideoTakeId: null) resolves confirmed image while keeping video take selectable!
    expect(resolveActiveVisualTake(shotWithVid, afterBoth.takes)?.kind).toBe("video");
    const switchedStill = store.updateShot({ projectId: ws.project.id, shotId, selectedVideoTakeId: null });
    expect(resolveActiveVisualTake(switchedStill, afterBoth.takes)?.kind).toBe("image");
    expect(resolvePreviewVisualTake(switchedStill, afterBoth.takes)?.kind).toBe("image");
    const reselected = store.selectTake({ projectId: ws.project.id, shotId, takeId: vidTakeId, kind: "video" });
    expect(resolveActiveVisualTake(reselected.shots.find((s) => s.id === shotId)!, reselected.takes)?.id).toBe(vidTakeId);
  });

  it("BUG-D: renderShotSeamPreview aligns Shot A speech to tail window instead of replaying speech from 0.0s", async () => {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath) return;

    const root = makeTempDir("aivora-p1-bugd-");
    const store = new ProjectStore(root);
    stores.push(store);
    const ws0 = store.createProject({ name: "接缝语音偏移回归", aspectRatio: "16:9", stylePreset: "写实" });
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;
    const shotAId = ws0.shots[0]!.id;
    const shotB = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: scId });

    const imgFile = path.join(root, "frame.png");
    // 1.2s loud 880Hz sine speech take placed on a 6.0s Shot A -> [4.0s..6.0s] tail window MUST be silent!
    const earlySpeechWav = path.join(root, "early_speech.wav");
    await runMediaBinary(ff.ffmpegPath, ["-y", "-f", "lavfi", "-i", "color=c=darkslategray:s=640x360:d=0.1", "-frames:v", "1", imgFile]);
    await runMediaBinary(ff.ffmpegPath, ["-y", "-f", "lavfi", "-i", "sine=frequency=880:duration=1.2", "-ar", "48000", "-ac", "2", earlySpeechWav]);

    store.updateShot({ projectId: ws0.project.id, shotId: shotAId, durationSec: 6, dialogue: "开场短句", speaker: "林晚", speakerStatus: "confirmed" });
    store.updateShot({ projectId: ws0.project.id, shotId: shotB.id, durationSec: 2 });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: shotAId, kind: "image", sourceFilePath: imgFile });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: shotAId, kind: "speech", sourceFilePath: earlySpeechWav, durationSec: 1.2 });
    const wsReady = store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: shotB.id, kind: "image", sourceFilePath: imgFile });

    const preview = await renderShotSeamPreview({
      workspace: wsReady,
      projectDir: wsReady.dirPath,
      episodeId: epId,
      shotId: shotAId,
    });
    expect(preview.ok).toBe(true);
    const previewAbs = path.join(wsReady.dirPath, preview.mediaPath!);
    const { stderr } = await runMediaBinary(ff.ffmpegPath, [
      "-t", "1.5", "-i", previewAbs, "-af", "volumedetect", "-f", "null", "-",
    ]);
    const maxVolMatch = stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?|-\s*inf)\s*dB/i);
    const maxDb = maxVolMatch && !/inf/i.test(maxVolMatch[1]!) ? Number(maxVolMatch[1]) : -91;
    expect(maxDb).toBeLessThan(-50);
  });

  it("BUG-E + BUG-F: listProjects performs zero-migration read-only scan, and CAS skips redundant copy & hashes multi-chunk files", () => {
    const root = makeTempDir("aivora-p1-ef-");
    const legacyDir = path.join(root, "legacy_v1");
    const legacyDbPath = path.join(legacyDir, "project.db");
    const rawDb = openSqlite(legacyDbPath);
    rawDb.exec(`
      CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, aspect_ratio TEXT NOT NULL, style_preset TEXT NOT NULL, cover_asset_path TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE episodes (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, order_index INTEGER NOT NULL, title TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE shots (id TEXT PRIMARY KEY, scene_id TEXT NOT NULL, episode_id TEXT NOT NULL, order_index INTEGER NOT NULL, title TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO projects VALUES ('prj_leg1', '旧版未迁移工程', '16:9', '复古', NULL, '2025-01-01T00:00:00Z', '2025-01-02T00:00:00Z');
      INSERT INTO episodes VALUES ('ep_1', 'prj_leg1', 0, '第1集', '2025-01-02T00:00:00Z');
      INSERT INTO shots VALUES ('sh_1', 'sc_1', 'ep_1', 0, '镜01', '2025-01-02T00:00:00Z');
    `);
    rawDb.close();

    const store = new ProjectStore(root);
    stores.push(store);
    const listed = store.listProjects();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe("prj_leg1");
    expect(listed[0]?.episodeCount).toBe(1);
    expect(listed[0]?.shotCount).toBe(1);

    // Verify listProjects() did NOT mutate/migrate the legacy DB on disk!
    const checkRo = openSqlite(legacyDbPath, { readOnly: true });
    const hasMigTable = checkRo.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`,
    );
    checkRo.close();
    expect(hasMigTable).toBeUndefined();

    // BUG-F: Multi-chunk (> 9 MiB) streaming hash + zero-copy CAS dedup
    const bigFile = path.join(root, "multi_chunk.mp4");
    const nineMb = Buffer.alloc(9 * 1024 * 1024, 0x5a);
    nineMb.write("AIVORA_HEADER", 0);
    nineMb.write("AIVORA_TAIL", nineMb.length - 16);
    writeFileSync(bigFile, nineMb);
    const expectedSha = createHash("sha256").update(nineMb).digest("hex");
    expect(sha256FileSyncChunked(bigFile)).toBe(expectedSha);

    const casDir = makeTempDir("aivora-cas-");
    const firstStage = stageContentAddressedAsset({
      projectDir: casDir,
      sourceFilePath: bigFile,
      allowedExts: new Set([".mp4"]),
    });
    expect(firstStage.reusedExisting).toBe(false);
    const stagedAbs = path.join(casDir, firstStage.mediaPath);
    const fixedPast = new Date("2024-06-01T00:00:00Z");
    utimesSync(stagedAbs, fixedPast, fixedPast);
    const mtimeBefore = statSync(stagedAbs).mtimeMs;

    const secondStage = stageContentAddressedAsset({
      projectDir: casDir,
      sourceFilePath: bigFile,
      allowedExts: new Set([".mp4"]),
    });
    expect(secondStage.reusedExisting).toBe(true);
    expect(statSync(stagedAbs).mtimeMs).toBe(mtimeBefore);
  });

  it("BUG-G + Parallel Export: concurrent openProject during publish never aborts live delivery journal and parallel workers keep deterministic order", async () => {
    const ordered = await mapWithConcurrency([30, 5, 15, 1], 3, async (ms, idx) => {
      await new Promise((r) => setTimeout(r, ms));
      return `seg_${idx}`;
    });
    expect(ordered).toEqual(["seg_0", "seg_1", "seg_2", "seg_3"]);

    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath) return;

    const root = makeTempDir("aivora-p1-bugg-");
    const store = new ProjectStore(root);
    stores.push(store);
    const ws0 = store.createProject({ name: "并发导出日志保护", aspectRatio: "16:9", stylePreset: "写实" });
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;
    const s2 = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: scId });

    const clip1 = path.join(root, "c1.mp4");
    const clip2 = path.join(root, "c2.mp4");
    await runMediaBinary(ff.ffmpegPath, ["-y", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=1.2", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip1]);
    await runMediaBinary(ff.ffmpegPath, ["-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30:duration=1.2", "-f", "lavfi", "-i", "sine=frequency=660:duration=1.2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip2]);

    store.updateShot({ projectId: ws0.project.id, shotId: ws0.shots[0]!.id, durationSec: 1.2 });
    store.updateShot({ projectId: ws0.project.id, shotId: s2.id, durationSec: 1.2 });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: ws0.shots[0]!.id, kind: "video", sourceFilePath: clip1, durationSec: 1.2 });
    const wsReady = store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: s2.id, kind: "video", sourceFilePath: clip2, durationSec: 1.2 });

    const digest = computeEpisodeExportSnapshotDigest(wsReady, epId);
    store.withProjectDb(wsReady.project.id, (db) => recordEpisodeReviewSignOff(db, epId, digest));
    const wsSigned = store.openProject(wsReady.project.id);

    let concurrentOpenRanBeforePublish = false;
    const outMp4 = path.join(root, "formal_out.mp4");
    const res = await exportEpisodeToMp4({
      workspace: wsSigned,
      projectDir: wsSigned.dirPath,
      episodeId: epId,
      outputPath: outMp4,
      exportMode: "formal",
      projects: store,
      fsOps: {
        link: async (existingPath, newPath) => {
          // Simulate concurrent openProject() BEFORE target file is linked on disk!
          store.openProject(wsSigned.project.id);
          concurrentOpenRanBeforePublish = true;
          const { link } = await import("node:fs/promises");
          await link(existingPath, newPath);
        },
      },
    });

    expect(concurrentOpenRanBeforePublish).toBe(true);
    expect(res.ok).toBe(true);
    const outSha = sha256FileSyncChunked(outMp4);
    const passed = store.withProjectDb(wsSigned.project.id, (db) =>
      hasPassedFormalDeliveryRecord(db, wsSigned.project.id, epId, digest, outSha),
    );
    expect(passed).toBe(true);
  });
});
