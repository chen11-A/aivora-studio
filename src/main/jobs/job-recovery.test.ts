import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectStore } from "../storage/project-store";
import { trackPaidGeneration } from "./in-flight-generation";
import { GenerationJobQueue } from "./job-queue";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("R01/R11 recovery arbitration", () => {
  function setup(kind: "image" | "video", fetcher: typeof fetch) {
    const root = mkdtempSync(path.join(tmpdir(), "aivora-recovery-race-"));
    tempDirs.push(root);
    const projects = new ProjectStore(root);
    const workspace = projects.openDemoProject();
    const projectId = workspace.project.id;
    const jobId = "recovery-race";
    const shotId = workspace.shots[0]!.id;
    const provider = { source: "provider", sourceId: "test", providerLabel: "test",
      baseUrl: "https://provider.test", protocol: kind === "video" ? "kling-video" : "openai-image",
      modelId: kind === "video" ? "kling-v2-master" : "gpt-image-1" };
    const config = {
      getProviderCredentials: () => ({ apiKey: "mock", secondaryKey: "mock", view: provider }),
      decryptRecoveryReference: () => JSON.stringify({ url: "https://cdn.test/recovered.png", prompt: "test" }),
    };
    const taskId = kind === "video" ? "video-accepted" : "image-result:protected";
    projects.withProjectDb(projectId, (db) => db.run(
      `INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256, provider_snapshot,
        remote_task_id, summary_text, progress, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'unknown', 'original-key', 'original-input', ?, ?, 'recovery test', 50, 'T', 'T')`,
      jobId, projectId, shotId, kind, JSON.stringify(provider), taskId,
    ));
    const queue = () => new GenerationJobQueue(projects, config as never, {} as never, fetcher);
    return { projects, projectId, jobId, taskId, shotId, workspace, queue };
  }

  it.each(["download failure", "second success"])("commits only one image candidate when a delayed lookup returns %s", async (late) => {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
    let finish!: (response: Response) => void;
    const deferred = new Promise<Response>((resolve) => { finish = resolve; });
    const methods: string[] = [];
    const f = setup("image", async (_url, init) => {
      methods.push(init?.method ?? "GET");
      return methods.length === 1 ? deferred : new Response(png);
    });
    try {
      const delayed = f.queue().recoverUnknownJob(f);
      const first = await f.queue().recoverUnknownJob(f);
      finish(late === "second success" ? new Response(png) : new Response(null, { status: 503 }));
      const last = await delayed;
      expect(first.ok).toBe(true);
      expect(last.job.status).toBe("succeeded");
      expect(methods).toEqual(["GET", "GET"]);
      f.projects.closeAll();
      expect(f.queue().listJobs(f.projectId)[0]).toMatchObject({ status: "succeeded", progress: 100, errorMessage: null });
      const workspace = f.projects.openProject(f.projectId);
      expect(workspace.takes.length).toBe(f.workspace.takes.length + 1);
      expect(workspace.shots[0]!.selectedImageTakeId).toBe(f.workspace.shots[0]!.selectedImageTakeId);
    } finally { f.projects.closeAll(); }
  });

  it("refuses a replacement video ID and a still-active job without querying, then permits the exact ID", async () => {
    const gets: string[] = [];
    const f = setup("video", async (url) => {
      gets.push(String(url));
      return Response.json({ code: 0, data: { task_status: "processing" } });
    });
    try {
      const q = f.queue();
      const mismatch = await q.recoverUnknownJob({ ...f, remoteTaskId: "someone-else" });
      expect(mismatch.message).toContain("不匹配");
      expect(mismatch.job.remoteTaskId).toBe(f.taskId);
      const release = trackPaidGeneration(f.projectId, "test-live", f.jobId);
      try {
        const active = await q.recoverUnknownJob(f);
        expect(active.message).toContain("运行");
        expect(gets).toHaveLength(0);
      } finally { release(); }
      const valid = await q.recoverUnknownJob({ ...f, remoteTaskId: " " + f.taskId + " " });
      expect(valid.job.remoteTaskId).toBe(f.taskId);
      expect(valid.message).toContain("处理中");
      expect(gets).toHaveLength(1);
      expect(gets[0]).toContain(f.taskId);
    } finally { f.projects.closeAll(); }
  });

  it.each(["download", "failed", "processing"])("keeps a committed video success when a late %s arrives", async (late) => {
    let finish!: (response: Response) => void;
    const deferred = new Promise<Response>((resolve) => { finish = resolve; });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const methods: string[] = [];
    const f = setup("video", async (url, init) => {
      methods.push(init?.method ?? "GET");
      if (late === "download" && String(url).includes("/v1/videos/")) {
        return Response.json({ code: 0, data: { task_status: "succeed", task_result: { videos: [{ url: "https://cdn.test/out.mp4" }] } } });
      }
      started();
      return deferred;
    });
    try {
      const lookup = f.queue().recoverUnknownJob(f);
      await ready;
      f.projects.withProjectDb(f.projectId, (db) =>
        db.run("UPDATE jobs SET status = 'succeeded', progress = 100, error_message = NULL WHERE id = ?", f.jobId));
      finish(late === "download" ? new Response(null, { status: 503 }) : Response.json({ code: 0, data: { task_status: late } }));
      expect((await lookup).job.status).toBe("succeeded");
      expect(methods).not.toContain("POST");
      f.projects.closeAll();
      expect(f.queue().listJobs(f.projectId)[0]).toMatchObject({ status: "succeeded", remoteTaskId: f.taskId, progress: 100, errorMessage: null });
    } finally { f.projects.closeAll(); }
  });
});
