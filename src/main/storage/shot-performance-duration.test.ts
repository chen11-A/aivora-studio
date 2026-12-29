import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluatePerformanceSheetState } from "../../shared/performance-sheet";
import { buildOfflinePerformanceSheet } from "../skills/performance-sheet";
import { ProjectStore } from "./project-store";

const dispose: Array<() => void> = [];

afterEach(() => {
  while (dispose.length) dispose.pop()!();
});

function makeShot() {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-performance-duration-"));
  const store = new ProjectStore(root);
  dispose.push(() => { store.closeAll(); rmSync(root, { recursive: true, force: true }); });
  const project = store.createProject({ name: "剪辑与表演单", aspectRatio: "16:9" });
  const target = { projectId: project.project.id, shotId: project.shots[0]!.id };
  const timing = { durationSec: 5, trimInSec: 1, trimOutSec: 3.5 };
  store.updateShot({ ...target, ...timing, visualPrompt: "林晚递出钥匙" });
  const read = () => {
    const workspace = store.openProject(target.projectId);
    const shot = workspace.shots.find((s) => s.id === target.shotId)!;
    return { workspace, shot, review: evaluatePerformanceSheetState(workspace, shot) };
  };
  return { store, target, timing, read };
}

describe("R38 shot timing and performance review", () => {
  it("keeps the shot duration, source cut and digest when saving, reviewing or clearing only a sheet", () => {
    const { store, target, timing, read } = makeShot();
    const initial = read();
    expect(initial.shot).toMatchObject(timing);
    const sheet = buildOfflinePerformanceSheet(initial.workspace, initial.shot);
    store.updateShot({ ...target, performanceSheet: { ...sheet, dependencyDigest: "stale" } });
    const stale = read();
    expect(stale.shot).toMatchObject(timing);
    expect(stale.review.status).toBe("needs_review");
    store.updateShot({ ...target, performanceSheet: {
      ...stale.shot.performanceSheet!, dependencyDigest: stale.review.currentDigest, updatedAt: new Date().toISOString(),
    } });
    store.closeAll();
    const saved = read();
    expect(saved.shot).toMatchObject(timing);
    expect(saved.review).toEqual({ status: "ready", currentDigest: initial.review.currentDigest });
    expect(saved.shot.performanceSheet?.dependencyDigest).toBe(initial.review.currentDigest);
    expect(saved.shot.performanceSheet?.beats).toEqual(stale.shot.performanceSheet?.beats);
    store.updateShot({ ...target, performanceSheet: null });
    expect(read().shot).toMatchObject({ ...timing, performanceSheet: null });
  });

  it("recomputes a cut edited at either end, invalidates the old sheet and respects explicit duration", () => {
    const { store, target, read } = makeShot();
    const initial = read();
    store.updateShot({ ...target, performanceSheet: buildOfflinePerformanceSheet(initial.workspace, initial.shot) });
    store.updateShot({ ...target, trimOutSec: 4.5 });
    expect(read().shot).toMatchObject({ durationSec: 3.5, trimInSec: 1, trimOutSec: 4.5 });
    expect(read().review.status).toBe("needs_review");
    store.updateShot({ ...target, trimInSec: 2 });
    expect(read().shot).toMatchObject({ durationSec: 2.5, trimInSec: 2, trimOutSec: 4.5 });
    store.updateShot({ ...target, durationSec: 3 });
    expect(read().shot).toMatchObject({ durationSec: 3, trimInSec: 2, trimOutSec: 5 });
  });
});
