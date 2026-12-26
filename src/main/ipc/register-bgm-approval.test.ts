import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS } from "../../shared/ipc-contract";
import type { PrepareAuxiliaryActionResult } from "../../shared/types/auxiliary-approval";
import { GEMINI_OFFICIAL_BASE_URL, GEMINI_OMNI_VIDEO_MODEL } from "../../shared/types/provider";
import { V33_EXPORT_IPC_CHANNELS } from "../../shared/types/v33-export-ipc";
import { getProjectBudgetSummary, setProjectBudgetCap } from "../jobs/budget-ledger";
import type { GenerateProjectBgmResult } from "../jobs/paid-bgm-service";
import { defaultProviderRateLimiter } from "../jobs/provider-rate-limiter";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { registerExternalAndModelExtraIpc, stopDownloadFolderWatcher } from "./register-external-ipc";
import { registerV33ExportIpcHandlers } from "./register-v33-export-ipc";

const handlers = vi.hoisted(() => new Map<string, (event: object, input: unknown) => unknown>());
vi.mock("electron", () => ({
  app: { once: vi.fn(), getPath: () => "" },
  ipcMain: {
    handle: (name: string, fn: (event: object, input: unknown) => unknown) => handlers.set(name, fn),
    removeHandler: (name: string) => handlers.delete(name),
  },
}));

const cleanups: Array<() => void> = [];
afterEach(() => {
  stopDownloadFolderWatcher();
  handlers.clear();
  vi.restoreAllMocks();
  while (cleanups.length) cleanups.pop()!();
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "aivora-music-approval-"));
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
  const limited = globalConfig.saveProvider({
    name: "仅限视频", protocol: "gemini-official", purpose: "video-only",
    baseUrl: GEMINI_OFFICIAL_BASE_URL, apiKey: "fake-video", models: [GEMINI_OMNI_VIDEO_MODEL], enabled: true,
  });
  const common = {
    name: "通用", protocol: "gemini-official" as const, purpose: "general" as const,
    baseUrl: "https://music.invalid/v1beta/", apiKey: "fake-general", models: ["lyria-3.5", "lyria-3"], enabled: true,
  };
  const general = globalConfig.saveProvider(common);
  const other = globalConfig.saveProvider({ ...common, apiKey: "fake-other" });
  for (const provider of [limited, general, other]) {
    const catalog = globalConfig.getProviderCredentials(provider.id, "catalog")!;
    expect(globalConfig.saveProviderModelsIfUnchanged(catalog, provider.models)).toBe(true);
  }
  const { project } = projects.createProject({ name: "不得随配乐发送的工程标题", aspectRatio: "16:9" });
  const projectId = project.id;
  const input = { projectId, providerId: general.id, modelId: "lyria-3.5", prompt: "测试文本" };
  const fetcher = vi.fn(async (_url: Parameters<typeof fetch>[0], _init?: RequestInit): Promise<Response> => {
    throw new Error("synthetic post-dispatch error, fake-general");
  });
  const assertAuthorized = vi.fn();
  const deps = {
    projects, globalConfig, fetcher, assertAuthorized,
    getWindow: () => null, allowedRevealPaths: new Set<string>(),
    jobQueue: {} as never, director: {} as never,
  };
  registerExternalAndModelExtraIpc(deps);
  registerV33ExportIpcHandlers(deps);
  const prepare = async (changes = {}) => await handlers.get(V33_EXPORT_IPC_CHANNELS.PREPARE_AUXILIARY_ACTION)!(
    {}, { kind: "music", ...input, ...changes },
  ) as PrepareAuxiliaryActionResult;
  const approve = async () => {
    const result = await prepare();
    if (!result.ok) throw new Error(result.message);
    return result.preview;
  };
  const submit = async (request: unknown) =>
    await handlers.get(IPC_CHANNELS.GENERATE_PROJECT_BGM)!({}, request) as GenerateProjectBgmResult;
  const budget = () => projects.withProjectDb(projectId, (db) => getProjectBudgetSummary(db, projectId));
  const cap = (cents: number, hardFreeze = false) =>
    projects.withProjectDb(projectId, (db) => setProjectBudgetCap(db, projectId, cents, { hardFreeze }));
  return { input, common, limited, general, other, globalConfig, fetcher, assertAuthorized, prepare, approve, submit, budget, cap };
}

