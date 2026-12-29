import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { authorizeAndReserveBudget, markBudgetEntryDispatched, settleBudgetEntry } from "./budget-ledger";
import { confirmUnknownTextLedgerReview, listUnknownTextLedgerReviews } from "./budget-manual-review";
import { productionDispatches } from "./production-dispatches";

it("only explicitly identified direct edit orders allow a manual declaration, not proof of return", () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-dispatch-review-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "重绘回执", aspectRatio: "9:16" });
    const projectId = ws.project.id;
    store.withProjectDb(projectId, db => {
      for (const dispatchId of ["masked_edit_001", "unrelated"]) {
        const entry = authorizeAndReserveBudget(db, { projectId, shotId: ws.shots[0]!.id,
          kind: "image", quotedCents: 5, inputSha256: dispatchId, dispatchId,
          providerLabel: "private label", modelId: "fixture" });
        markBudgetEntryDispatched(db, entry.id);
        settleBudgetEntry(db, entry.id, "unknown");
      }
    });
    const items = listUnknownTextLedgerReviews(store, projectId);
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.maskedEdit).toBe(true);
    const input = { projectId, ledgerId: item.ledgerId, snapshot: item.snapshot, declaredCents: 3,
      evidenceNote: "手动核对", providerReviewed: true, amountDeclared: true, understandsRetryRisk: true };
    expect(() => confirmUnknownTextLedgerReview(store, { ...input, providerReviewed: false })).toThrow();
    confirmUnknownTextLedgerReview(store, input);
    expect(() => confirmUnknownTextLedgerReview(store, input)).toThrow();
    const rows = store.withProjectDb(projectId, db => productionDispatches(db, projectId));
    expect(rows[0]).toMatchObject({ outcome: "pending", estimate: 3, cents: null });
    expect(JSON.stringify(rows)).not.toContain("private label");
  } finally {
    store.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});
