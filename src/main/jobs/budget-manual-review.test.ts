import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import {
  authorizeAndReserveBudget,
  markBudgetEntryDispatched,
  settleBudgetEntry,
} from "./budget-ledger";
import {
  confirmUnknownTextLedgerReview,
  listUnknownTextLedgerReviews,
} from "./budget-manual-review";
import { trackPaidGeneration } from "./in-flight-generation";

describe("Budget Manual Review (unknown_hold text ledger)", () => {
  it("requires specific reviewed snapshot and preserves immutable audit before allowing a separately approved retry", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-budget-review-"));
    const store = new ProjectStore(root);
    try {
      const ws = store.createProject({ name: "账本核对", aspectRatio: "16:9" });
      const projectId = ws.project.id;
      const spec = {
        projectId,
        kind: "text" as const,
        quotedCents: 5,
        inputSha256: "same-input",
        providerLabel: "isolated",
        modelId: "offline",
        note: "字幕翻译",
      };
      const first = store.withProjectDb(projectId, (db) => authorizeAndReserveBudget(db, spec));
      store.withProjectDb(projectId, (db) => {
        markBudgetEntryDispatched(db, first.id);
        settleBudgetEntry(db, first.id, "unknown");
      });
      const other = store.withProjectDb(projectId, (db) =>
        authorizeAndReserveBudget(db, { ...spec, inputSha256: "other" }),
      );
      store.withProjectDb(projectId, (db) => {
        markBudgetEntryDispatched(db, other.id);
        settleBudgetEntry(db, other.id, "unknown");
      });

      const row = listUnknownTextLedgerReviews(store, projectId).find((item) => item.ledgerId === first.id)!;
      const input = {
        projectId,
        ledgerId: first.id,
        snapshot: row.snapshot,
        declaredCents: 37,
        evidenceNote: "供应商账单记录 37 分",
        providerReviewed: true,
        amountDeclared: true,
        understandsRetryRisk: true,
      };
      expect(() => store.withProjectDb(projectId, (db) => authorizeAndReserveBudget(db, spec))).toThrow(/UNKNOWN/);
      expect(() => confirmUnknownTextLedgerReview(store, { ...input, providerReviewed: false })).toThrow(/确认/);
      expect(() => confirmUnknownTextLedgerReview(store, { ...input, snapshot: "forged" })).toThrow(/变化/);

      const finish = trackPaidGeneration(projectId, first.id);
      expect(() => confirmUnknownTextLedgerReview(store, input)).toThrow(/仍在处理/);
      finish();

      store.withProjectDb(projectId, (db) =>
        db.exec("CREATE TRIGGER fail_manual_settle BEFORE UPDATE ON budget_ledger BEGIN SELECT RAISE(ABORT, 'injected'); END"),
      );
      expect(() => confirmUnknownTextLedgerReview(store, input)).toThrow(/injected/);
      expect(
        store.withProjectDb(projectId, (db) => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM budget_manual_reviews")!.n),
      ).toBe(0);
      store.withProjectDb(projectId, (db) => db.exec("DROP TRIGGER fail_manual_settle"));

      confirmUnknownTextLedgerReview(store, input);
      expect(() => confirmUnknownTextLedgerReview(store, input)).toThrow(/变化/);
      expect(listUnknownTextLedgerReviews(store, projectId).map((item) => item.ledgerId)).toEqual([other.id]);
      expect(
        store.withProjectDb(projectId, (db) =>
          db.get<{ status: string; quoted_cents: number; settled_cents: number | null }>(
            "SELECT status, quoted_cents, settled_cents FROM budget_ledger WHERE id = ?",
            first.id,
          ),
        ),
      ).toEqual({ status: "settled_estimated", quoted_cents: 37, settled_cents: null });
      expect(() => store.withProjectDb(projectId, (db) => db.exec("DELETE FROM budget_manual_reviews"))).toThrow(
        /immutable/,
      );

      store.closeAll();
      expect(
        store.withProjectDb(projectId, (db) =>
          db.get<{ evidence_note: string; declared_cents: number }>(
            "SELECT evidence_note, declared_cents FROM budget_manual_reviews WHERE ledger_id = ?",
            first.id,
          ),
        ),
      ).toEqual({ evidence_note: input.evidenceNote, declared_cents: 37 });
      expect(store.withProjectDb(projectId, (db) => authorizeAndReserveBudget(db, spec)).id).not.toBe(first.id);
      expect(() =>
        store.withProjectDb(projectId, (db) => authorizeAndReserveBudget(db, { ...spec, inputSha256: "other" })),
      ).toThrow(/UNKNOWN/);

      const second = listUnknownTextLedgerReviews(store, projectId).find((item) => item.ledgerId === other.id)!;
      confirmUnknownTextLedgerReview(store, {
        ...input,
        ledgerId: other.id,
        snapshot: second.snapshot,
        declaredCents: 0,
        evidenceNote: "模拟账单确认无费用",
      });
      expect(
        store.withProjectDb(projectId, (db) =>
          db.get<{ status: string; quoted_cents: number; settled_cents: number | null }>(
            "SELECT status, quoted_cents, settled_cents FROM budget_ledger WHERE id = ?",
            other.id,
          ),
        ),
      ).toEqual({ status: "settled_estimated", quoted_cents: 0, settled_cents: null });
    } finally {
      store.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("excludes music/bgm unknown_hold entries from text ledger reviews", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-budget-review-music-"));
    const store = new ProjectStore(root);
    try {
      const ws = store.createProject({ name: "配乐隔离测试", aspectRatio: "16:9" });
      const projectId = ws.project.id;

      const musicEntry = store.withProjectDb(projectId, (db) => {
        const e = authorizeAndReserveBudget(db, {
          projectId,
          kind: "music",
          quotedCents: 10,
          inputSha256: "sha_bgm_unknown",
          providerLabel: "Gemini",
          modelId: "lyria-3.5",
          note: "BGM 配乐",
        });
        markBudgetEntryDispatched(db, e.id);
        settleBudgetEntry(db, e.id, "unknown");
        return e;
      });

      const textEntry = store.withProjectDb(projectId, (db) => {
        const e = authorizeAndReserveBudget(db, {
          projectId,
          kind: "text",
          quotedCents: 4,
          inputSha256: "sha_text_unknown",
          providerLabel: "OpenAI",
          modelId: "gpt-5.4",
          note: "分场文本",
        });
        markBudgetEntryDispatched(db, e.id);
        settleBudgetEntry(db, e.id, "unknown");
        return e;
      });

      const list = listUnknownTextLedgerReviews(store, projectId);
      expect(list.map((r) => r.ledgerId)).toEqual([textEntry.id]);
      expect(list.some((r) => r.ledgerId === musicEntry.id)).toBe(false);
    } finally {
      store.closeAll();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