it("rejects video-only, implicit selection, forged approval, switched provider, model or prompt before any HTTP", async () => {
  const { input, limited, other, budget, fetcher, prepare, approve, submit } = setup();
  for (const modelId of [GEMINI_OMNI_VIDEO_MODEL, input.modelId]) {
    const target = { providerId: limited.id, modelId };
    expect((await prepare(target)).ok).toBe(false);
    expect((await submit({ ...input, ...target, approvalId: "fake" })).ok).toBe(false);
  }
  expect((await submit({ projectId: input.projectId, prompt: input.prompt })).ok).toBe(false);
  expect((await submit(input)).ok).toBe(false);
  expect((await submit({ ...input, approvalId: "apr_" + input.prompt })).message).toContain("明确确认");
  const { approvalId } = await approve();
  for (const drift of [{ providerId: other.id }, { modelId: "lyria-3" }, { prompt: "改稿" }]) {
    expect((await submit({ ...input, ...drift, approvalId })).ok).toBe(false);
  }
  expect(fetcher).not.toHaveBeenCalled();
  expect(budget()).toMatchObject({ reservedCents: 0, unknownHoldCount: 0, settledCents: 0 });
});

it("binds the selected endpoint, description, model and quote to a single POST, redacts and holds an uncertain charge", async () => {
  const { input, common, fetcher, approve, submit, budget, cap, assertAuthorized } = setup();
  const preview = await approve();
  expect(preview).toMatchObject({
    content: input.prompt, modelId: input.modelId, quotedCents: 10, endpoint: "https://music.invalid/v1beta/interactions",
  });
  expect(preview.costNote).toContain("未核实赠金抵扣");
  expect(JSON.stringify(preview)).not.toContain(common.apiKey);
  cap(preview.quotedCents);
  const request = { ...input, approvalId: preview.approvalId };
  const result = await submit(request);
  expect(result.status).toBe("unknown");
  expect(result.message).not.toContain(common.apiKey);
  expect(assertAuthorized).toHaveBeenCalledTimes(2);
  const [target, init] = fetcher.mock.calls[0]!;
  expect(String(target)).toBe(preview.endpoint);
  expect(init?.method).toBe("POST");
  expect(init?.redirect).toBe("manual");
  expect(new Headers(init?.headers).get("x-goog-api-key")).toBe(common.apiKey);
  expect(JSON.parse(String(init?.body))).toEqual({
    model: preview.modelId, input: preview.content, response_format: { type: "audio" }, stream: false,
  });
  expect((await submit(request)).message).toContain("明确确认");
  expect((await submit({ ...input, approvalId: (await approve()).approvalId })).message).toContain("UNKNOWN");
  expect(fetcher).toHaveBeenCalledOnce();
  expect(budget()).toMatchObject({ unknownHoldCents: preview.quotedCents, remainingCents: 0, settledCents: 0 });
});

it.each(["endpoint", "credential", "purpose", "freeze", "cap", "expired"])(
  "rechecks %s after real rate limiting and releases a blocked reservation without POST",
  async (reason) => {
    const { input, common, general, globalConfig, fetcher, submit, approve, cap, budget } = setup();
    const { approvalId, expiresAt, quotedCents } = await approve();
    const key = "gemini-official:" + general.id;
    const slots = await Promise.all(Array.from({ length: 4 }, () => defaultProviderRateLimiter.acquire(key, 4)));
    const pending = submit({ ...input, approvalId });
    try {
      expect(budget().reservedCents).toBe(quotedCents);
      if (reason === "endpoint") globalConfig.saveProvider({ ...common, id: general.id, baseUrl: "https://changed.invalid" });
      if (reason === "credential") globalConfig.saveProvider({ ...common, id: general.id, apiKey: "fake-replacement" });
      if (reason === "purpose") globalConfig.saveProvider({
        ...common, id: general.id, purpose: "video-only",
        models: [GEMINI_OMNI_VIDEO_MODEL], baseUrl: GEMINI_OFFICIAL_BASE_URL,
      });
      if (reason === "freeze") cap(0, true);
      if (reason === "cap") cap(quotedCents - 1);
      if (reason === "expired") vi.spyOn(Date, "now").mockReturnValue(expiresAt + 1);
    } finally {
      slots.forEach((release) => release());
    }
    const result = await pending;
    expect(result.status).toBe("failed");
    expect(fetcher).not.toHaveBeenCalled();
    expect(defaultProviderRateLimiter.activeCount(key)).toBe(0);
    expect(budget()).toMatchObject({ reservedCents: 0, unknownHoldCount: 0, settledCents: 0 });
    expect((await submit({ ...input, approvalId })).ok).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  },
);
