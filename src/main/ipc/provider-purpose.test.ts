import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS, type FetchModelsResult } from "../../shared/ipc-contract";
import { GEMINI_OFFICIAL_BASE_URL, GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";
import { OAuthManager } from "../auth/auth-manager";
import { resolveTrustedLockedSecrets, type LockedProviderSnapshot } from "../jobs/job-persistence";
import { GenerationJobQueue } from "../jobs/job-queue";
import { generateProjectBgmWithBudget } from "../jobs/paid-bgm-service";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { registerExternalAndModelExtraIpc, stopDownloadFolderWatcher } from "./register-external-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: object, id: string) => Promise<FetchModelsResult>>());
vi.mock("electron", () => ({
  app: { getPath: () => "unused", once: () => undefined },
  ipcMain: {
    handle: (channel: string, callback: (event: object, id: string) => Promise<FetchModelsResult>) => handlers.set(channel, callback),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  stopDownloadFolderWatcher();
  handlers.clear();
  while (cleanups.length) cleanups.pop()!();
});

function setup(fetcher: typeof fetch) {
  const root = mkdtempSync(join(tmpdir(), "aivora-provider-scope-"));
  const projects = new ProjectStore(join(root, "projects"));
  const globalConfig = new GlobalConfigStore(join(root, "config"), {
    isAvailable: () => true,
    encryptToBase64: (s) => Buffer.from(s).toString("base64"),
    decryptFromBase64: (s) => Buffer.from(s, "base64").toString(),
  });
  cleanups.push(() => {
    projects.closeAll();
    globalConfig.close();
    rmSync(root, { recursive: true, force: true });
  });
  const oauth = new OAuthManager(globalConfig, async () => undefined, fetcher);
  registerExternalAndModelExtraIpc({
    projects, globalConfig, fetcher, getWindow: () => null, assertAuthorized: () => undefined, allowedRevealPaths: new Set(),
  });
  const limited = globalConfig.saveProvider({
    name: "视频", protocol: "gemini-official", baseUrl: GEMINI_OFFICIAL_BASE_URL, purpose: "video-only",
    models: [GEMINI_OMNI_VIDEO_MODEL], enabled: true, apiKey: "test-omni",
  });
  const refresh = (id: string) => handlers.get(IPC_CHANNELS.FETCH_PROVIDER_MODELS)!({}, id);
  return { projects, globalConfig, oauth, limited, refresh };
}

it("refreshes the single Omni model with GET and never saves failed or mismatched responses", async () => {
  const requests: string[] = [];
  let response = Response.json({ name: "models/" + GEMINI_OMNI_VIDEO_MODEL });
  const { globalConfig, limited, refresh } = setup(async (url, init) => {
    requests.push(init?.method + " " + url);
    return response;
  });
  expect(await refresh(limited.id)).toMatchObject({ ok: true, models: [GEMINI_OMNI_VIDEO_MODEL] });
  const confirmed = globalConfig.getSnapshot();
  for (response of [
    Response.json({ models: [{ name: "models/lyria-3.5" }] }),
    Response.json({ name: "models/gemini-2.5-pro" }),
    new Response("test-omni", { status: 403 }),
  ]) {
    const result = await refresh(limited.id);
    expect(result).toMatchObject({ ok: false, models: [] });
    expect(result.message).not.toContain("test-omni");
    expect(globalConfig.getSnapshot()).toEqual(confirmed);
  }
  expect(requests).toEqual(Array(4).fill("GET " + GEMINI_OFFICIAL_BASE_URL + "/v1beta/models/" + GEMINI_OMNI_VIDEO_MODEL));
});

it("does not revert a newer configuration or revive a removed connection when a refresh arrives late", async () => {
  let respond!: (response: Response) => void;
  const { globalConfig, refresh } = setup(async () => new Promise((resolve) => { respond = resolve; }));
  const provider = globalConfig.saveProvider({
    name: "通用", protocol: "gemini-official", baseUrl: GEMINI_OFFICIAL_BASE_URL, purpose: "general",
    models: ["gemini-2.5-pro"], enabled: true, apiKey: "isolated",
  });
  const pending = refresh(provider.id);
  globalConfig.saveProvider({ ...provider, purpose: "video-only", models: [GEMINI_OMNI_VIDEO_MODEL] });
  respond(Response.json({ models: [{ name: "models/lyria-3.5" }] }));
  expect((await pending).ok).toBe(false);
  expect(globalConfig.getSnapshot().providers.find((p) => p.id === provider.id)).toMatchObject({
    purpose: "video-only", models: [GEMINI_OMNI_VIDEO_MODEL],
  });
  const removed = refresh(provider.id);
  globalConfig.deleteProvider(provider.id);
  respond(Response.json({ name: "models/" + GEMINI_OMNI_VIDEO_MODEL }));
  expect((await removed).ok).toBe(false);
  expect(globalConfig.getSnapshot().providers.some((p) => p.id === provider.id)).toBe(false);
});

it("blocks non-video generation, music, stale shot overrides and ChatGPT media before releasing credentials", async () => {
  const fetcher = vi.fn(async () => new Response("", { status: 403 }));
  const { projects, globalConfig, oauth, limited } = setup(fetcher);
  const { project, shots } = projects.createProject({ name: "权限验证", aspectRatio: "16:9" });
  const target = { shotId: shots[0]!.id, projectId: project.id };
  const queue = new GenerationJobQueue(projects, globalConfig, oauth, fetcher);
  const locked: LockedProviderSnapshot = {
    source: "provider", sourceId: limited.id, providerLabel: limited.name,
    protocol: limited.protocol, baseUrl: limited.baseUrl, modelId: GEMINI_OMNI_VIDEO_MODEL,
  };
  projects.updateShot({ ...target, modelOverride: { image: locked } });
  const image = queue.preparePlan({ ...target, kind: "image" });
  expect(image.canRun).toBe(false);
  expect(image.blockingReason).toMatch(/仅供 Omni 视频/);
  await expect(resolveTrustedLockedSecrets(locked, globalConfig, oauth, "image")).rejects.toThrow();
  await expect(resolveTrustedLockedSecrets(locked, globalConfig, oauth, "speech")).rejects.toThrow();
  await expect(resolveTrustedLockedSecrets({ ...locked, modelId: "lyria" }, globalConfig, oauth, "video")).rejects.toThrow();
  await expect(resolveTrustedLockedSecrets(locked, globalConfig, oauth, "video")).resolves.toMatchObject({ trustedBaseUrl: limited.baseUrl });
  const runner = vi.fn(async () => { throw new Error("unexpected music dispatch"); });
  const music = await generateProjectBgmWithBudget({ globalConfig, projects, musicRunner: runner }, { projectId: project.id, prompt: "test" });
  expect(music.ok).toBe(false);
  expect(runner).not.toHaveBeenCalled();

  const token = vi.spyOn(oauth, "getValidAccessToken");
  const account: LockedProviderSnapshot = {
    source: "oauth", sourceId: "chatgpt-web", protocol: "oauth-chatgpt",
    providerLabel: "GPT", baseUrl: "https://api.openai.com/v1", modelId: "gpt-4.1",
  };
  globalConfig.saveOAuthSession({ providerId: "chatgpt-web", status: "connected", accountLabel: "test", sessionPayload: null, models: [account.modelId] });
  projects.updateShot({ ...target, modelOverride: { image: account } });
  expect(queue.preparePlan({ ...target, kind: "image" }).blockingReason).toMatch(/ChatGPT/);
  for (const kind of ["image", "speech", "video"] as const) {
    await expect(resolveTrustedLockedSecrets(account, globalConfig, oauth, kind)).rejects.toThrow(/ChatGPT/);
  }
  expect(token).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});
