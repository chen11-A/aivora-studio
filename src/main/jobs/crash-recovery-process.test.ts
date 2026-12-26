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
import { openRecoveryConfig } from "./__fixtures__/recovery-config";

const handlers = vi.hoisted(() => new Map<string, (event: object, input: unknown) => unknown>());
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: (event: object, input: unknown) => unknown) => handlers.set(name, fn), removeHandler: (name: string) => handlers.delete(name) } }));

it.each(["queued", "sent", "accepted", "commit"] as const)("does not repeat a paid request after process termination at %s", async (stage) => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-real-crash-"));
  const seed = new ProjectStore(root);
  let reopened: ProjectStore | undefined;
  let config: ReturnType<typeof openRecoveryConfig> | undefined;
  let child: ChildProcess | undefined;
  let closed: Promise<void> | undefined;
  try {
    const ws = seed.openDemoProject();
    const id = ws.project.id, shotId = ws.shots[0]!.id;
    const originalTakeCount = ws.takes.length;
    seed.closeAll();
    child = fork(path.join(process.cwd(), "src/main/jobs/__fixtures__/crash-queue.mjs"), [root, id, shotId, stage], { cwd: process.cwd(), stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
    closed = new Promise<void>(resolve => child!.once("close", () => resolve()));
    let stderr = "";
    child.stderr?.on("data", data => { stderr = (stderr + String(data)).slice(-2048); });
    let childPosts = 0;
    const point = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`fixture timed out at ${stage}`)), 20000);
      child!.on("message", (message: { event?: string; message?: string }) => {
        if (message.event === "post") childPosts++;
        if (message.event === "error") { clearTimeout(timeout); reject(new Error(message.message)); }
        if (message.event === "point") { clearTimeout(timeout); resolve(); }
      });
      child!.once("error", error => { clearTimeout(timeout); reject(error); });
      child!.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`fixture exited before checkpoint: ${code} ${stderr}`)); });
    });
    await point;
    expect(child.kill("SIGKILL")).toBe(true);
    await closed;
    expect(childPosts).toBe(stage === "queued" ? 0 : 1);
    reopened = new ProjectStore(root);
    const isVideo = stage === "accepted";
    config = openRecoveryConfig(root);
    const methods: string[] = [];
    const queue = new GenerationJobQueue(reopened, config, {} as never, (async (_url, init) => {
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
      const resolve = handlers.get(IPC_CHANNELS.BUDGET_RESUME_PLANNED)!;
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await resolve({}, { projectId: id, ledgerId: matrix[0]!.ledgerId });
        expect(result).toMatchObject({ action: "skipped", ok: attempt === 0 });
        expect(methods).toEqual([]);
        expect(reopened.withProjectDb(id, db => db.get(
          "SELECT status, dispatched_to_network, reserved_cents FROM budget_ledger WHERE id=?", matrix[0]!.ledgerId,
        ))).toMatchObject({ status: "released", dispatched_to_network: 0, reserved_cents: 0 });
        expect(queue.listJobs(id)).toHaveLength(1);
        expect(reopened.openProject(id).takes).toHaveLength(originalTakeCount);
      }
      // Only a freshly prepared, explicitly confirmed plan can send the one POST.
      const fresh = queue.preparePlan({ projectId: id, shotId, kind: "image" });
      expect(fresh.canRun, fresh.blockingReason ?? "").toBe(true);
      const run = await queue.confirmAndRun(fresh);
      expect(run.ok, run.message).toBe(true);
      expect(methods.filter((method) => method === "POST")).toHaveLength(1);
    } else {
      if (isVideo) await expect(queue.recoverUnknownJob({ projectId: id, jobId: jobs[0]!.id })).rejects.toThrow("查单失败");
      else expect((await queue.recoverUnknownJob({ projectId: id, jobId: jobs[0]!.id })).message).toContain("remote_task_id");
      expect(methods).toEqual(isVideo ? ["GET"] : []);
      expect(reopened.openProject(id).takes).toHaveLength(originalTakeCount);
      expect(reopened.withProjectDb(id, db => db.get(
        "SELECT status, dispatched_to_network FROM budget_ledger WHERE id=?", matrix[0]!.ledgerId,
      ))).toMatchObject({ status: "unknown_hold", dispatched_to_network: 1 });
    }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    handlers.clear(); seed.closeAll(); reopened?.closeAll(); config?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}, 90000);
