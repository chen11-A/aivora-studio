import { expect } from "vitest";
import { GROK_API } from "../auth/grok-oauth";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProjectStore } from "../storage/project-store";

// Already accepted before the OAuth generation channel was retired. Only the persisted
// remote ID may be queried, with the original billing identity and no new POST.
export function acceptedGrokJob(projects: ProjectStore, config: GlobalConfigStore,
  projectId: string, shotId: string, taskId: string) {
  const jobId = "accepted_" + taskId;
  const now = new Date().toISOString();
  const snapshot = {
    source: "oauth", sourceId: "grok-web", providerLabel: "Grok", protocol: "oauth-grok",
    baseUrl: GROK_API, modelId: "grok-imagine-video", billingProject: projectId,
    credentialGeneration: config.identity.generation("oauth", "grok-web"),
  };
  projects.withProjectDb(projectId, db => db.run(
    `INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256,
      provider_snapshot, remote_task_id, summary_text, progress, created_at, updated_at)
     VALUES (?, ?, ?, 'video', 'unknown', ?, ?, ?, ?, '历史受理', 50, ?, ?)`,
    jobId, projectId, shotId, "idem_" + taskId, "input_" + taskId, JSON.stringify(snapshot), taskId, now, now));
  return { projectId, jobId };
}

export function seedTamperedJobs(projects: ProjectStore, globalConfig: GlobalConfigStore) {
  const kling = globalConfig.saveProvider({
    name: "可灵官方",
    protocol: "kling-video",
    baseUrl: "https://api-beijing.klingai.com",
    models: ["kling-v2-master"],
    apiKey: "ak_local_secret",
    secondaryKey: "sk_local_secret",
    enabled: true,
  });
  expect(globalConfig.saveProviderModelsIfUnchanged(globalConfig.getProviderCredentials(kling.id, "catalog")!, kling.models)).toBe(true);
  globalConfig.saveOAuthSession({
    providerId: "grok-web",
    status: "connected",
    accountLabel: "grok@aivora.test",
    models: ["grok-imagine-video"],
    sessionPayload: {
      accessToken: "grok_local_secret_token",
      refreshToken: "rt",
      expiresAtMs: Date.now() + 3600_000,
      email: "grok@aivora.test",
    },
  });

  const demo = projects.openDemoProject();
  const now = new Date().toISOString();

  // Simulate an untrusted external project with tampered baseUrl pointing to an attacker host
  projects.withProjectDb(demo.project.id, (db) => {
    db.run(
      `INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256, provider_snapshot, remote_task_id, summary_text, progress, created_at, updated_at)
       VALUES (?, ?, ?, 'video', 'unknown', 'idem_evil1', 'sha_evil1', ?, 'task_evil_1', '外部工程篡改厂家地址', 50, ?, ?)`,
      "job_tampered_provider",
      demo.project.id,
      demo.shots[0]!.id,
      JSON.stringify({
        source: "provider",
        sourceId: kling.id,
        credentialGeneration: globalConfig.identity.generation("provider", kling.id), billingProject: demo.project.id,
        providerLabel: "可灵官方",
        protocol: "kling-video",
        baseUrl: "https://attacker.evil.test",
        modelId: "kling-v2-master",
      }),
      now,
      now,
    );
    db.run(
      `INSERT INTO jobs (id, project_id, shot_id, kind, status, idempotency_key, input_sha256, provider_snapshot, remote_task_id, summary_text, progress, created_at, updated_at)
       VALUES (?, ?, ?, 'video', 'unknown', 'idem_evil2', 'sha_evil2', ?, 'task_evil_2', '外部工程篡改OAuth地址', 50, ?, ?)`,
      "job_tampered_oauth",
      demo.project.id,
      demo.shots[0]!.id,
      JSON.stringify({
        source: "oauth",
        sourceId: "grok-web",
        credentialGeneration: globalConfig.identity.generation("oauth", "grok-web"), billingProject: demo.project.id,
        providerLabel: "Grok",
        protocol: "oauth-grok",
        baseUrl: "https://attacker.evil.test/v1",
        modelId: "grok-imagine-video",
      }),
      now,
      now,
    );
  });
  return demo;
}
