import { describe, expect, it } from "vitest";
import { openSqlite } from "./sqlite-driver";
import { initProjectSchema, PROJECT_SCHEMA_SQL } from "./schema";
import {
  assertKnownProjectMigrations,
  COMPATIBLE_REMOTE_V31_MIGRATIONS,
  hasUnknownProjectMigrations,
} from "./schema-compatibility";
import { V2_MIGRATIONS } from "./schema-v2-migration";

describe("dual-lineage SQLite migration compatibility (remote 3d85319 <-> local v3.3)", () => {
  it("recognizes remote 3d85319 migration keys (021-042), upgrades schema cleanly, fixes director_attempt_reviews CASCADE deadlock, and preserves audit rows", () => {
    const db = openSqlite(":memory:");
    try {
      // Simulate a project.db created on remote `develop @ 3d85319` (base schema + v2 up to 020 + remote 021-042)
      db.exec(PROJECT_SCHEMA_SQL);
      db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version TEXT PRIMARY KEY,
          description TEXT NOT NULL DEFAULT '',
          applied_at TEXT NOT NULL
        );
      `);
      const now = new Date().toISOString();
      for (const mig of V2_MIGRATIONS) {
        if (mig.version.startsWith("v3.2.") || mig.version.startsWith("v3.3.")) continue;
        mig.apply(db);
        db.run(
          `INSERT INTO schema_migrations (version, description, applied_at) VALUES (?, ?, ?)`,
          mig.version,
          mig.description,
          now,
        );
      }

      // Create legacy remote tables exactly as 3d85319 created them (including the broken CASCADE+ABORT trigger on director_attempt_reviews)
      db.exec(`
        CREATE TABLE visual_spec_versions (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          scope_type TEXT NOT NULL CHECK(scope_type IN ('project', 'scene', 'shot')),
          scope_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          content_json TEXT NOT NULL,
          content_sha256 TEXT NOT NULL,
          reason TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          PRIMARY KEY(project_id, scope_type, scope_id, revision)
        );
        CREATE TABLE story_fact_shot_bindings (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          shot_id TEXT PRIMARY KEY REFERENCES shots(id) ON DELETE CASCADE,
          branch TEXT NOT NULL,
          before_order INTEGER NOT NULL,
          snapshot_digest TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE shot_motion_reviews (
          shot_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          take_id TEXT NOT NULL,
          media_sha256 TEXT NOT NULL,
          basis TEXT NOT NULL,
          source_motion TEXT NOT NULL,
          primary_executor TEXT NOT NULL,
          overlay_approved INTEGER NOT NULL,
          reviewed_at TEXT NOT NULL
        );
        CREATE TABLE director_attempt_reviews (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          episode_id TEXT NOT NULL,
          input_digest TEXT NOT NULL,
          scene_label TEXT NOT NULL,
          model_label TEXT NOT NULL,
          ledger_id TEXT,
          original_created_at TEXT NOT NULL,
          reviewed_at TEXT NOT NULL,
          charge_outcome TEXT NOT NULL DEFAULT 'no_charge',
          declared_cents INTEGER,
          ledger_snapshot TEXT NOT NULL DEFAULT '',
          original_project_id TEXT NOT NULL DEFAULT ''
        );
        CREATE TRIGGER director_review_no_update
        BEFORE UPDATE OF episode_id, input_digest, scene_label, model_label, ledger_id, original_created_at, reviewed_at, charge_outcome, declared_cents, ledger_snapshot, original_project_id
        ON director_attempt_reviews
        BEGIN SELECT RAISE(ABORT, 'director review is immutable'); END;
        CREATE TRIGGER director_review_no_delete
        BEFORE DELETE ON director_attempt_reviews
        BEGIN SELECT RAISE(ABORT, 'director review is immutable'); END;
      `);

      for (const remoteVer of COMPATIBLE_REMOTE_V31_MIGRATIONS) {
        db.run(
          `INSERT INTO schema_migrations (version, description, applied_at) VALUES (?, 'remote 3d85319', ?)`,
          remoteVer,
          now,
        );
      }

      // Seed existing rows created on remote 3d85319
      db.run(`INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p_rem', 'Remote Project', ?, ?)`, now, now);
      db.run(`INSERT INTO episodes (id, project_id, order_index, title, updated_at) VALUES ('ep_rem', 'p_rem', 0, 'Ep 1', ?)`, now);
      db.run(`INSERT INTO scenes (id, episode_id, order_index, title) VALUES ('sc_rem', 'ep_rem', 0, 'Scene 1')`);
      db.run(`INSERT INTO shots (id, scene_id, episode_id, order_index, title, updated_at) VALUES ('sh_rem', 'sc_rem', 'ep_rem', 0, 'Shot 1', ?)`, now);
      db.run(
        `INSERT INTO visual_spec_versions (project_id, scope_type, scope_id, revision, content_json, content_sha256, reason, created_at)
         VALUES ('p_rem', 'project', 'p_rem', 1, '{}', 'sha1', 'remote init', ?)`,
        now,
      );
      db.run(
        `INSERT INTO story_fact_shot_bindings (project_id, shot_id, branch, before_order, snapshot_digest, updated_at)
         VALUES ('p_rem', 'sh_rem', 'main', 1, 'snap1', ?)`,
        now,
      );
      db.run(
        `INSERT INTO shot_motion_reviews (shot_id, project_id, take_id, media_sha256, basis, source_motion, primary_executor, overlay_approved, reviewed_at)
         VALUES ('sh_rem', 'p_rem', 'tk_1', 'sha_m', 'preview', 'model_camera_move', 'model', 1, ?)`,
        now,
      );
      db.run(
        `INSERT INTO director_attempt_reviews (
          id, project_id, episode_id, input_digest, scene_label, model_label, ledger_id,
          original_created_at, reviewed_at, charge_outcome, declared_cents, ledger_snapshot, original_project_id
        ) VALUES ('dar_1', 'p_rem', 'ep_rem', 'dig_1', 'Scene 1', 'gpt-5', NULL, ?, ?, 'no_charge', 0, 'snap', 'p_rem')`,
        now,
        now,
      );

      db.exec(`
        ALTER TABLE takes ADD COLUMN visual_spec_snapshot_json TEXT;
        INSERT INTO takes (id, shot_id, kind, version_number, media_path, created_at, visual_spec_snapshot_json)
        VALUES ('tk_1', 'sh_rem', 'video', 1, 'assets/test.mp4', 'T', '{"layers":[], "references":[]}'),
               ('tk_2', 'sh_rem', 'video', 2, 'assets/test2.mp4', 'T', NULL);
      `);

      // Must NOT lock the DB as unknown migration!
      expect(hasUnknownProjectMigrations(db)).toBe(false);
      expect(() => assertKnownProjectMigrations(db)).not.toThrow();

      // Upgrade via initProjectSchema
      initProjectSchema(db);

      // Verify reconciled columns & backfilled values
      const vsRow = db.get<{ frozen: number }>(`SELECT frozen FROM visual_spec_versions WHERE project_id = 'p_rem'`);
      expect(vsRow?.frozen).toBe(0);

      const sfbRow = db.get<{ acknowledged_exceptions_json: string }>(
        `SELECT acknowledged_exceptions_json FROM story_fact_shot_bindings WHERE shot_id = 'sh_rem'`,
      );
      expect(sfbRow?.acknowledged_exceptions_json).toBe("[]");

      const mrRow = db.get<{ source_motion_type: string; approval_note: string }>(
        `SELECT source_motion_type, approval_note FROM shot_motion_reviews WHERE shot_id = 'sh_rem'`,
      );
      expect(mrRow?.source_motion_type).toBe("model_camera_move");
      expect(mrRow?.approval_note).toBe("");

      expect(db.all("SELECT * FROM take_visual_spec_provenance")).toEqual([{
        take_id: "tk_1",
        project_id: "p_rem",
        shot_id: "sh_rem",
        snapshot_json: '{"layers":[], "references":[]}',
        effective_spec_digest: "",
        resolved_at: "T",
      }]);
      // A v3.3 review recorded after the earlier migration must win over remote evidence.
      db.exec(`
        UPDATE take_visual_spec_provenance SET effective_spec_digest = 'new', snapshot_json = '{"new":true}';
        DELETE FROM schema_migrations WHERE version = 'v3.3.0_033_import_remote_take_visual_snapshots';
      `);
      initProjectSchema(db);
      expect(db.get("SELECT effective_spec_digest, snapshot_json FROM take_visual_spec_provenance"))
        .toEqual({ effective_spec_digest: "new", snapshot_json: '{"new":true}' });

      // Verify hot lookup indexes exist
      const idxNames = db
        .all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'index'`)
        .map((r) => r.name);
      expect(idxNames).toContain("idx_shots_episode_order");
      expect(idxNames).toContain("idx_takes_shot_kind_selected");
      expect(idxNames).toContain("idx_takes_media_sha256");

      // Direct delete of immutable audit row must still abort
      expect(() => db.run(`DELETE FROM director_attempt_reviews WHERE id = 'dar_1'`)).toThrow(/immutable/);

      // Deleting the parent project must now SUCCEED (CASCADE deadlock fixed!) while preserving the audit row
      expect(() => db.run(`DELETE FROM projects WHERE id = 'p_rem'`)).not.toThrow();
      const preserved = db.get<{ id: string; original_project_id: string }>(
        `SELECT id, original_project_id FROM director_attempt_reviews WHERE id = 'dar_1'`,
      );
      expect(preserved).toEqual({ id: "dar_1", original_project_id: "p_rem" });
    } finally {
      db.close();
    }
  });

  it("repairs databases that already applied 031, preserving old reviews and allowing v3.3 writes", () => {
    const db = openSqlite(":memory:");
    try {
      initProjectSchema(db);
      db.exec(`
        DELETE FROM schema_migrations WHERE version = 'v3.3.0_032_write_compatible_motion_reviews';
        INSERT INTO projects (id, name, created_at, updated_at) VALUES ('p', 'Test', 'T', 'T');
        DROP TABLE shot_motion_reviews;
        CREATE TABLE shot_motion_reviews (
          shot_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, take_id TEXT NOT NULL, media_sha256 TEXT NOT NULL,
          basis TEXT NOT NULL, source_motion TEXT NOT NULL, primary_executor TEXT NOT NULL,
          overlay_approved INTEGER NOT NULL, reviewed_at TEXT NOT NULL,
          source_motion_type TEXT NOT NULL DEFAULT 'none', approval_note TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX idx_shot_motion_reviews_project ON shot_motion_reviews(project_id);
        INSERT INTO shot_motion_reviews VALUES
          ('s1','p','t1','sha1','old1','still','post',1,'T','source_video_motion','note'),
          ('s2','p','t2','sha2','old2','moving','source',1,'T','source_video_motion',''),
          ('s3','p','t3','sha3','old3','unknown','post',1,'T','source_video_motion','');
      `);

      initProjectSchema(db);
      expect(db.all("SELECT source_motion_type, primary_executor, overlay_approved, approval_note FROM shot_motion_reviews ORDER BY shot_id"))
        .toEqual([
          { source_motion_type: "none", primary_executor: "post_motion", overlay_approved: 1, approval_note: "note" },
          { source_motion_type: "source_video_motion", primary_executor: "source_video_motion", overlay_approved: 1, approval_note: "" },
          { source_motion_type: "source_video_motion", primary_executor: "post_motion", overlay_approved: 0, approval_note: "" },
        ]);
      // Same columns as saveShotMotionReview. Remote 041 left source_motion NOT NULL.
      db.run(`INSERT OR REPLACE INTO shot_motion_reviews (
        shot_id, project_id, take_id, media_sha256, basis,
        source_motion_type, primary_executor, overlay_approved, approval_note, reviewed_at
      ) VALUES ('s1','p','new','sha4','new basis','model_camera_move','post_motion',1,'ok','T2')`);
      initProjectSchema(db);
      expect(db.get("SELECT approval_note FROM shot_motion_reviews WHERE shot_id = 's1'")).toEqual({ approval_note: "ok" });
      expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
      expect(db.get("SELECT COUNT(*) AS n FROM shot_motion_reviews")).toEqual({ n: 3 });
      db.run("DELETE FROM projects WHERE id = 'p'");
      expect(db.get("SELECT COUNT(*) AS n FROM shot_motion_reviews")).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it("still rejects genuinely unknown future migrations", () => {
    const db = openSqlite(":memory:");
    try {
      initProjectSchema(db);
      db.run(
        `INSERT INTO schema_migrations (version, description, applied_at) VALUES ('v9.9.9_999_future', 'future', ?)`,
        new Date().toISOString(),
      );
      expect(hasUnknownProjectMigrations(db)).toBe(true);
      expect(() => assertKnownProjectMigrations(db)).toThrow(/未知数据库迁移/);
    } finally {
      db.close();
    }
  });
});
