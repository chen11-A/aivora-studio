import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runLipSyncRequest } from "../providers/dialogue-media-adapters";
import type { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { classifyCrashRecoveryMatrix } from "./budget-ledger";
import { runPaidMediaTool } from "./paid-media-tool";

let dir: string;
let projects: ProjectStore;
let input: Omit<Parameters<typeof runPaidMediaTool>[0], "execute">;
const route = { source: "provider", sourceId: "lip", modelId: "model" };
const creds = {
  view: { protocol: "lipsync-worker", models: ["model"], enabled: true, baseUrl: "https://mock.invalid", name: "worker" },
  secondaryKey: null, apiKey: "fixture",
} as typeof input.creds;
const config = {
  identity: { generation: () => "fixture" },
  getProviderCredentials: () => creds,
  getSnapshot: () => ({ routing: { lipsync: route } }),
} as unknown as GlobalConfigStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "paid-tool-"));
  projects = new ProjectStore(dir);
  const ws = projects.createProject({ name: "口型", aspectRatio: "16:9" });
  input = {
    projects, globalConfig: config, projectId: ws.project.id, shot: ws.shots[0]!, capability: "lipsync",
    ...route, creds, note: "test", files: [], inputSha256: "input", assertCurrent() {}, message: "ok",
  };
});
afterEach(() => {
  projects.closeAll();
  rmSync(dir, { recursive: true, force: true });
});

function row() {
  return projects.withProjectDb(input.projectId, db => db.get("SELECT * FROM budget_ledger"));
}

it.each(["lost", "503", "full disk", "reject", "ok"])("accounts for one billed submission: %s", async mode => {
  let posts = 0;
  const run = () => runPaidMediaTool({
    ...input, projects,
    fetcher: async (_url, init) => {
        if (init?.method === "POST") {
          posts++;
          expect(row()).toMatchObject({ dispatched_to_network: 1, status: "reserved" });
          if (mode === "lost") throw Error("network lost");
          if (mode === "reject") return new Response("", { status: 429 });
          return Response.json({ task_id: "task-1", video_url: "download.mp4" });
        }
        expect(row()).toMatchObject({ remote_task_id: "task-1", status: "reserved" });
        return new Response("mp4", { status: mode === "503" ? 503 : 200 });
      },
    execute: async (onReceipt, send) => {
      await runLipSyncRequest({
        apiKey: creds.apiKey, baseUrl: creds.view.baseUrl, modelId: route.modelId,
        videoBase64: "video", audioBase64: "audio", audioMime: "audio/wav", onReceipt,
      }, send);
      return () => {
        projects.withProjectDb(input.projectId, db => db.run("UPDATE projects SET name = 'returned'"));
        if (mode === "full disk") throw Error("ENOSPC");
        return { mediaPath: "test", takeId: "id" };
      };
    },
  });
  const result = await run();
  expect(result.ok).toBe(mode === "ok");
  projects.closeAll();
  projects = new ProjectStore(dir);
  expect(projects.openProject(input.projectId).project.name).toBe(mode === "ok" ? "returned" : "口型");
  if (mode === "ok" || mode === "reject") {
    expect(row()?.status).toBe(mode === "ok" ? "settled_estimated" : "released");
  } else {
    expect(row()?.status).toBe("unknown_hold");
    expect(projects.withProjectDb(input.projectId, db => classifyCrashRecoveryMatrix(db, input.projectId))[0]?.action)
      .toBe(mode === "lost" ? "blocked_pending_verification" : "get_only_query");
    expect((await run()).ok).toBe(false);
  }
  expect(posts).toBe(1);
});

it("does not overwrite a late reconciliation or charge an invalidated source", async () => {
  expect((await runPaidMediaTool({
    ...input, assertCurrent: () => { throw Error("stale"); },
    execute: async () => { throw Error("must not dispatch"); },
  })).ok).toBe(false);
  expect(row()).toMatchObject({ dispatched_to_network: 0, status: "released", note: expect.stringContaining("未派发") });
  const late = await runPaidMediaTool({
    ...input, fetcher: async () => new Response(), execute: async (_, send) => {
      await send("https://mock.invalid", { method: "POST" });
      projects.withProjectDb(input.projectId, db => db.run("UPDATE budget_ledger SET status = 'settled', settled_cents = 7 WHERE status = 'reserved'"));
      throw Error("late error");
    },
  });
  expect(late.ok).toBe(false);
  expect(projects.withProjectDb(input.projectId, db => db.get("SELECT settled_cents FROM budget_ledger WHERE status = 'settled'")))
    .toMatchObject({ settled_cents: 7 });
});
