import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import {
  authorizeAndReserveBudget,
  getProjectBudgetSummary,
  setProjectBudgetCap,
} from "./budget-ledger";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Budget Ledger: 0 unlimited vs hard_freeze trap", () => {
  it("treats maxBudgetCents=0 & hardFreeze=false as unlimited, while hardFreeze=true blocks all new paid dispatches", () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-budget-freeze-"));
    tempDirs.push(base);
    const store = new ProjectStore(path.join(base, "ws"));
    const ws = store.createProject({ name: "冻结与不设限测试", aspectRatio: "16:9" });

    store.withProjectDb(ws.project.id, (db) => {
      // 1. Default / explicit 0 with hardFreeze=false -> unlimited
      const unlimitedView = setProjectBudgetCap(db, ws.project.id, 0);
      expect(unlimitedView.maxBudgetCents).toBe(0);
      expect(unlimitedView.hardFreeze).toBe(false);
      expect(unlimitedView.remainingCents).toBeNull();

      const entry1 = authorizeAndReserveBudget(db, {
        projectId: ws.project.id,
        kind: "video",
        quotedCents: 120,
        inputSha256: "sha_unlim_1",
        providerLabel: "Kling",
        modelId: "kling-v2",
      });
      expect(entry1.status).toBe("reserved");

      // 2. hardFreeze=true with maxBudgetCents=0 -> blocks ALL new dispatches (even 0-cent or small quotes)
      const frozenZeroView = setProjectBudgetCap(db, ws.project.id, 0, { hardFreeze: true });
      expect(frozenZeroView.maxBudgetCents).toBe(0);
      expect(frozenZeroView.hardFreeze).toBe(true);
      expect(frozenZeroView.remainingCents).toBe(0);

      expect(() =>
        authorizeAndReserveBudget(db, {
          projectId: ws.project.id,
          kind: "image",
          quotedCents: 4,
          inputSha256: "sha_frozen_1",
          providerLabel: "Img",
          modelId: "gpt-image-1",
        }),
      ).toThrow(/hard_freeze/);

      expect(() =>
        authorizeAndReserveBudget(db, {
          projectId: ws.project.id,
          kind: "speech",
          quotedCents: 0,
          inputSha256: "sha_frozen_zero_quote",
          providerLabel: "TTS",
          modelId: "cosyvoice",
        }),
      ).toThrow(/hard_freeze/);

      // 3. hardFreeze=true with positive remaining cap -> STILL blocks all new dispatches
      const frozenCapView = setProjectBudgetCap(db, ws.project.id, 5000, { hardFreeze: true });
      expect(frozenCapView.hardFreeze).toBe(true);
      expect(frozenCapView.remainingCents).toBe(5000 - 120);

      expect(() =>
        authorizeAndReserveBudget(db, {
          projectId: ws.project.id,
          kind: "image",
          quotedCents: 4,
          inputSha256: "sha_frozen_2",
          providerLabel: "Img",
          modelId: "gpt-image-1",
        }),
      ).toThrow(/hard_freeze/);

      // 4. Unfreeze with cap=200 -> allows within cap, blocks over cap
      const unfrozenView = setProjectBudgetCap(db, ws.project.id, 200, { hardFreeze: false });
      expect(unfrozenView.hardFreeze).toBe(false);
      expect(unfrozenView.remainingCents).toBe(80);

      const entry2 = authorizeAndReserveBudget(db, {
        projectId: ws.project.id,
        kind: "image",
        quotedCents: 40,
        inputSha256: "sha_cap_ok",
        providerLabel: "Img",
        modelId: "gpt-image-1",
      });
      expect(entry2.status).toBe("reserved");

      expect(() =>
        authorizeAndReserveBudget(db, {
          projectId: ws.project.id,
          kind: "video",
          quotedCents: 50,
          inputSha256: "sha_cap_over",
          providerLabel: "Kling",
          modelId: "kling-v2",
        }),
      ).toThrow(/预算上限拦截/);

      const summary = getProjectBudgetSummary(db, ws.project.id);
      expect(summary.hardFreeze).toBe(false);
      expect(summary.remainingCents).toBe(40);
    });

    store.closeAll();
  });
});
