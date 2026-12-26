import { linkSync, unlinkSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectStore } from "./project-store";
import { listVerifiedBackups } from "./backup-manager";
import { openSqlite } from "./sqlite-driver";
import { trackPaidGeneration } from "../jobs/in-flight-generation";

describe("project recovery boundaries", () => {
  it("creates independent practice copies without opening or changing a same-name user project", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-demo-copies-"));
    const store = new ProjectStore(root);
    const reopened = new ProjectStore(root);
    try {
      const own = store.createProject({ name: "晚照书店", aspectRatio: "16:9", initialScript: "用户自己的原文" });
      const first = store.openDemoProject();
      const second = store.openDemoProject();
      expect(new Set([own.project.id, first.project.id, second.project.id]).size).toBe(3);
      expect(first.project.name).toContain("练习副本");
      const secondEpisode = first.episodes.find((episode) => episode.orderIndex === 1)!;
      expect(first.scenes.some((scene) => scene.episodeId === secondEpisode.id)).toBe(true);
      expect(first.shots.some((shot) => shot.episodeId === secondEpisode.id && first.scenes.some((scene) => scene.id === shot.sceneId && scene.episodeId === secondEpisode.id))).toBe(true);
      store.closeAll();
      expect(reopened.openProject(own.project.id).episodes[0]!.scriptText).toBe("用户自己的原文");
      expect(reopened.openProject(first.project.id).episodes[0]!.scriptText).not.toBe("用户自己的原文");
      expect(reopened.listProjects()).toHaveLength(3);
    } finally { store.closeAll(); reopened.closeAll(); rmSync(root, { recursive: true, force: true }); }
  });
  it("rediscovers a dot-prefixed project after restart", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-dot-project-"));
    const store = new ProjectStore(root);
    const reopened = new ProjectStore(root);
    try {
      const project = store.createProject({ name: ".draft", aspectRatio: "16:9", stylePreset: "" });
      store.closeAll();
      expect(reopened.listProjects().map((item) => item.id)).toContain(project.project.id);
      expect(reopened.openProject(project.project.id).project.name).toBe(".draft");
    } finally { store.closeAll(); reopened.closeAll(); rmSync(root, { recursive: true, force: true }); }
  });
  it("keeps an explicitly unlinked speaker and opens unknown migrations read-only for backup", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-compatibility-"));
    const store = new ProjectStore(root);
    const reopened = new ProjectStore(root);
    try {
      const ws = store.createProject({ name: "compat", aspectRatio: "16:9", stylePreset: "" });
      const id = ws.project.id;
      store.updateShot({ projectId: id, shotId: ws.shots[0]!.id, speaker: "演员", dialogue: "台词", speakerAssetId: null, speakerStatus: "confirmed" });
      store.createAsset({ projectId: id, kind: "character", name: "演员" });
      store.closeAll();
      reopened.openProject(id);
      reopened.withProjectDb(id, (db) => {
        expect(db.get<{ speaker_asset_id: string | null }>("SELECT speaker_asset_id FROM shots WHERE id = ?", ws.shots[0]!.id)?.speaker_asset_id).toBeNull();
        db.run("INSERT INTO schema_migrations (version, description, applied_at) VALUES ('future_fixture', '', ?)", new Date().toISOString());
      });
      reopened.closeAll();
      expect(store.openProject(id).project.name).toBe("compat");
      expect(() => store.updateProjectSettings({ projectId: id, name: "changed" })).toThrow("未知数据库迁移");
      expect(() => store.deleteProject(id)).toThrow("未知数据库迁移");
      await store.exportArchiveToPath(id, path.join(root, "future-copy.zip"));
      expect(existsSync(path.join(root, "future-copy.zip"))).toBe(true);
    } finally { store.closeAll(); reopened.closeAll(); rmSync(root, { recursive: true, force: true }); }
  });
  it("refuses a shared database inode before migration and reopens independent files twice", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-hardlink-"));
    const store = new ProjectStore(root);
    try {
      const ws = store.createProject({ name: "副本", aspectRatio: "16:9" });
      const id = ws.project.id;
      store.closeAll();
      const alias = path.join(root, "other.db");
      linkSync(path.join(ws.dirPath, "project.db"), alias);
      expect(() => store.openProject(id)).toThrow("独立文件");
      unlinkSync(alias);
      for (let i = 0; i < 2; i++) {
        expect(store.openProject(id).episodes[0]!.id).toBe(ws.episodes[0]!.id);
        store.closeAll();
      }
    } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
  });

  it("freezes an open project when a duplicate ID appears", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-duplicate-"));
    const store = new ProjectStore(root);
    try {
      const project = store.createProject({ name: "alpha", aspectRatio: "16:9", stylePreset: "" });
      const id = project.project.id;
      store.withProjectDb(id, (db) => db.exec("PRAGMA wal_checkpoint(FULL)"));
      cpSync(store.resolveProjectDir(id)!, path.join(root, "zcopy"), { recursive: true });
      expect(store.listProjects().filter((item) => item.id === id)).toHaveLength(2);
      expect(() => store.openProject(id)).toThrow();
      expect(() => store.deleteProject(id)).toThrow();
    } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
  });

  it("cleans only previewed unchanged files that are still unreferenced", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-clean-preview-"));
    const store = new ProjectStore(root);
    try {
      const ws = store.createProject({ name: "preview", aspectRatio: "16:9", stylePreset: "" });
      for (const name of ["safe.txt", "changed.txt", "newref.txt"]) writeFileSync(path.join(ws.dirPath, "assets", name), "before");
      const preview = store.cleanUnreferencedAssets(ws.project.id, undefined, true);
      expect(preview.candidates.map((entry) => entry.path)).toContain("assets/safe.txt");
      writeFileSync(path.join(ws.dirPath, "assets", "changed.txt"), "after");
      writeFileSync(path.join(ws.dirPath, "assets", "new.txt"), "new");
      store.withProjectDb(ws.project.id, (db) => db.run("INSERT INTO assets (id, project_id, kind, name, media_path, updated_at) VALUES ('new-ref', ?, 'character', 'new', 'assets/newref.txt', ?)", ws.project.id, new Date().toISOString()));
      const result = store.cleanUnreferencedAssets(ws.project.id, preview.candidates);
      expect(result.removedFiles).toBe(1);
      expect(result.skipped).toBe(2);
      expect(existsSync(path.join(ws.dirPath, "assets", "safe.txt"))).toBe(false);
      for (const name of ["changed.txt", "newref.txt", "new.txt"]) expect(existsSync(path.join(ws.dirPath, "assets", name))).toBe(true);
    } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
  });

  it("rejects a scene from another episode and keeps music used in another episode", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-cross-episode-"));
    const store = new ProjectStore(root);
    try {
      const project = store.createProject({ name: "alpha", aspectRatio: "16:9", stylePreset: "" });
      const id = project.project.id;
      const second = store.createEpisode(id);
      expect(() => store.createShot({ projectId: id, episodeId: second.id, sceneId: project.scenes[0]!.id })).toThrow();
      store.withProjectDb(id, (db) => {
        db.run("DELETE FROM scenes WHERE episode_id = ?", second.id);
        db.run("INSERT INTO assets (id, project_id, kind, name, updated_at) VALUES (?, ?, 'music', 'music', ?)", "music_1", id, new Date().toISOString());
        db.run("UPDATE episodes SET bgm_cues_json = ? WHERE id = ?", JSON.stringify([{ assetId: "music_1" }]), project.episodes[0]!.id);
      });
      const shot = store.createShot({ projectId: id, episodeId: second.id, sceneId: "" });
      store.withProjectDb(id, (db) => expect(db.get<{ episode_id: string }>("SELECT episode_id FROM scenes WHERE id = ?", shot.sceneId)?.episode_id).toBe(second.id));
      expect(() => store.deleteProjectBgmCandidate(id, "music_1")).toThrow();
      store.withProjectDb(id, (db) => expect(db.get("SELECT id FROM assets WHERE id = 'music_1'")).toBeDefined());
    } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
  });

  it("preserves variant, voice, and nested undo references while quarantining an orphan", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-assets-"));
    const store = new ProjectStore(root);
    try {
      const project = store.createProject({ name: "alpha", aspectRatio: "16:9", stylePreset: "" });
      const id = project.project.id;
      const dir = store.resolveProjectDir(id)!;
      for (const name of ["look.png", "voice.wav", "turn.wav", "nested.wav", "orphan.png"]) writeFileSync(path.join(dir, "assets", name), "test");
      store.withProjectDb(id, (db) => {
        db.run("INSERT INTO assets (id, project_id, kind, name, updated_at, variants_json, voice_profile_json) VALUES (?, ?, 'character', 'a', ?, ?, ?)",
          "character", id, new Date().toISOString(), JSON.stringify([{ mediaPath: "assets/look.png" }]), JSON.stringify({ refAudioPath: "assets/voice.wav" }));
        db.run("UPDATE shots SET preserved_native_audio_json = ? WHERE id = ?",
          JSON.stringify({ mediaPath: "assets/turn.wav" }), project.shots[0]!.id);
        db.run("INSERT INTO director_undo_snapshots (episode_id, project_id, undo_token, snapshot_json, created_at) VALUES (?, ?, 'nested-token', ?, ?)", project.episodes[0]!.id, id,
          JSON.stringify({ projectId: id, episodeId: project.episodes[0]!.id, shots: [{ rawShotRow: { preserved_native_audio_json: JSON.stringify({ mediaPath: "assets/nested.wav" }) } }], takes: [] }), new Date().toISOString());
      });
      const finish = trackPaidGeneration(id, "test-ledger");
      try { expect(() => store.cleanUnreferencedAssets(id)).toThrow("任务运行"); } finally { finish(); }
      store.cleanUnreferencedAssets(id);
      expect(existsSync(path.join(dir, "assets", "look.png"))).toBe(true);
      expect(existsSync(path.join(dir, "assets", "voice.wav"))).toBe(true);
      expect(existsSync(path.join(dir, "assets", "turn.wav"))).toBe(true);
      expect(existsSync(path.join(dir, "assets", "nested.wav"))).toBe(true);
      const quarantine = path.join(dir, ".asset-quarantine");
      expect(readdirSync(quarantine).some((batch) => existsSync(path.join(quarantine, batch, "orphan.png")))).toBe(true);
      const selected = store.listQuarantinedAssets(id);
      expect(selected.map((item) => item.name)).toContain("orphan.png");
      const quarantined = path.join(quarantine, selected[0]!.batch, selected[0]!.name);
      writeFileSync(quarantined, "changed after preview");
      expect(store.restoreQuarantinedAssets(id, selected)).toEqual({ restored: 0, skipped: 1 });
      writeFileSync(quarantined, "test");
      writeFileSync(path.join(dir, "assets", "orphan.png"), "new content");
      expect(store.restoreQuarantinedAssets(id, selected)).toEqual({ restored: 0, skipped: 1 });
      rmSync(path.join(dir, "assets", "orphan.png"));
      expect(store.restoreQuarantinedAssets(id, selected)).toEqual({ restored: 1, skipped: 0 });
      expect(existsSync(path.join(dir, "assets", "orphan.png"))).toBe(true);
      rmSync(path.join(dir, "assets", "nested.wav"));
      await expect(store.exportArchiveToPath(id, path.join(root, "nested-missing.zip"))).rejects.toThrow("[DAMAGED_CONFIRM]");
    } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
  });

  it("unbinds external seam pack directories in restored shots and undo snapshots", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-restore-bindings-"));
    const store = new ProjectStore(root);
    try {
      const project = store.createProject({ name: "alpha", aspectRatio: "16:9", stylePreset: "" });
      const id = project.project.id;
      const shotId = project.shots[0]!.id;
      const external = path.join(root, "original-pack");
      mkdirSync(external);
      writeFileSync(path.join(external, "sentinel.txt"), "untouched");
      const seam = JSON.stringify({ seamContinuations: [{ id: "candidate", packDir: external, dropDir: path.join(external, "drop") }] });
      store.withProjectDb(id, (db) => {
        db.run("UPDATE shots SET seam_state_json = ?, performance_sheet_json = ? WHERE id = ?", seam, seam, shotId);
        db.run("INSERT INTO director_undo_snapshots (episode_id, project_id, undo_token, snapshot_json, created_at) VALUES (?, ?, 'binding-token', ?, ?)",
          project.episodes[0]!.id, id, JSON.stringify({ projectId: id, shots: [{ rawShotRow: { seam_state_json: seam, performance_sheet_json: seam }, seamState: JSON.parse(seam) }] }), new Date().toISOString());
      });
      const zip = path.join(root, "backup.zip");
      await store.exportArchiveToPath(id, zip);
      const restored = await store.importArchiveFromPath(zip);
      store.withProjectDb(restored.project.id, (db) => {
        const row = db.get<{ seam_state_json: string; performance_sheet_json: string }>("SELECT seam_state_json, performance_sheet_json FROM shots WHERE id = ?", shotId)!;
        for (const value of Object.values(row)) expect(JSON.parse(value).seamContinuations[0]).toMatchObject({ packDir: null, dropDir: null });
        const snapshot = JSON.parse(db.get<{ snapshot_json: string }>("SELECT snapshot_json FROM director_undo_snapshots WHERE undo_token = 'binding-token'")!.snapshot_json);
        expect(snapshot.shots[0].seamState.seamContinuations[0]).toMatchObject({ packDir: null, dropDir: null });
        expect(JSON.parse(snapshot.shots[0].rawShotRow.seam_state_json).seamContinuations[0]).toMatchObject({ packDir: null, dropDir: null });
        expect(JSON.parse(snapshot.shots[0].rawShotRow.performance_sheet_json).seamContinuations[0]).toMatchObject({ packDir: null, dropDir: null });
      });
      expect(readFileSync(path.join(external, "sentinel.txt"), "utf8")).toBe("untouched");
    } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
  });

  it("leaves mismatches read-only and backs up the confirmed copy before repairing its scenes", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-scene-repair-"));
    const store = new ProjectStore(root);
    let reopened: ProjectStore | undefined;
    try {
      const project = store.createProject({ name: "alpha", aspectRatio: "16:9", stylePreset: "" });
      const id = project.project.id;
      const dir = store.resolveProjectDir(id)!;
      const second = store.createEpisode(id);
      store.withProjectDb(id, (db) => db.run("UPDATE shots SET episode_id = ? WHERE id = ?", second.id, project.shots[0]!.id));
      store.closeAll();
      reopened = new ProjectStore(root);
      expect(reopened.openProject(id).readOnlyReason).toContain("分集不一致");
      expect(() => reopened!.withProjectDb(id, () => undefined)).toThrow(/分集不一致/);
      const zip = path.join(root, "repair-copy.zip");
      await reopened.exportArchiveToPath(id, zip);
      await expect(reopened.importArchiveFromPath(zip, { confirm: async () => false })).rejects.toThrow(/取消/);
      const restored = await reopened.importArchiveFromPath(zip, { confirm: async p => p.repair && p.sourceId === id && p.restoredId !== id });
      expect(restored.project.id).not.toBe(id);
      expect(reopened.openProject(id).readOnlyReason).toContain("分集不一致");
      expect(listVerifiedBackups(dir).some(item => item.fileName.includes("cross-episode-repair"))).toBe(false);
      reopened.withProjectDb(restored.project.id, (db) => expect(db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM shots JOIN scenes ON scenes.id = shots.scene_id WHERE shots.episode_id != scenes.episode_id",
      )?.n).toBe(0));
      const backup = listVerifiedBackups(restored.dirPath).find((entry) => entry.fileName.includes("cross-episode-repair"));
      expect(backup).toBeDefined();
      const original = openSqlite(backup!.filePath, { readOnly: true });
      try { expect(original.get<{ n: number }>("SELECT COUNT(*) AS n FROM shots JOIN scenes ON scenes.id = shots.scene_id WHERE shots.episode_id != scenes.episode_id")?.n).toBe(1); }
      finally { original.close(); }
    } finally { reopened?.closeAll(); store.closeAll(); rmSync(root, { recursive: true, force: true }); }
  });
});
