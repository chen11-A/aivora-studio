import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "./project-store";
import { openSqlite } from "./sqlite-driver";
import { V2_MIGRATIONS } from "./schema-v2-migration";
import { spawnSync } from "node:child_process";
import { listVerifiedBackups } from "./backup-manager";

it("does not quarantine an actively referenced asset when its Windows path casing differs", () => {
  if (process.platform !== "win32") return;
  const root = mkdtempSync(path.join(tmpdir(), "aivora-r05-case-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "R05 独立复审", aspectRatio: "16:9" });
    const asset = path.join(ws.dirPath, "assets", "voice.wav");
    writeFileSync(asset, "active voice");
    store.withProjectDb(ws.project.id, (db) => db.run(
      "INSERT INTO assets (id, project_id, kind, name, media_path, updated_at) VALUES (?, ?, 'character', 'test', ?, ?)",
      "r05-case", ws.project.id, "assets/VOICE.WAV", new Date().toISOString(),
    ));
    expect(existsSync(path.join(ws.dirPath, "assets", "VOICE.WAV"))).toBe(true);
    const preview = store.cleanUnreferencedAssets(ws.project.id, undefined, true);
    expect(preview.candidates.map((item) => item.path)).not.toContain("assets/voice.wav");
    expect(existsSync(asset)).toBe(true);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});

it("does not apply this version's migrations to a future-version archive during recovery", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-future-archive-"));
  const source = new ProjectStore(path.join(root, "source"));
  const destination = new ProjectStore(path.join(root, "destination"));
  try {
    const ws = source.createProject({ name: "future archive", aspectRatio: "16:9" });
    const missing = V2_MIGRATIONS[V2_MIGRATIONS.length - 1]!.version;
    source.withProjectDb(ws.project.id, (db) => {
      db.run("DELETE FROM schema_migrations WHERE version = ?", missing);
      db.run("INSERT INTO schema_migrations (version, description, applied_at) VALUES ('future_review', 'future version', ?)", new Date().toISOString());
    });
    const zip = path.join(root, "future.zip");
    await source.exportArchiveToPath(ws.project.id, zip);
    let restoredDir: string | undefined;
    try { restoredDir = (await destination.importArchiveFromPath(zip)).dirPath; }
    catch (error) {
      expect(String(error)).toMatch(/未知|版本|迁移/);
      restoredDir = destination.listProjects()[0]?.dirPath;
    }
    if (restoredDir) {
      destination.closeAll();
      const db = openSqlite(path.join(restoredDir, "project.db"), { readOnly: true });
      try { expect(db.get("SELECT version FROM schema_migrations WHERE version = ?", missing)).toBeUndefined(); }
      finally { db.close(); }
    }
  } finally { source.closeAll(); destination.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 30000);

it("does not silently open an old shot whose scene record is missing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-orphan-scene-"));
  const store = new ProjectStore(root);
  const reopened = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "orphan scene", aspectRatio: "16:9" });
    store.withProjectDb(ws.project.id, (db) => {
      db.exec("PRAGMA foreign_keys = OFF");
      db.run("UPDATE shots SET scene_id = ? WHERE id = ?", "missing-scene", ws.shots[0]!.id);
      db.exec("PRAGMA foreign_keys = ON");
    });
    store.closeAll();
    let open: ReturnType<ProjectStore["openProject"]> | undefined;
    try { open = reopened.openProject(ws.project.id); }
    catch (error) { expect(String(error)).toMatch(/场|scene|完整|修复/i); }
    if (open) {
      const shot = open.shots.find((item) => item.id === ws.shots[0]!.id)!;
      expect(open.scenes.some((scene) => scene.id === shot.sceneId && scene.episodeId === shot.episodeId)).toBe(true);
    }
  } finally { store.closeAll(); reopened.closeAll(); rmSync(root, { recursive: true, force: true }); }
});

it("retains the pre-upgrade database after abrupt process exit inside a later migration", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-crash-migration-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "crash baseline", aspectRatio: "16:9" });
    store.closeAll();
    const script = `
      const fs=require('node:fs'),ts=require('typescript'),path=require('node:path');
      require.extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}}).outputText,f);
      const {openSqlite}=require(path.resolve('src/main/storage/sqlite-driver.ts'));
      const {runV2SchemaMigrations}=require(path.resolve('src/main/storage/schema-v2-migration.ts'));
      const dir=process.argv[1],db=openSqlite(path.join(dir,'project.db'));
      runV2SchemaMigrations(db,{projectDir:dir,migrations:[
        {version:'review_crash_1',description:'first',apply:d=>d.exec('CREATE TABLE review_committed (id TEXT)')},
        {version:'review_crash_2',description:'abrupt',apply:d=>{d.exec('CREATE TABLE review_uncommitted (id TEXT)');process.exit(73)}}
      ]});
    `;
    const child = spawnSync(process.execPath, ["-e", script, ws.dirPath], { cwd: process.cwd(), encoding: "utf8" });
    expect(child.status, child.stderr).toBe(73);
    const db = openSqlite(path.join(ws.dirPath, "project.db"), { readOnly: true });
    try {
      expect(db.integrityCheck()).toBe(true);
      expect(db.get("SELECT name FROM sqlite_master WHERE name = 'review_committed'")).toBeDefined();
      expect(db.get("SELECT name FROM sqlite_master WHERE name = 'review_uncommitted'")).toBeUndefined();
    } finally { db.close(); }
    const baseline = listVerifiedBackups(ws.dirPath).find((entry) => entry.fileName.includes("pre-v2-migrate"));
    expect(baseline).toBeDefined();
    const backup = openSqlite(baseline!.filePath, { readOnly: true });
    try {
      expect(backup.integrityCheck()).toBe(true);
      expect(backup.get("SELECT name FROM sqlite_master WHERE name = 'review_committed'")).toBeUndefined();
      expect(backup.get<{ name: string }>("SELECT name FROM projects")?.name).toBe("crash baseline");
    } finally { backup.close(); }
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 30000);
