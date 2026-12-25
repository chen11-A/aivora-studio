import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";

it("aborts local HTTP waiting after dispatch without claiming remote cancellation", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-cancel-http-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
  const config = new GlobalConfigStore(path.join(root, "config"), vault);
  try {
    const provider = config.saveProvider({ name: "mock", protocol: "openai-image", baseUrl: "https://example.test/v1", models: ["image-model"], apiKey: "key", enabled: true });
    config.updateRouting({ script: null, image: { source: "provider", sourceId: provider.id, modelId: "image-model" }, video: null, tts: null });
    const ws = projects.createProject({ name: "取消", aspectRatio: "16:9" });
    let started!: () => void;
    const dispatched = new Promise<void>((resolve) => { started = resolve; });
    let aborted = false;
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), async (_url, init) => {
      started();
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => { aborted = true; reject(new DOMException("aborted", "AbortError")); }, { once: true }));
    });
    const pending = queue.confirmAndRun(queue.preparePlan({ projectId: ws.project.id, shotId: ws.shots[0]!.id, kind: "image" }));
    await dispatched;
    const job = queue.listJobs(ws.project.id).find((item) => item.status === "running")!;
    expect(queue.cancelRunningJob(ws.project.id, job.id).message).toContain("本地等待");
    const result = await pending;
    expect(aborted).toBe(true);
    expect(result.job.status).toBe("unknown");
    expect(result.message).not.toContain("远端已取消");
  } finally { projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); }
});
