import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { prepareAuxiliaryAction } from "./auxiliary-approval";
import {
  attachBudgetRemoteTaskId,
  authorizeAndReserveBudget,
  getProjectBudgetSummary,
  markBudgetEntryDispatched,
  releaseUnsentBudget,
  setProjectBudgetCap,
  settleBudgetEntry,
} from "./budget-ledger";
import { budgetedTextFetch } from "./budgeted-fetch";
import { GenerationJobQueue } from "./job-queue";
import { generateProjectBgmWithBudget } from "./paid-bgm-service";
import { runBudgetedTextModelCall } from "./paid-text-service";
import { defaultProviderRateLimiter } from "./provider-rate-limiter";

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "aivora-budget-stop-"));
  const projects = new ProjectStore(join(root, "projects"));
  const globalConfig = new GlobalConfigStore(join(root, "config"), {
    isAvailable: () => true,
    encryptToBase64: (s) => Buffer.from(s).toString("base64"),
    decryptFromBase64: (s) => Buffer.from(s, "base64").toString(),
  });
  cleanup.push(() => {
    projects.closeAll();
    globalConfig.close();
    rmSync(root, { recursive: true, force: true });
  });
  const ws = projects.createProject({ name: "排队复核", aspectRatio: "16:9" });
  const projectId = ws.project.id;
  const shotId = ws.shots[0]!.id;
  const modelId = "gemini-2.5-pro";
  const provider = globalConfig.saveProvider({
    name: "text", protocol: "gemini-official", baseUrl: "https://text.invalid",
    apiKey: "fake", models: [modelId, "lyria-3.5"], enabled: true,
  });
  const image = globalConfig.saveProvider({
    name: "image", protocol: "openai-image", baseUrl: "https://image.invalid/v1",
    apiKey: "fake", models: ["gpt-image-1"], enabled: true,
  });
  for (const source of [provider, image]) {
    const catalog = globalConfig.getProviderCredentials(source.id, "catalog")!;
    expect(globalConfig.saveProviderModelsIfUnchanged(catalog, source.models)).toBe(true);
  }
  globalConfig.updateRouting({
    script: { source: "provider", sourceId: provider.id, modelId },
    image: { source: "provider", sourceId: image.id, modelId: image.models[0]! },
    video: null, tts: null,
  });
  const fetcher = vi.fn(async () => Response.json({
    outputs: [{ type: "text", text: "测试" }],
    usage: { total_input_tokens: 1, total_output_tokens: 1, total_tokens: 2 },
  }));
  const oauth = new OAuthManager(globalConfig, async () => undefined, fetcher);
  const beforeDispatch = vi.fn();
  const queue = new GenerationJobQueue(projects, globalConfig, oauth, fetcher, 1, 1);
  const actions = {
    auxiliary: () => budgetedTextFetch({
      globalConfig,
      projects, projectId, providerLabel: provider.name, purpose: "审片", prompt: "测试", modelId, fetcher,
      assertCurrent: beforeDispatch,
      rateLimit: { protocol: provider.protocol, sourceId: provider.id, baseUrl: provider.baseUrl, capability: "visual_qc" },
    })("https://text.invalid/v1", { method: "POST" }),
    text: () => runBudgetedTextModelCall(
      { projects, globalConfig, oauth, fetcher },
      { projectId, purpose: "拆镜", systemPrompt: "编辑", userPrompt: "测试", beforeDispatch },
    ),
    image: () => queue.confirmAndRun(queue.preparePlan({ projectId, shotId, kind: "image" })),
  };
  const budget = () => projects.withProjectDb(projectId, (db) => getProjectBudgetSummary(db, projectId));
  const ledger = () => projects.withProjectDb(projectId, (db) =>
    db.get<{ id: string; dispatched: number; status: string }>(
      "SELECT id, dispatched_to_network AS dispatched, status FROM budget_ledger WHERE project_id = ?", projectId,
    ));
  return { projects, globalConfig, projectId, provider, image, actions, fetcher, beforeDispatch, budget, ledger };
}

for (const kind of ["auxiliary", "text", "image"] as const) {
  it.each(["freeze", "lower", "revoke"])("blocks queued " + kind + " on %s without dispatch or billing", async (action) => {
    const s = setup();
    const source = kind === "image" ? s.image : s.provider;
    const key = source.protocol + ":" + source.id;
    const slots = await Promise.all(Array.from({ length: 4 }, () => defaultProviderRateLimiter.acquire(key, 4)));
    const waiting = s.actions[kind]().catch((error: unknown) => error);
    try {
      const before = s.ledger();
      expect(before).toMatchObject({ status: "reserved", dispatched: 0 });
      expect(s.fetcher).not.toHaveBeenCalled();
      s.projects.withProjectDb(s.projectId, (db) => {
        if (action === "freeze") setProjectBudgetCap(db, s.projectId, 0, { hardFreeze: true });
        if (action === "lower") setProjectBudgetCap(db, s.projectId, 1);
        if (action === "revoke") settleBudgetEntry(db, before!.id, "failed");
      });
    } finally {
      slots.forEach((release) => release());
    }
    await waiting;
    expect(s.fetcher).not.toHaveBeenCalled();
    expect(s.beforeDispatch).not.toHaveBeenCalled();
    expect(s.ledger()).toMatchObject({ status: "released", dispatched: 0 });
    expect(s.budget()).toMatchObject({ reservedCents: 0, unknownHoldCount: 0, settledCents: 0, estimatedSettledCents: 0 });
    expect(defaultProviderRateLimiter.activeCount(key)).toBe(0);
  });
}

