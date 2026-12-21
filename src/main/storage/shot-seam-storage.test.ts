import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluatePerformanceSheetState } from "../../shared/performance-sheet";
import { resolveShotContinuityPlan, resolveShotSeamState } from "../../shared/shot-seam-helpers";
import { buildOfflinePerformanceSheet } from "../skills/performance-sheet";
import { ProjectStore } from "./project-store";
import { backfillDecoupledShotSeamColumns } from "./shot-seam-storage";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("M1: Decoupled continuity_plan_json & seam_state_json storage & split-clip trimOut guard", () => {
  it("losslessly backfills legacy performance_sheet_json, suppresses synthetic needs_review stubs, and survives performanceSheet regeneration or clearing", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-m1-seam-"));
    tempDirs.push(root);
    const store = new ProjectStore(root);
    const ws0 = store.createProject({ name: "M1拆列验证", aspectRatio: "16:9" });
    const pid = ws0.project.id;
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;
    const s1 = ws0.shots[0]!;
    const s2 = store.createShot({ projectId: pid, episodeId: epId, sceneId: scId });

    // Simulate legacy 5-in-1 synthetic shell written directly into performance_sheet_json (dependencyDigest === "")
    const legacyStub = {
      intent: s2.title,
      openingState: "",
      beats: [{ order: 1, timeRange: "0.0-3.0s", action: s2.title }],
      keepConstraints: [],
      endingState: "",
      continuityIn: { propHolders: [{ propName: "黄铜钥匙", holder: "林晚", hand: "right" }] },
      upstreamSeam: { sourceShotId: s1.id, sourceTakeId: "tk_1", status: "aligned", updatedAt: "2026-12-20T00:00:00Z" },
      seamVisualReview: { status: "verified", checkedBoth: true, prevShotId: s1.id, visualDigest: "dig_1", updatedAt: "2026-12-20T00:00:00Z" },
      seamContinuations: [{ id: "cand_1", prevShotId: s1.id, nextShotId: s2.id, strategy: "new_angle", placement: "replace_next", handoffTarget: "flow_ingredients", status: "returned_candidate", mediaPath: "assets/c1.mp4", mediaSha256: "a".repeat(64), durationSec: 3, prompt: "衔接", createdAt: "2026-12-20T00:00:00Z", updatedAt: "2026-12-20T00:00:00Z" }],
      sourceMode: "offline_draft",
      providerSummary: "剪辑看片人工标记接缝",
      dependencyDigest: "",
      updatedAt: "2026-12-20T00:00:00Z",
    };

    store.withProjectDb(pid, (db) => {
      db.run(
        `UPDATE shots SET performance_sheet_json = ?, continuity_plan_json = NULL, seam_state_json = NULL WHERE id = ?`,
        JSON.stringify(legacyStub),
        s2.id,
      );
      backfillDecoupledShotSeamColumns(db);
    });

    const afterBackfill = store.openProject(pid);
    const shot2 = afterBackfill.shots.find((s) => s.id === s2.id)!;
    // Synthetic shell stripped -> no false "表演单·待复核" badge!
    expect(evaluatePerformanceSheetState(afterBackfill, shot2).status).toBe("none");
    expect(resolveShotContinuityPlan(shot2)?.continuityIn?.propHolders?.[0]?.propName).toBe("黄铜钥匙");
    expect(resolveShotSeamState(shot2)?.seamVisualReview?.status).toBe("verified");
    expect(resolveShotSeamState(shot2)?.seamContinuations).toHaveLength(1);

    // Regenerating a fresh acting performanceSheet (which has NO seam/continuity fields) MUST preserve continuity & seam state!
    const freshSheet = buildOfflinePerformanceSheet(afterBackfill, shot2);
    store.updateShot({ projectId: pid, shotId: s2.id, performanceSheet: freshSheet });
    const afterRegen = store.openProject(pid).shots.find((s) => s.id === s2.id)!;
    expect(afterRegen.performanceSheet?.beats.length).toBeGreaterThanOrEqual(1);
    expect(afterRegen.seamState?.seamVisualReview?.status).toBe("verified");
    expect(afterRegen.seamState?.seamContinuations).toHaveLength(1);
    expect(afterRegen.performanceSheet?.seamVisualReview?.status).toBe("verified");
    expect(afterRegen.continuityPlan?.continuityIn?.propHolders?.[0]?.propName).toBe("黄铜钥匙");

    // Clearing performanceSheet to null MUST still keep continuityPlan & seamState intact!
    store.updateShot({ projectId: pid, shotId: s2.id, performanceSheet: null });
    const afterClear = store.openProject(pid).shots.find((s) => s.id === s2.id)!;
    expect(afterClear.performanceSheet).toBeNull();
    expect(resolveShotSeamState(afterClear)?.seamVisualReview?.status).toBe("verified");
    expect(resolveShotSeamState(afterClear)?.seamContinuations).toHaveLength(1);
    expect(resolveShotContinuityPlan(afterClear)?.continuityIn?.propHolders?.[0]?.propName).toBe("黄铜钥匙");

    store.closeAll();
  });

  it("updates split sub-clip trimOutSec as trimInSec + durationSec instead of resetting trimOutSec to 0", () => {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-m1-trim-"));
    tempDirs.push(root);
    const store = new ProjectStore(root);
    const ws = store.createProject({ name: "分割镜头裁剪保护", aspectRatio: "16:9" });
    const pid = ws.project.id;
    const shotId = ws.shots[0]!.id;

    store.updateShot({ projectId: pid, shotId, trimInSec: 2.0, trimOutSec: 4.5 });
    const splitShot = store.openProject(pid).shots[0]!;
    expect(splitShot.trimInSec).toBe(2.0);
    expect(splitShot.trimOutSec).toBe(4.5);
    expect(splitShot.durationSec).toBe(2.5);

    // Changing durationSec on a split clip shifts trimOutSec to trimInSec + durationSec (2.0 + 3.5 = 5.5)
    store.updateShot({ projectId: pid, shotId, durationSec: 3.5 });
    const resized = store.openProject(pid).shots[0]!;
    expect(resized.trimInSec).toBe(2.0);
    expect(resized.trimOutSec).toBe(5.5);
    expect(resized.durationSec).toBe(3.5);

    store.closeAll();
  });
});
