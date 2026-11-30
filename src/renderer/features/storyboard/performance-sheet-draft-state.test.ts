import { afterEach, describe, expect, it } from "vitest";
import {
  clearAllUnsavedPerformanceSheetDrafts,
  guardFormalPerformanceSheetCopy,
  hasAnyUnsavedPerformanceSheetDraft,
  isPerformanceSheetDraftDirty,
  isPerformanceSheetProposalStale,
  markPerformanceSheetDraftDirty,
  persistPerformanceSheetHonest,
} from "./performance-sheet-draft-state";

afterEach(() => {
  clearAllUnsavedPerformanceSheetDrafts();
});

describe("performance-sheet-draft-state formal copy & export guard", () => {
  it("blocks formal Copy for Flow when there are unsaved edits and prompts save-before-copy", () => {
    const editedExisting = guardFormalPerformanceSheetCopy({
      dirty: true,
      hasSavedSheet: true,
      isPersistedStale: false,
    });
    expect(editedExisting.allowed).toBe(false);
    if (!editedExisting.allowed) {
      expect(editedExisting.reason).toContain("保存表演单");
      expect(editedExisting.reason).toContain("复制草稿");
    }

    const unsavedNew = guardFormalPerformanceSheetCopy({
      dirty: true,
      hasSavedSheet: false,
      isPersistedStale: false,
    });
    expect(unsavedNew.allowed).toBe(false);
    if (!unsavedNew.allowed) {
      expect(unsavedNew.reason).toContain("采纳保存");
      expect(unsavedNew.reason).toContain("复制草稿");
    }
  });

  it("blocks formal copy when persisted sheet is stale, and allows formal copy only when saved & ready", () => {
    const stale = guardFormalPerformanceSheetCopy({
      dirty: false,
      hasSavedSheet: true,
      isPersistedStale: true,
    });
    expect(stale.allowed).toBe(false);
    if (!stale.allowed) {
      expect(stale.reason).toContain("待复核");
    }

    const ready = guardFormalPerformanceSheetCopy({
      dirty: false,
      hasSavedSheet: true,
      isPersistedStale: false,
    });
    expect(ready.allowed).toBe(true);
  });

  it("tracks dirty shots across StoryboardStage Flow copy and ExternalWorkflowModal pack export", () => {
    expect(isPerformanceSheetDraftDirty("sh_1")).toBe(false);
    expect(hasAnyUnsavedPerformanceSheetDraft(["sh_1", "sh_2"])).toBe(false);

    markPerformanceSheetDraftDirty("sh_1", true);
    expect(isPerformanceSheetDraftDirty("sh_1")).toBe(true);
    expect(isPerformanceSheetDraftDirty("sh_2")).toBe(false);
    expect(hasAnyUnsavedPerformanceSheetDraft(["sh_1", "sh_2"])).toBe(true);
    expect(hasAnyUnsavedPerformanceSheetDraft(["sh_2"])).toBe(false);

    markPerformanceSheetDraftDirty("sh_1", false);
    expect(isPerformanceSheetDraftDirty("sh_1")).toBe(false);
    expect(hasAnyUnsavedPerformanceSheetDraft(["sh_1", "sh_2"])).toBe(false);
  });

  it("rejects late performance-sheet proposals on shot switch, newer request, or input drift (no cross-shot bleed)", () => {
    const fresh = isPerformanceSheetProposalStale({
      requestSeq: 2,
      latestSeq: 2,
      requestShotId: "sh_A",
      currentShotId: "sh_A",
      requestDigest: "ps1_aaa",
      currentDigest: "ps1_aaa",
    });
    expect(fresh).toBe(false);

    // Switched from Shot A to Shot B while Shot A was still generating
    expect(
      isPerformanceSheetProposalStale({
        requestSeq: 2,
        latestSeq: 2,
        requestShotId: "sh_A",
        currentShotId: "sh_B",
        requestDigest: "ps1_aaa",
        currentDigest: "ps1_bbb",
      }),
    ).toBe(true);

    // Edited Shot A inputs while generating
    expect(
      isPerformanceSheetProposalStale({
        requestSeq: 2,
        latestSeq: 2,
        requestShotId: "sh_A",
        currentShotId: "sh_A",
        requestDigest: "ps1_aaa",
        currentDigest: "ps1_modified",
      }),
    ).toBe(true);

    // Newer generation superseded older request
    expect(
      isPerformanceSheetProposalStale({
        requestSeq: 1,
        latestSeq: 2,
        requestShotId: "sh_A",
        currentShotId: "sh_A",
        requestDigest: "ps1_aaa",
        currentDigest: "ps1_aaa",
      }),
    ).toBe(true);
  });

  it("never reports save success when flush or disk write fails, and returns persisted shot only on success", async () => {
    const flushFail = await persistPerformanceSheetHonest({
      flushPending: async () => false,
      writeShot: async () => ({ id: "sh_1" }),
    });
    expect(flushFail.ok).toBe(false);
    if (!flushFail.ok) expect(flushFail.message).toContain("草稿已保留");

    const diskFail = await persistPerformanceSheetHonest({
      flushPending: async () => true,
      writeShot: async () => {
        throw new Error("SQLITE_BUSY");
      },
    });
    expect(diskFail.ok).toBe(false);
    if (!diskFail.ok) {
      expect(diskFail.message).toContain("SQLITE_BUSY");
      expect(diskFail.message).toContain("草稿已保留");
    }

    const okRes = await persistPerformanceSheetHonest({
      flushPending: async () => true,
      writeShot: async () => ({ id: "sh_1", saved: true }),
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) expect(okRes.shot).toEqual({ id: "sh_1", saved: true });
  });
});