it("allows an approved BGM candidate at the exact cap only once and does not label the estimate as actual", async () => {
  const { projects, globalConfig, projectId, provider, budget } = setup();
  const input = { projectId, providerId: provider.id, modelId: "lyria-3.5", prompt: "测试" };
  const preview = prepareAuxiliaryAction(projects, globalConfig, { ...input, kind: "music" });
  projects.withProjectDb(projectId, (db) => setProjectBudgetCap(db, projectId, preview.quotedCents));
  const musicRunner = vi.fn(async () => ({ mediaPath: "assets/fixture.wav", mediaSha256: "0".repeat(64) }));
  const run = () => generateProjectBgmWithBudget({ projects, globalConfig, musicRunner }, { ...input, approvalId: preview.approvalId });
  const result = await run();
  expect(result.ok, result.message).toBe(true);
  expect(result.candidateAssetId).toBeTruthy();
  expect((await run()).ok).toBe(false);
  expect(musicRunner).toHaveBeenCalledOnce();
  expect(budget()).toMatchObject({ reservedCents: 0, estimatedSettledCents: preview.quotedCents, settledCents: 0, remainingCents: 0 });
});

it("rejects a changed quote even if reservation and quote were changed together", async () => {
  const s = setup();
  const pending = s.actions.auxiliary();
  s.projects.withProjectDb(s.projectId, (db) =>
    db.run("UPDATE budget_ledger SET quoted_cents = quoted_cents + 1, reserved_cents = reserved_cents + 1"),
  );
  await expect(pending).rejects.toThrow("费用已变更");
  expect(s.beforeDispatch).not.toHaveBeenCalled();
  expect(s.fetcher).not.toHaveBeenCalled();
  expect(s.ledger()).toMatchObject({ status: "released", dispatched: 0 });
});

it("keeps an earlier dispatch and its pending bill intact if a stale waiter tries to send", async () => {
  const s = setup();
  const pending = s.actions.auxiliary();
  const entry = s.ledger()!;
  s.projects.withProjectDb(s.projectId, (db) => {
    markBudgetEntryDispatched(db, entry.id);
    setProjectBudgetCap(db, s.projectId, 0, { hardFreeze: true });
    attachBudgetRemoteTaskId(db, entry.id, "late-id");
    settleBudgetEntry(db, entry.id, "unknown");
  });
  await expect(pending).rejects.toThrow("未重复发送");
  expect(s.fetcher).not.toHaveBeenCalled();
  expect(s.beforeDispatch).not.toHaveBeenCalled();
  expect(s.ledger()).toMatchObject({ status: "unknown_hold", dispatched: 1 });
  expect(s.budget().unknownHoldCount).toBe(1);
  const stored = s.projects.withProjectDb(s.projectId, (db) =>
    db.get("SELECT remote_task_id FROM budget_ledger WHERE id = ?", entry.id));
  expect(stored).toMatchObject({ remote_task_id: "late-id" });
});

it("rolls back a failed final guard, enforces one dispatch, and never revokes a settled bill", () => {
  const s = setup();
  s.projects.withProjectDb(s.projectId, (db) => {
    const entry = authorizeAndReserveBudget(db, {
      projectId: s.projectId, kind: "image", providerLabel: "test", modelId: "test", quotedCents: 4, inputSha256: "fixture",
    });
    expect(() => markBudgetEntryDispatched(db, entry, null, () => {
      db.run("UPDATE budget_ledger SET note = 'late' WHERE id = ?", entry.id);
      throw new Error("旧确认");
    })).toThrow("旧确认");
    expect(db.get("SELECT note, dispatched_to_network FROM budget_ledger WHERE id = ?", entry.id))
      .toMatchObject({ note: "", dispatched_to_network: 0 });
    markBudgetEntryDispatched(db, entry);
    expect(() => markBudgetEntryDispatched(db, entry)).toThrow("未重复发送");
    settleBudgetEntry(db, entry.id, "succeeded", { actualCents: 4 });
    releaseUnsentBudget(db, entry.id, "stale");
    expect(getProjectBudgetSummary(db, s.projectId).settledCents).toBe(4);
  });
});
