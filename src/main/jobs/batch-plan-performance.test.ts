import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { BatchJobScheduler } from "./batch-scheduler";
import { GenerationJobQueue } from "./job-queue";
import { previewStoryFactBinding } from "../storage/story-fact-bindings";

it("plans 200 shots from one workspace snapshot and still rejects changes before dispatch", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-batch-perf-"));
  const store = new ProjectStore(root);
  try {
    const ws = store.createProject({ name: "batch", aspectRatio: "16:9" });
    const projectId = ws.project.id, episodeId = ws.episodes[0]!.id, sceneId = ws.scenes[0]!.id;
    for (let n = 1; n < 200; n++) store.createShot({ projectId, episodeId, sceneId });
    store.withProjectDb(projectId, (db) => db.run("UPDATE shots SET visual_prompt = title"));
    const view = { id: "mock", name: "mock", protocol: "openai-image", baseUrl: "https://mock.invalid/v1", enabled: true, hasSecret: true, models: ["gpt-image-1"] };
    const config = { getSnapshot: () => ({ providers: [view], oauthAccounts: [], routing: { image: { source: "provider", sourceId: "mock", modelId: "gpt-image-1" } } }), getProviderCredentials: () => ({ apiKey: "fake", view }) };
    let posts = 0;
    const queue = new GenerationJobQueue(store, config as never, {} as never, (async () => { posts++; throw new Error("unexpected network"); }) as typeof fetch);
    const scheduler = new BatchJobScheduler(store, queue);
    const open = vi.spyOn(store, "openProject");
    const times: number[] = [];
    const opens: number[] = [];
    let plan = scheduler.prepareBatchPlan({ projectId, episodeId, mode: "image" });
    expect(plan.plans).toHaveLength(200);
    for (let i = 0; i < 3; i++) {
      open.mockClear();
      const start = performance.now();
      plan = scheduler.prepareBatchPlan({ projectId, episodeId, mode: "image" });
      times.push(performance.now() - start);
      opens.push(open.mock.calls.length);
      console.info(`200-shot plan: ${times.at(-1)!.toFixed(1)} ms, workspace opens: ${open.mock.calls.length}`);
    }
    console.info(`200-shot plan median: ${times.sort((a, b) => a - b)[1]!.toFixed(1)} ms`);
    expect(Math.max(...opens)).toBeLessThanOrEqual(2);
    const snapshot = store.openProject(projectId);
    store.withProjectDb(projectId, (db) => db.transaction(() => {
      for (const shot of snapshot.shots.filter((item) => item.episodeId === episodeId)) {
        const binding = previewStoryFactBinding(store, { projectId, shotId: shot.id, branch: "现实", beforeOrder: 1 }, snapshot);
        db.run("INSERT INTO story_fact_shot_bindings (project_id, shot_id, branch, before_order, snapshot_digest, updated_at) VALUES (?, ?, ?, ?, ?, ?)", projectId, shot.id, "现实", 1, binding.digest, "2026-01-01");
      }
    }));
    open.mockClear();
    const boundStart = performance.now();
    plan = scheduler.prepareBatchPlan({ projectId, episodeId, mode: "image" });
    console.info(`200 bound shots: ${(performance.now() - boundStart).toFixed(1)} ms, workspace opens: ${open.mock.calls.length}`);
    expect(plan.plans).toHaveLength(200);
    expect(open.mock.calls.length).toBeLessThanOrEqual(2);
    const target = plan.plans[0]!;
    store.withProjectDb(projectId, (db) => db.run(`INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256, created_at, updated_at)
      VALUES ('old-pending', ?, ?, 'image', 'unknown', 'old-pending-key', ?, '2000-01-01', '2000-01-01')`, projectId, target.shotId, target.inputSha256));
    store.withProjectDb(projectId, (db) => db.transaction(() => {
      for (let n = 0; n < 101; n++) db.run(`INSERT INTO jobs (id, project_id, kind, status, idempotency_key, input_sha256, created_at, updated_at)
        VALUES (?, ?, 'image', 'succeeded', ?, ?, '2020-01-01', '2020-01-01')`, `filler-${n}`, projectId, `filler-key-${n}`, `filler-hash-${n}`);
    }));
    const blocked = scheduler.prepareBatchPlan({ projectId, episodeId, mode: "image" });
    expect(blocked.plans.some((item) => item.shotId === target.shotId)).toBe(false);
    expect(blocked.plans).toHaveLength(199);
    store.withProjectDb(projectId, (db) => db.run("DELETE FROM jobs WHERE id = 'old-pending'"));
    store.updateShot({ projectId, shotId: target.shotId, visualPrompt: "changed after confirmation" });
    await expect(queue.confirmAndRun(target)).rejects.toThrow("提示词");
    expect(posts).toBe(0);
  } finally { store.closeAll(); rmSync(root, { recursive: true, force: true }); }
}, 60000);
