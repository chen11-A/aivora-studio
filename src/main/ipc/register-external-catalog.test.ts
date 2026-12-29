import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { IPC_CHANNELS, type AivoraDesktopApi } from "../../shared/ipc-contract";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { GenerationJobQueue } from "../jobs/job-queue";
import { ProviderRateLimiter } from "../jobs/provider-rate-limiter";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { registerExternalAndModelExtraIpc, stopDownloadFolderWatcher } from "./register-external-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: object, ...args: unknown[]) => unknown>());
vi.mock("electron", () => ({
  app: { once: vi.fn(), getPath: () => "" },
  ipcMain: {
    removeHandler: (name: string) => handlers.delete(name),
    handle: (name: string, fn: (event: object, ...args: unknown[]) => unknown) => handlers.set(name, fn),
  },
  dialog: {}, shell: {},
}));

it("revokes queued approvals on failed catalogue IPC and ignores late success even after the same model returns", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-catalog-ipc-"));
  const projects = new ProjectStore(path.join(root, "projects"));
  const config = new GlobalConfigStore(path.join(root, "app"), createSecretVault({
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi",
    encryptString: s => Buffer.from(s), decryptString: b => b.toString(),
  }));
  try {
    const baseUrl = "https://catalog.test/v1";
    const modelId = "demo-image";
    const provider = config.saveProvider({ name: "demo", baseUrl, protocol: "openai-image",
      apiKey: "test-only", enabled: true, models: [modelId] });
    const sender = {};
    const requests: string[] = [];
    const success = () => Response.json({ data: [{ id: modelId }] });
    let complete!: (res: Response) => void;
    const late = new Promise<Response>(resolve => { complete = resolve; });
    registerExternalAndModelExtraIpc({
      projects, globalConfig: config, getWindow: () => null, allowedRevealPaths: new Set(),
      assertAuthorized: event => { if (event !== sender) throw new Error("unauthorized"); },
      fetcher: async (url, init) => {
        requests.push(`${init?.method} ${url}`);
        if (requests.length === 2) return late;
        if (requests.length === 3) return new Response("unavailable", { status: 503 });
        return success();
      },
    });
    const handle = handlers.get(IPC_CHANNELS.FETCH_PROVIDER_MODELS)!;
    const refresh = () => handle(sender, provider.id) as ReturnType<AivoraDesktopApi["fetchProviderModels"]>;
    expect(() => handle({}, provider.id)).toThrow("unauthorized");
    expect(requests).toHaveLength(0);
    expect(await refresh()).toMatchObject({ ok: true, models: [modelId] });
    const binding = { source: "provider" as const, sourceId: provider.id, modelId };
    config.updateRouting({ image: binding });
    const manual = [modelId, "manual-image"];
    config.saveProvider({ id: provider.id, name: "demo", baseUrl, protocol: "openai-image", enabled: true, models: manual });
    const view = () => config.getSnapshot().providers.find(p => p.id === provider.id)!;
    expect(view().catalogModels).toEqual([modelId]);
    const ws = projects.createProject({ name: "目录撤回", aspectRatio: "16:9" });
    const limiter = new ProviderRateLimiter();
    let sent = 0;
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined),
      async () => { sent++; return Response.json({}); }, 1, 2, limiter);
    // Keep the unconsumed approval independent of the queued input's duplicate guard.
    const { id, episodeId, sceneId } = ws.shots[0]!;
    const other = projects.createShot({ projectId: ws.project.id, episodeId, sceneId });
    projects.updateShot({ projectId: ws.project.id, shotId: other.id, visualPrompt: "雨后的河岸，远景" });
    const prepare = (shotId = id) => queue.preparePlan({ projectId: ws.project.id, shotId, kind: "image" });
    const queued = prepare();
    const unconsumed = prepare(other.id);
    expect(queued.canRun && unconsumed.canRun).toBe(true);
    expect(unconsumed.inputSha256).not.toBe(queued.inputSha256);
    const slots = await Promise.all(Array.from({ length: 4 }, () => limiter.acquire("openai-image:" + provider.id, 4)));
    const pending = queue.confirmAndRun(queued);
    try {
      expect(queue.hasActiveJobs()).toBe(true);
      const earlier = refresh();
      expect(await refresh()).toMatchObject({ ok: false });
      const revoked = config.providerCatalogRevision(provider.id);
      expect(view()).toMatchObject({ models: manual, catalogModels: [], catalogError: expect.any(String) });
      expect(config.getSnapshot().routing.image).toEqual(binding);
      complete(success());
      expect(await earlier).toMatchObject({ ok: false, message: expect.stringContaining("较早") });
      expect(config.providerCatalogRevision(provider.id)).toBe(revoked);
      expect(view().catalogModels).toEqual([]);
      const blocked = prepare(other.id);
      expect(blocked.canRun).toBe(false);
      expect(blocked.blockingReason).toContain("刷新服务目录后重选");
      await expect(queue.confirmAndRun(unconsumed)).rejects.toThrow(/刷新服务目录后重选/);
      expect(sent).toBe(0);
      expect(await refresh()).toMatchObject({ ok: true, models: [modelId] });
      expect(config.providerCatalogRevision(provider.id)).not.toBe(revoked);
    } finally {
      slots.forEach(release => release());
      await pending;
    }
    const result = await pending;
    expect(result).toMatchObject({ ok: false, job: { status: "failed" }, message: expect.stringContaining("目录依据已变化") });
    expect(result.message).not.toContain("已发出");
    expect(projects.withProjectDb(ws.project.id, db => db.all(
      "SELECT status, dispatched_to_network, reserved_cents, settled_cents FROM budget_ledger",
    ))).toEqual([{ status: "released", dispatched_to_network: 0, reserved_cents: 0, settled_cents: 0 }]);
    expect(sent).toBe(0);
    expect(requests).toEqual(Array(4).fill("GET " + baseUrl + "/models"));
    expect(prepare().canRun).toBe(true);
  } finally {
    stopDownloadFolderWatcher();
    handlers.clear();
    projects.closeAll();
    config.close();
    rmSync(root, { recursive: true, force: true });
  }
});
