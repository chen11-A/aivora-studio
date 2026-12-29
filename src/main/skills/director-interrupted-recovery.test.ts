import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  authorizeAndReserveBudget,
  markBudgetEntryDispatched,
  settleBudgetEntry,
} from "../jobs/budget-ledger";
import { ProjectStore } from "../storage/project-store";
import {
  listInterruptedDirectorScenes,
  resolveInterruptedDirectorScene,
} from "./director-interrupted-recovery";
import { DirectorSceneCache } from "./director-scene-chunks";

it("requires all explicit confirmations, protects immutable reviews, and never alters unknown ledgers", () => {
  const root = mkdtempSync(path.join(tmpdir(), "director-recovery-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "review", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const episodeId = ws.episodes[0]!.id;
    const cache = new DirectorSceneCache(store, projectId, episodeId);

    cache.begin("request", "第二场", "模拟模型");
    const ledger = store.withProjectDb(projectId, (db) => {
      const entry = authorizeAndReserveBudget(db, {
        projectId,
        kind: "text",
        quotedCents: 8,
        inputSha256: "test-hash",
        providerLabel: "fake",
        modelId: "fake",
      });
      markBudgetEntryDispatched(db, entry.id);
      settleBudgetEntry(db, entry.id, "unknown");
      return entry;
    });
    cache.attachLedger("request", ledger.id);

    const row = listInterruptedDirectorScenes(store, projectId, episodeId, false)[0]!;
    expect(row).toMatchObject({
      sceneLabel: "第二场",
      modelLabel: "模拟模型",
      ledgerStatus: "unknown_hold",
      dispatched: true,
      reservedCents: 8,
    });

    const input = {
      projectId,
      episodeId,
      inputDigest: row.inputDigest,
      expectedCreatedAt: row.createdAt,
      providerReviewed: true,
      confirmedNoCharge: true,
      confirmedAdditionalCharge: false,
      chargeOutcome: "no_charge" as const,
      expectedLedgerSnapshot: row.ledgerSnapshot,
      understandsRetryRisk: true,
    };

    expect(() =>
      resolveInterruptedDirectorScene(store, { ...input, providerReviewed: false }, false),
    ).toThrow("确认");
    expect(() => resolveInterruptedDirectorScene(store, input, true)).toThrow("仍在运行");
    expect(() =>
      resolveInterruptedDirectorScene(store, { ...input, expectedCreatedAt: "changed" }, false),
    ).toThrow("已变化");
    expect(() => resolveInterruptedDirectorScene(store, input, false)).toThrow("先逐条核对账本");
    expect(
      store.withProjectDb(
        projectId,
        (db) =>
          db.get<{ status: string }>("SELECT status FROM budget_ledger WHERE id = ?", ledger.id)?.status,
      ),
    ).toBe("unknown_hold");

    // Simulate manual review settling estimated ledger to 0 cents
    store.withProjectDb(projectId, (db) => {
      db.run(
        `INSERT INTO budget_manual_reviews (id, project_id, ledger_id, ledger_snapshot_json, snapshot_sha256, declared_cents, evidence_note, reviewed_at)
         VALUES (?, ?, ?, '{}', 'sha', 0, '模拟无扣费', ?)`,
        "bmr_1",
        projectId,
        ledger.id,
        new Date().toISOString(),
      );
      db.run(
        `UPDATE budget_ledger SET status = 'settled_estimated', reserved_cents = 0, quoted_cents = 0, updated_at = ? WHERE id = ?`,
        new Date().toISOString(),
        ledger.id,
      );
    });
    expect(() => resolveInterruptedDirectorScene(store, input, false)).toThrow("账本状态已变化");

    const reviewed = listInterruptedDirectorScenes(store, projectId, episodeId, false)[0]!;
    const resolved = resolveInterruptedDirectorScene(
      store,
      { ...input, expectedLedgerSnapshot: reviewed.ledgerSnapshot },
      false,
    );
    expect(resolved.ok).toBe(true);
    expect(listInterruptedDirectorScenes(store, projectId, episodeId, false)).toHaveLength(0);
    store.withProjectDb(projectId, (db) => {
      expect(db.get("SELECT id FROM director_attempt_reviews WHERE ledger_id = ?", ledger.id)).toBeDefined();
      expect(() => db.run("UPDATE director_attempt_reviews SET charge_outcome = 'unknown'")).toThrow(
        "immutable",
      );
    });

    // Confirmed paid ledger enforces matching chargeOutcome
    cache.begin("confirmed", "第五场", "模拟模型");
    const confirmedLedger = store.withProjectDb(projectId, (db) => {
      const entry = authorizeAndReserveBudget(db, {
        projectId,
        kind: "text",
        quotedCents: 8,
        inputSha256: "confirmed-hash",
        providerLabel: "fake",
        modelId: "fake",
      });
      markBudgetEntryDispatched(db, entry.id);
      settleBudgetEntry(db, entry.id, "succeeded", { actualCents: 12 });
      return entry;
    });
    cache.attachLedger("confirmed", confirmedLedger.id);
    const confirmed = listInterruptedDirectorScenes(store, projectId, episodeId, false)[0]!;
    const confirmedInput = {
      ...input,
      inputDigest: confirmed.inputDigest,
      expectedCreatedAt: confirmed.createdAt,
      expectedLedgerSnapshot: confirmed.ledgerSnapshot,
    };
    expect(confirmed.settledCents).toBe(12);
    expect(() => resolveInterruptedDirectorScene(store, confirmedInput, false)).toThrow("不一致");
    resolveInterruptedDirectorScene(
      store,
      { ...confirmedInput, chargeOutcome: "paid", confirmedNoCharge: false, confirmedAdditionalCharge: true },
      false,
    );
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
