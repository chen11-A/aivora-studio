import { describe, expect, it } from "vitest";
import { openSqlite } from "./sqlite-driver";
import { initProjectSchema } from "./schema";
import { runV2SchemaMigrations } from "./schema-v2-migration";
import { hasUnknownProjectMigrations } from "./schema-compatibility";

describe("v3.2.0 schema migrations and immutable audit cascade safety", () => {
  it("applies v3.2.0 021-023 migrations cleanly and recognizes all migration keys", () => {
    const db = openSqlite(":memory:");
    try {
      initProjectSchema(db);
      expect(hasUnknownProjectMigrations(db)).toBe(false);

      const applied = db
        .all<{ version: string }>(`SELECT version FROM schema_migrations ORDER BY version`)
        .map((r) => r.version);
      expect(applied).toContain("v3.2.0_021_director_and_dialogue_guard");
      expect(applied).toContain("v3.2.0_022_budget_hard_freeze_and_reviews");
      expect(applied).toContain("v3.2.0_023_export_feedback_mcp_and_content_mode");

      const policyCols = db.all<{ name: string }>(`PRAGMA table_info(budget_policies)`).map((c) => c.name);
      expect(policyCols).toContain("hard_freeze");

      const epCols = db.all<{ name: string }>(`PRAGMA table_info(episodes)`).map((c) => c.name);
      expect(epCols).toContain("content_mode");

      // Re-running migrations should be idempotent.
      const rerun = runV2SchemaMigrations(db);
      expect(rerun.appliedVersions).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps director_attempt_reviews, budget_manual_reviews, and mcp_change_audit immutable while still allowing DELETE FROM projects", () => {
    const db = openSqlite(":memory:");
    try {
      initProjectSchema(db);
      const now = new Date().toISOString();

      db.run(
        `INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
        "proj_1",
        "Test Project",
        now,
        now,
      );
      db.run(
        `INSERT INTO episodes (id, project_id, order_index, title, updated_at) VALUES (?, ?, 0, 'Ep 1', ?)`,
        "ep_1",
        "proj_1",
        now,
      );
      db.run(
        `INSERT INTO director_attempt_reviews (
          id, project_id, original_project_id, episode_id, input_digest, scene_label, model_label,
          ledger_id, original_created_at, reviewed_at, charge_outcome, declared_cents, ledger_snapshot
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        "rev_1",
        "proj_1",
        "proj_1",
        "ep_1",
        "dig_1",
        "Scene 1",
        "gpt-5.4",
        null,
        now,
        now,
        "no_charge",
        0,
        "",
      );
      db.run(
        `INSERT INTO budget_manual_reviews (
          id, project_id, ledger_id, ledger_snapshot_json, snapshot_sha256, declared_cents, evidence_note, reviewed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        "brev_1",
        "proj_1",
        "led_1",
        "{}",
        "sha_1",
        100,
        "manual confirmed",
        now,
      );
      db.run(
        `INSERT INTO mcp_change_audit (
          id, origin_project_id, change_id, action, details_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
        "maud_1",
        "proj_1",
        "chg_1",
        "approved",
        "{}",
        now,
      );

      // Direct UPDATE/DELETE on immutable audit tables must abort.
      expect(() =>
        db.run(`UPDATE budget_manual_reviews SET declared_cents = 0 WHERE id = ?`, "brev_1"),
      ).toThrow(/immutable/);
      expect(() => db.run(`DELETE FROM director_attempt_reviews WHERE id = ?`, "rev_1")).toThrow(/immutable/);
      expect(() => db.run(`DELETE FROM mcp_change_audit WHERE id = ?`, "maud_1")).toThrow(/immutable/);

      // Deleting the parent project must succeed cleanly without hitting immutable DELETE triggers.
      expect(() => db.run(`DELETE FROM projects WHERE id = ?`, "proj_1")).not.toThrow();

      // Immutable audit evidence remains preserved after parent deletion.
      const remainingReviews = db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM director_attempt_reviews`)?.c;
      const remainingBudgetReviews = db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM budget_manual_reviews`)?.c;
      const remainingMcpAudit = db.get<{ c: number }>(`SELECT COUNT(*) AS c FROM mcp_change_audit`)?.c;
      expect(remainingReviews).toBe(1);
      expect(remainingBudgetReviews).toBe(1);
      expect(remainingMcpAudit).toBe(1);
    } finally {
      db.close();
    }
  });
});
