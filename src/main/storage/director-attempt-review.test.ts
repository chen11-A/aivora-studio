import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { authorizeAndReserveBudget, markBudgetEntryDispatched, settleBudgetEntry } from "../jobs/budget-ledger";
import { DirectorSceneCache } from "./director-scene-cache";
import { listInterruptedDirectorScenes, resolveInterruptedDirectorScene } from "./director-attempt-review";
import { ProjectStore } from "./project-store";
import { confirmUnknownTextLedgerReview, listUnknownTextLedgerReviews } from "../jobs/budget-manual-review";

it("requires all explicit confirmations and never settles an unknown ledger when resolving a marker", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "director-review-")); const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "review", aspectRatio: "16:9" });
    const projectId = ws.project.id, episodeId = ws.episodes[0]!.id;
    const cache = new DirectorSceneCache(store, projectId, episodeId);
    cache.begin("request", "第二场", "模拟模型");
    const ledger = store.withProjectDb(projectId, (db) => {
      const entry = authorizeAndReserveBudget(db, { projectId, kind: "text", quotedCents: 8, inputSha256: "test-hash", providerLabel: "fake", modelId: "fake" });
      markBudgetEntryDispatched(db, entry.id); settleBudgetEntry(db, entry.id, "unknown"); return entry;
    });
    cache.attachLedger("request", ledger.id);
    const row = listInterruptedDirectorScenes(store, projectId, episodeId, false)[0]!;
    expect(row).toMatchObject({ sceneLabel: "第二场", modelLabel: "模拟模型", ledgerStatus: "unknown_hold", dispatched: true, reservedCents: 8 });
    const input = { projectId, episodeId, inputDigest: row.inputDigest, expectedCreatedAt: row.createdAt, providerReviewed: true, confirmedNoCharge: true, confirmedAdditionalCharge: false, chargeOutcome: "no_charge" as const, expectedLedgerSnapshot: row.ledgerSnapshot, understandsRetryRisk: true };
    expect(() => resolveInterruptedDirectorScene(store, { ...input, providerReviewed: false }, false)).toThrow("确认");
    expect(() => resolveInterruptedDirectorScene(store, input, true)).toThrow("仍在运行");
    expect(() => resolveInterruptedDirectorScene(store, { ...input, expectedCreatedAt: "changed" }, false)).toThrow("已变化");
    expect(() => resolveInterruptedDirectorScene(store, input, false)).toThrow("先逐条核对账本");
    expect(store.withProjectDb(projectId, (db) => db.get<{ status: string }>("SELECT status FROM budget_ledger WHERE id = ?", ledger.id)?.status)).toBe("unknown_hold");
    const pending = listUnknownTextLedgerReviews(store, projectId)[0]!;
    confirmUnknownTextLedgerReview(store, { projectId, ledgerId: ledger.id, snapshot: pending.snapshot, declaredCents: 0, evidenceNote: "模拟供应商无扣费", providerReviewed: true, amountDeclared: true, understandsRetryRisk: true });
    expect(() => resolveInterruptedDirectorScene(store, input, false)).toThrow("账本状态已变化");
    const reviewed = listInterruptedDirectorScenes(store, projectId, episodeId, false)[0]!;
    resolveInterruptedDirectorScene(store, { ...input, expectedLedgerSnapshot: reviewed.ledgerSnapshot }, false);
    expect(listInterruptedDirectorScenes(store, projectId, episodeId, false)).toHaveLength(0);
    store.withProjectDb(projectId, (db) => {
      expect(db.get<{ status: string; reserved_cents: number; quoted_cents: number }>("SELECT status, reserved_cents, quoted_cents FROM budget_ledger WHERE id = ?", ledger.id)).toMatchObject({ status: "settled_estimated", reserved_cents: 0, quoted_cents: 0 });
      expect(db.get("SELECT id FROM director_attempt_reviews WHERE ledger_id = ?", ledger.id)).toBeDefined();
    });

    cache.begin("paid", "第三场", "模拟模型");
    const paidLedger = store.withProjectDb(projectId, (db) => {
      const entry = authorizeAndReserveBudget(db, { projectId, kind: "text", quotedCents: 8, inputSha256: "paid-hash", providerLabel: "fake", modelId: "fake" });
      markBudgetEntryDispatched(db, entry.id); settleBudgetEntry(db, entry.id, "unknown"); return entry;
    });
    cache.attachLedger("paid", paidLedger.id);
    const paidPending = listUnknownTextLedgerReviews(store, projectId).find((item) => item.ledgerId === paidLedger.id)!;
    confirmUnknownTextLedgerReview(store, { projectId, ledgerId: paidLedger.id, snapshot: paidPending.snapshot, declaredCents: 37, evidenceNote: "模拟供应商已扣费", providerReviewed: true, amountDeclared: true, understandsRetryRisk: true });
    const paid = listInterruptedDirectorScenes(store, projectId, episodeId, false)[0]!;
    const paidInput = { ...input, inputDigest: paid.inputDigest, expectedCreatedAt: paid.createdAt, expectedLedgerSnapshot: paid.ledgerSnapshot, chargeOutcome: "paid" as const, confirmedNoCharge: false, confirmedAdditionalCharge: false };
    expect(() => resolveInterruptedDirectorScene(store, paidInput, false)).toThrow("再次收费");
    expect(() => resolveInterruptedDirectorScene(store, { ...paidInput, chargeOutcome: "no_charge", confirmedNoCharge: true }, false)).toThrow("不一致");
    store.withProjectDb(projectId, (db) => db.run("UPDATE budget_ledger SET updated_at = 'changed' WHERE id = ?", paidLedger.id));
    expect(() => resolveInterruptedDirectorScene(store, { ...paidInput, confirmedAdditionalCharge: true }, false)).toThrow("账本状态已变化");
    const refreshed = listInterruptedDirectorScenes(store, projectId, episodeId, false)[0]!;
    resolveInterruptedDirectorScene(store, { ...paidInput, confirmedAdditionalCharge: true, expectedLedgerSnapshot: refreshed.ledgerSnapshot }, false);
    expect(store.withProjectDb(projectId, (db) => db.get<{ status: string; quoted_cents: number }>("SELECT status, quoted_cents FROM budget_ledger WHERE id = ?", paidLedger.id))).toMatchObject({ status: "settled_estimated", quoted_cents: 37 });

    cache.begin("unlinked", "第四场", "模拟模型");
    const unknown = listInterruptedDirectorScenes(store, projectId, episodeId, false)[0]!;
    const unknownInput = { ...input, inputDigest: unknown.inputDigest, expectedCreatedAt: unknown.createdAt, expectedLedgerSnapshot: null, chargeOutcome: "unknown" as const, confirmedNoCharge: false, confirmedAdditionalCharge: false };
    expect(() => resolveInterruptedDirectorScene(store, unknownInput, false)).toThrow("再次收费");
    resolveInterruptedDirectorScene(store, { ...unknownInput, confirmedAdditionalCharge: true }, false);
    expect(store.withProjectDb(projectId, (db) => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM director_attempt_reviews")?.n)).toBe(3);
    cache.begin("confirmed", "第五场", "模拟模型");
    const confirmedLedger = store.withProjectDb(projectId, (db) => {
      const entry = authorizeAndReserveBudget(db, { projectId, kind: "text", quotedCents: 8, inputSha256: "confirmed-hash", providerLabel: "fake", modelId: "fake" });
      markBudgetEntryDispatched(db, entry.id); settleBudgetEntry(db, entry.id, "succeeded", { actualCents: 12 }); return entry;
    });
    cache.attachLedger("confirmed", confirmedLedger.id);
    const confirmed = listInterruptedDirectorScenes(store, projectId, episodeId, false)[0]!;
    const confirmedInput = { ...input, inputDigest: confirmed.inputDigest, expectedCreatedAt: confirmed.createdAt, expectedLedgerSnapshot: confirmed.ledgerSnapshot };
    expect(confirmed.settledCents).toBe(12);
    expect(() => resolveInterruptedDirectorScene(store, confirmedInput, false)).toThrow("不一致");
    resolveInterruptedDirectorScene(store, { ...confirmedInput, chargeOutcome: "paid", confirmedNoCharge: false, confirmedAdditionalCharge: true }, false);
    expect(() => store.withProjectDb(projectId, (db) => db.run("UPDATE director_attempt_reviews SET charge_outcome = 'unknown'"))).toThrow("immutable");
    const archive = path.join(root, "audit.zip");
    await store.exportArchiveToPath(projectId, archive);
    const copy = await store.importArchiveFromPath(archive);
    store.withProjectDb(copy.project.id, (db) => {
      const audit = db.get<{ project_id: string; original_project_id: string; n: number }>("SELECT project_id, original_project_id, COUNT(*) AS n FROM director_attempt_reviews");
      expect(audit).toMatchObject({ project_id: copy.project.id, original_project_id: projectId, n: 4 });
    });
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
});
