import { fork, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import { ProjectStore } from "../storage/project-store";
import { classifyCrashRecoveryMatrix } from "./budget-ledger";
import { GenerationJobQueue } from "./job-queue";
import { registerBudgetIpcHandlers } from "../ipc/register-budget-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: object, input: unknown) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: (event: object, input: unknown) => unknown) => handlers.set(name, fn), removeHandler: (name: string) => handlers.delete(name) } }));

it.each(["queued", "sent", "accepted", "commit"] as const)("does not repeat a paid request after process termination at %s", async (stage) => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-real-crash-"));
  const seed = new ProjectStore(root);
  let reopened: ProjectStore | undefined;
  let child: ChildProcess | undefined;
  try {
    const ws = seed.openDemoProject();
    const id = ws.project.id, shotId = ws.shots[0]!.id;
    const originalTakeCount = ws.takes.length;
    seed.closeAll();
    child = fork(path.join(process.cwd(), "src/main/jobs/__fixtures__/crash-queue.mjs"), [root, id, shotId, stage], { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
    let childPosts = 0;
    const point = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`fixture timed out at ${stage}`)), 20000);
      child!.on("message", (message: { event?: string; message?: string }) => {
        if (message.event === "post") childPosts++;
        if (message.event === "error") { clearTimeout(timeout); reject(new Error(message.message)); }
        if (message.event === "point") { clearTimeout(timeout); resolve(); }
      });
      child!.once("error", reject);
      child!.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`fixture exited before checkpoint: ${code}`)); });
    });
    await point;
    const exited = new Promise<void>((resolve) => child!.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
    expect(childPosts).toBe(stage === "queued" ? 0 : 1);
    reopened = new ProjectStore(root);
    const isVideo = stage === "accepted";
    const view = isVideo
      ? { id: "mock", name: "mock", protocol: "kling-video", baseUrl: "https://api-beijing.klingai.com", enabled: true, hasSecret: true, models: ["kling-v2-master"] }
      : { id: "mock", name: "mock", protocol: "openai-image", baseUrl: "https://mock.invalid/v1", enabled: true, hasSecret: true, models: ["gpt-image-1"] };
    const modelId = view.models[0]!;
    const config = { getSnapshot: () => ({ providers: [view], oauthAccounts: [], routing: { [isVideo ? "video" : "image"]: { source: "provider", sourceId: "mock", modelId } } }), getProviderCredentials: () => ({ apiKey: "fake", secondaryKey: "fake-secondary", view }) };
    const methods: string[] = [];
    const queue = new GenerationJobQueue(reopened, config as never, {} as never, (async (_url, init) => {
      methods.push(init?.method ?? "GET");
      return stage === "queued" ? Response.json({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }] }) : new Response("offline", { status: 503 });
    }) as typeof fetch, 1, 1);
    const jobs = queue.listJobs(id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.status).toBe(stage === "queued" ? "cancelled" : "unknown");
    expect(reopened.openProject(id).takes).toHaveLength(originalTakeCount);
    expect(reopened.withProjectDb(id, (db) => db.get("SELECT status, dispatched_to_network FROM budget_ledger WHERE job_id = ?", jobs[0]!.id)))
      .toMatchObject(stage === "queued" ? { status: "reserved", dispatched_to_network: 0 } : { status: "unknown_hold", dispatched_to_network: 1 });
    const matrix = reopened.withProjectDb(id, (db) => classifyCrashRecoveryMatrix(db, id));
    expect(matrix[0]!.action).toBe(stage === "queued" ? "resumable_if_zero_drift" : isVideo ? "get_only_query" : "blocked_pending_verification");
    if (isVideo) expect(jobs[0]!.remoteTaskId).toBe("remote_fixture_123");
    if (stage === "queued") {
      registerBudgetIpcHandlers({ projects: reopened, jobs: queue, assertAuthorized: () => {} });
      const result = await handlers.get(IPC_CHANNELS.BUDGET_RESUME_PLANNED)!({}, { projectId: id, ledgerId: matrix[0]!.ledgerId });
      expect(result).toMatchObject({ ok: true, action: "resumed" });
      expect(methods.filter((method) => method === "POST")).toHaveLength(1);
    } else {
      if (isVideo) await expect(queue.recoverUnknownJob({ projectId: id, jobId: jobs[0]!.id })).rejects.toThrow("查单失败");
      else await queue.recoverUnknownJob({ projectId: id, jobId: jobs[0]!.id });
      expect(methods).not.toContain("POST");
      if (isVideo) expect(methods).toContain("GET");
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    handlers.clear(); seed.closeAll(); reopened?.closeAll(); rmSync(root, { recursive: true, force: true });
  }
}, 90000);
