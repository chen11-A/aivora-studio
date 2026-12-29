import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultProviderRateLimiter } from "./provider-rate-limiter";
import { expect, it } from "vitest";
import { createSecretVault } from "../auth/secret-vault";
import { OAuthManager } from "../auth/auth-manager";
import { ProjectStore } from "../storage/project-store";
import { GlobalConfigStore } from "../storage/global-store";
import { GenerationJobQueue } from "./job-queue";

it("rejects a queued retired model, rejects retry and accepts explicit reselection", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-model-directory-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
  const config = new GlobalConfigStore(path.join(root, "config"), vault);
  try {
    const provider = config.saveProvider({ name: "mock", protocol: "openai-image", baseUrl: "https://example.test/v1", models: ["retired-image-v1"], apiKey: "key", enabled: true });
    expect(config.saveProviderModelsIfUnchanged(config.getProviderCredentials(provider.id, "catalog")!, provider.models)).toBe(true);
    config.updateRouting({ script: null, image: { source: "provider", sourceId: provider.id, modelId: "retired-image-v1" }, video: null, tts: null });
    const ws = projects.createProject({ name: "目录", aspectRatio: "16:9" });
    let sent = 0;
    const requests: Array<{ method?: string; model: unknown }> = [];
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), async (_url, init) => {
      sent++;
      const body = init?.body;
      requests.push({ method: init?.method, model: body instanceof FormData ? body.get("model") : JSON.parse(String(body)).model });
      return Response.json({ data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }] });
    });
    const input = { projectId: ws.project.id, shotId: ws.shots[0]!.id, kind: "image" as const };
    const plan = queue.preparePlan(input);
    expect(plan.canRun).toBe(true);
    const key = "openai-image:" + provider.id;
    const slots = await Promise.all(Array.from({length:4},()=>defaultProviderRateLimiter.acquire(key,4)));
    const pending = queue.confirmAndRun(plan);
    try {
      expect(queue.hasActiveJobs()).toBe(true);
      expect(sent).toBe(0);
      expect(config.saveProviderModelsIfUnchanged(config.getProviderCredentials(provider.id, "catalog")!, ["active-image-v2"])).toBe(true);
    } finally { slots.forEach(release => release()); }
    const blocked = await pending;
    expect(blocked.ok).toBe(false);
    expect(blocked.message).toContain("刷新服务目录后重选");
    expect(sent).toBe(0);
    const fresh = queue.preparePlan(input);
    expect(fresh.canRun).toBe(false);
    expect(fresh.blockingReason).toContain("刷新服务目录后重选");
    await expect(queue.confirmAndRun(plan)).rejects.toThrow(/重新预览并确认/);
    expect(sent).toBe(0);
    config.updateRouting({...config.getSnapshot().routing,image:{source:"provider",sourceId:provider.id,modelId:"active-image-v2"}});
    const selected = queue.preparePlan(input);
    expect(selected.canRun).toBe(true);
    expect(selected.modelId).toBe("active-image-v2");
    expect(sent).toBe(0);
    const result = await queue.confirmAndRun(selected);
    expect(result.ok, result.message).toBe(true);
    await expect(queue.confirmAndRun(selected)).rejects.toThrow(/重新预览并确认/);
    expect(requests).toEqual([{ method: "POST", model: "active-image-v2" }]);
    expect(sent).toBe(1);
  } finally { projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); }
});
