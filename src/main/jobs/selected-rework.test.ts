import { describe, expect, it, vi } from "vitest";
import { BatchJobScheduler } from "./batch-scheduler";
import type { ProjectStore } from "../storage/project-store";
import type { GenerationJobQueue } from "./job-queue";

describe("selected rework scope", () => {
  it("locks the selected shots and rejects changed or cross-episode plans before dispatch", () => {
    const shots = Array.from({ length: 8 }, (_, index) => ({ id: `s${index + 1}`, episodeId: "e1", orderIndex: index, dialogue: "", characterAssetIds: [], videoPlanMode: "paid_video", selectedImageTakeId: `take${index}`, title: `镜${index + 1}` }));
    const projects = { openProject: () => ({ project: { id: "p", stylePreset: "漫画" }, episodes: [{ id: "e1", scriptText: "", sourceAnchors: [] }], scenes: [], shots, takes: [], assets: [] }), withProjectDb: (_id: string, fn: (db: { all: () => unknown[] }) => unknown) => fn({ all: () => [], get: () => undefined } as { all: () => unknown[] }) } as unknown as ProjectStore;
    const preparePlan = vi.fn(({ shotId }: { shotId: string }) => ({ shotId, shotTitle: shotId, canRun: true, estimatedSec: 1, providerLabel: "test", modelId: "test" }));
    const confirmAndRun = vi.fn();
    const queue = { preparePlan, confirmAndRun } as unknown as GenerationJobQueue;
    const scheduler = new BatchJobScheduler(projects, queue);
    const input = { projectId: "p", episodeId: "e1", mode: "image" as const, shotIds: ["s2", "s3"], forceCandidates: true };
    const plan = scheduler.prepareBatchPlan(input);
    expect(plan.canRun).toBe(true);
    expect(plan.plans.map((item) => item.shotId)).toEqual(["s2", "s3"]);
    expect(preparePlan).toHaveBeenCalledTimes(2);
    expect(() => scheduler.startBatchRun({ ...plan, plans: [...plan.plans, { ...plan.plans[0]!, shotId: "s5" }] })).toThrow(/内容变化/);
    expect(confirmAndRun).not.toHaveBeenCalled();
    expect(() => scheduler.prepareBatchPlan({ ...input, shotIds: ["s2", "other-episode"] })).toThrow(/当前分集/);
    expect(() => scheduler.prepareBatchPlan({ ...input, shotIds: ["s2", "s2"] })).toThrow(/重复/);
    shots[1]!.selectedImageTakeId = "";
    expect(scheduler.prepareBatchPlan(input).canRun).toBe(false);
  });
});
