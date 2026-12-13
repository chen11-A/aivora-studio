import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { ProjectBudgetOverview } from "../../shared/types/budget";
import { OAuthManager } from "../auth/auth-manager";
import { authorizeAndReserveBudget, markBudgetEntryDispatched } from "../jobs/budget-ledger";
import { GenerationJobQueue } from "../jobs/job-queue";
import { generateProjectBgmWithBudget } from "../jobs/paid-bgm-service";
import { runBudgetedTextModelCall } from "../jobs/paid-text-service";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { registerBudgetIpcHandlers } from "./register-budget-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: object, input: unknown) => unknown>());
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, fn: (event: object, input: unknown) => unknown) => handlers.set(name, fn),
    removeHandler: (name: string) => handlers.delete(name),
  },
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  handlers.clear();
  while (cleanups.length) cleanups.pop()!();
});

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), "预算核对 "));
  const projects = new ProjectStore(path.join(root, "ws"));
  const globalConfig = new GlobalConfigStore(path.join(root, "config"), {
    isAvailable: () => true,
    encryptToBase64: (plain: string) => Buffer.from(plain).toString("base64"),
    decryptFromBase64: (encoded: string) => Buffer.from(encoded, "base64").toString(),
  });
  cleanups.push(() => {
    projects.closeAll();
    globalConfig.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { project, shots } = projects.createProject({ name: "灯火", aspectRatio: "16:9" });
  const oauth = new OAuthManager(globalConfig, async () => undefined);
  const jobs = new GenerationJobQueue(projects, globalConfig, oauth);
  const assertAuthorized = vi.fn();
  registerBudgetIpcHandlers({ projects, jobs, assertAuthorized });
  const overview = () =>
    handlers.get(IPC_CHANNELS.BUDGET_GET_OVERVIEW)!({}, project.id) as ProjectBudgetOverview;
  return { root, projects, globalConfig, oauth, jobs, projectId: project.id, shotId: shots[0]!.id, overview, assertAuthorized };
}

it("打开任务抽屉不应把正在进行的改编和配乐标为中断；真正中断的旧账仍需显示", async () => {
  const { projectId, projects, globalConfig, oauth, jobs, overview, assertAuthorized } = setup();
  const provider = globalConfig.saveProvider({
    name: "本地替身", protocol: "gemini-official", baseUrl: "https://generativelanguage.googleapis.com",
    models: ["gemini-2.5-pro", "lyria-3.5"], apiKey: "test-only", enabled: true,
  });
  globalConfig.updateRouting({
    script: { source: "provider", sourceId: provider.id, modelId: "gemini-2.5-pro" },
    image: null, video: null, tts: null,
  });
  const old = projects.withProjectDb(projectId, (db) => {
    const entry = authorizeAndReserveBudget(db, {
      projectId, kind: "text", quotedCents: 6, inputSha256: "history", providerLabel: "上次", modelId: "text",
    });
    markBudgetEntryDispatched(db, entry.id);
    return entry.id;
  });
  // Simulate reopening an existing project with an orphaned charge.
  projects.closeAll();
  let respond!: (value: Response) => void;
  const pending = new Promise<Response>((resolve) => { respond = resolve; });
  const text = runBudgetedTextModelCall(
    { projects, globalConfig, oauth, fetcher: () => pending },
    { projectId, purpose: "改编", systemPrompt: "编剧", userPrompt: "灯火" },
  );
  const music = generateProjectBgmWithBudget(
    { projects, globalConfig, musicRunner: async () => { await pending; throw new Error("本地取消"); } },
    { projectId, prompt: "夜雨" },
  );
  const active = jobs.activeJobCount();
  const first = overview();
  const second = overview();
  respond(Response.json({
    outputs: [{ type: "text", text: "灯光熄灭" }],
    usage: { total_input_tokens: 25, total_output_tokens: 10, total_tokens: 35 },
  }));
  expect((await text).ok).toBe(true);
  expect((await music).status).toBe("failed");
  expect(active).toBe(2);
  expect(assertAuthorized).toHaveBeenCalledTimes(2);
  expect(first.summary.reservedCents).toBeGreaterThan(0);
  expect(first.summary.unknownHoldCount).toBe(1);
  expect(first.recoveryItems.map((item) => item.ledgerId)).toEqual([old]);
  expect(second).toEqual(first);
  expect(jobs.hasActiveJobs()).toBe(false);
  expect(overview().summary.reservedCents).toBe(0);
  expect(overview().recoveryItems.map((item) => item.ledgerId)).toEqual([old]);
});
