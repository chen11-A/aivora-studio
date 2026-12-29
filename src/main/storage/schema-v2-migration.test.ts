import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createVerifiedRollingBackup, listVerifiedBackups } from "./backup-manager";
import { ProjectStore } from "./project-store";
import { initProjectSchema, PROJECT_SCHEMA_SQL } from "./schema";
import { runV2SchemaMigrations, V2_MIGRATIONS } from "./schema-v2-migration";
import { openSqlite } from "./sqlite-driver";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function createLegacyProjectDb(dir: string) {
  const db = openSqlite(path.join(dir, "project.db"));
  db.exec(PROJECT_SCHEMA_SQL);
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO projects (id, name, aspect_ratio, style_preset, created_at, updated_at) VALUES (?, ?, '16:9', '电影', ?, ?)`,
    "prj_legacy",
    "旧版工程",
    now,
    now,
  );
  db.run(
    `INSERT INTO episodes (id, project_id, order_index, title, script_text, updated_at) VALUES ('ep_1', 'prj_legacy', 0, '第1集', '原文台词', ?)`,
    now,
  );
  db.run(
    `INSERT INTO scenes (id, episode_id, order_index, title, summary) VALUES ('sc_1', 'ep_1', 0, '第一场', '旧场')`,
  );
  db.run(
    `INSERT INTO shots (id, scene_id, episode_id, order_index, title, visual_prompt, updated_at) VALUES ('sh_1', 'sc_1', 'ep_1', 0, '旧镜', '旧描述', ?)`,
    now,
  );
  return db;
}

describe("schema-v2-migration backup-first incremental migration", () => {
  it("retains the original baseline across repeated partially successful upgrades", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aivora-migration-retry-"));
    tempDirs.push(dir);
    const db = createLegacyProjectDb(dir);
    const migrations = [
      { version: "test_first", description: "first", apply: (tx: typeof db) => tx.exec("CREATE TABLE retry_first (id TEXT)") },
      { version: "test_second", description: "fail", apply: () => { throw new Error("interrupted"); } },
    ];
    for (let i = 0; i < 10; i++) {
      expect(() => runV2SchemaMigrations(db, { projectDir: dir, migrations })).toThrow("interrupted");
    }
    createVerifiedRollingBackup(dir, db, { keepCount: 1, label: "other" });
    const backups = listVerifiedBackups(dir);
    expect(backups).toHaveLength(2);
    const baselineEntry = backups.find((backup) => backup.fileName.includes("pre-v2-migrate"));
    expect(baselineEntry).toBeDefined();
    const baseline = openSqlite(baselineEntry!.filePath, { readOnly: true });
    expect(baseline.integrityCheck()).toBe(true);
    expect(baseline.get("SELECT name FROM sqlite_master WHERE name = 'retry_first'")).toBeUndefined();
    baseline.close();
    db.close();
  });
  it("creates a verified VACUUM INTO backup before migrating legacy DB, defaults legacy shots to draft, and is idempotent on replay/reopen", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aivora-v2mig-"));
    tempDirs.push(dir);
    const db = createLegacyProjectDb(dir);

    // 1. First migration on legacy DB creates verified backup and applies v2 tables/columns
    expect(listVerifiedBackups(dir)).toHaveLength(0);
    initProjectSchema(db, dir);

    const backups = listVerifiedBackups(dir);
    expect(backups).toHaveLength(1);
    const verifyBackup = openSqlite(backups[0]!.filePath);
    expect(verifyBackup.integrityCheck()).toBe(true);
    // Pre-migration backup does NOT yet contain v2 production_sheets table
    const preTables = verifyBackup
      .all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .map((r) => r.name);
    expect(preTables).not.toContain("production_sheets");
    expect(verifyBackup.all<{ name: string }>("PRAGMA table_info(shots)").some((c) => c.name === "speech_style")).toBe(false);
    verifyBackup.close();

    // 2. Migrated DB has v2 tables and legacy shots MUST default to 'draft' (never fake approval!)
    const shotRow = db.get<{ approval_status: string; shot_spec_json: string | null }>(
      `SELECT approval_status, shot_spec_json FROM shots WHERE id = 'sh_1'`,
    );
    expect(shotRow?.approval_status).toBe("draft");
    expect(shotRow?.shot_spec_json).toBeNull();
    expect(db.get<{ speech_style: string }>("SELECT speech_style FROM shots WHERE id = 'sh_1'")?.speech_style).toBe("");
    expect(
      db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM schema_migrations`)?.c,
    ).toBe(V2_MIGRATIONS.length);

    // 3. Replaying migration / reopening DB is idempotent and does NOT create redundant backups
    const replay = runV2SchemaMigrations(db, { projectDir: dir });
    expect(replay.appliedVersions).toHaveLength(0);
    expect(replay.backupCreated).toBeNull();
    expect(listVerifiedBackups(dir)).toHaveLength(1);
    db.close();

    const reopened = openSqlite(path.join(dir, "project.db"));
    initProjectSchema(reopened, dir);
    expect(reopened.integrityCheck()).toBe(true);
    expect(listVerifiedBackups(dir)).toHaveLength(1);
    reopened.close();
  });

  it("rolls back cleanly on mid-migration failure while preserving the verified pre-migration backup", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "aivora-v2mig-fail-"));
    tempDirs.push(dir);
    const db = createLegacyProjectDb(dir);

    expect(() =>
      runV2SchemaMigrations(db, {
        projectDir: dir,
        migrations: [
          {
            version: "v2.0.0_broken_test",
            description: "simulate failure",
            apply: (txDb) => {
              txDb.exec(`CREATE TABLE temp_should_rollback (id TEXT PRIMARY KEY);`);
              throw new Error("模拟迁移 SQL 异常");
            },
          },
        ],
      }),
    ).toThrow("模拟迁移 SQL 异常");

    // Failed migration rolled back completely; table was NOT left behind and version NOT recorded
    expect(db.isInTransaction()).toBe(false);
    expect(
      db.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'temp_should_rollback'`,
      ),
    ).toBeUndefined();
    expect(
      db.get<{ version: string }>(
        `SELECT version FROM schema_migrations WHERE version = 'v2.0.0_broken_test'`,
      ),
    ).toBeUndefined();

    // Pre-migration backup remains intact and verified
    const backups = listVerifiedBackups(dir);
    expect(backups).toHaveLength(1);
    const bkpDb = openSqlite(backups[0]!.filePath);
    expect(bkpDb.integrityCheck()).toBe(true);
    bkpDb.close();
    db.close();
  });

  it("FIX-01: ProjectStore startup scanProjects() does NOT mutate legacy DB, and openProject() backs up pre-DDL legacy schema before migrating", () => {
    const wsRoot = mkdtempSync(path.join(tmpdir(), "aivora-fix01-ws-"));
    tempDirs.push(wsRoot);
    const legacyDir = path.join(wsRoot, "旧工程_1_9_3");
    mkdirSync(legacyDir, { recursive: true });
    const legacyDb = createLegacyProjectDb(legacyDir);
    legacyDb.close();

    // 1. Constructing ProjectStore triggers scanProjects() -> MUST remain strictly read-only
    const store = new ProjectStore(wsRoot);
    const inspectAfterScan = openSqlite(path.join(legacyDir, "project.db"));
    const hasMigAfterScan = inspectAfterScan.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`,
    );
    inspectAfterScan.close();
    expect(hasMigAfterScan).toBeUndefined();
    expect(listVerifiedBackups(legacyDir)).toHaveLength(0);

    // 2. Opening the project triggers backup-BEFORE-DDL -> backup preserves legacy pre-migration schema!
    const opened = store.openProject("prj_legacy");
    expect(opened.project.id).toBe("prj_legacy");
    expect(opened.episodes[0]).toMatchObject({ scriptText: "原文台词", adaptationSourceText: null });
    const backups = listVerifiedBackups(legacyDir);
    expect(backups).toHaveLength(1);
    expect(backups[0]!.fileName).toContain("pre-v2-migrate");

    const backupDb = openSqlite(backups[0]!.filePath);
    expect(backupDb.integrityCheck()).toBe(true);
    const backupHasV2Table = backupDb.get<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'budget_ledger'`,
    );
    expect(backupHasV2Table).toBeUndefined();
    backupDb.close();
    store.closeAll();
  });
});
