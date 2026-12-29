// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { useStudioStore } from "../../store/useStudioStore";
import { ScriptStage } from "../script/ScriptStage";
import { ModelCenterModal } from "./ModelCenterModal";

let root: Root;
let host: HTMLDivElement;
const client = getDesktopClient();

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useStudioStore.setState({
    workspace: null,
    activeEpisodeId: null,
    modelCenterOpen: false,
    modelCenter: null,
    toast: null,
  });
  useAiGenerationStore.setState({
    directorLoading: false,
    directorProposal: null,
    directorProposalTarget: null,
    directorApplyError: null,
    directorSplitError: null,
    oauthErrorByProvider: {},
  });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ModelCenterModal & ScriptStage vault failure visibility", () => {
  it("keeps the simple Google connection on the video-only path without a second protocol picker", async () => {
    const mc = structuredClone(await client.getModelCenter());
    mc.vaultAvailable = true;
    mc.providers = [];
    mc.routing.video = null;
    const originalSave = useStudioStore.getState().saveProvider;
    const save = vi.fn<typeof originalSave>().mockResolvedValue(undefined);
    try {
      await act(async () => {
        useStudioStore.setState({ modelCenterOpen: true, modelCenter: mc, saveProvider: save });
        root.render(<ModelCenterModal />);
      });
      await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="model-video-connect"]')!.click());
      const input = document.body.querySelector<HTMLInputElement>("#omni-key")!;
      expect(input.type).toBe("password");
      expect(input.value).toBe("");
      expect(document.body.querySelector("select")).toBeNull();
      input.value = "offline-test-placeholder";
      await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      expect(input.value).toBe("");
      expect(save).toHaveBeenCalledOnce();
      expect(save.mock.calls[0]![0]).toMatchObject({
        purpose: "video-only", baseUrl: "https://generativelanguage.googleapis.com",
        protocol: "gemini-official", models: ["gemini-omni-1.2-flash"],
      });
    } finally {
      await act(async () => useStudioStore.setState({ saveProvider: originalSave }));
    }
  });

  it("previews the refreshed directory without assigning an empty slot", async () => {
    const mc = structuredClone(await client.getModelCenter());
    mc.vaultAvailable = true;
    const account = mc.oauthAccounts.find((item) => item.providerId === "chatgpt-web")!;
    account.status = "connected";
    account.models = ["cached"];
    mc.routing.script = null;
    mc.routing.video = { source: "provider", sourceId: "video", modelId: "keep" };
    const fresh = structuredClone(mc);
    fresh.oauthAccounts.find((item) => item.providerId === "chatgpt-web")!.models = ["fresh-text"];
    fresh.oauthAccounts.find(a => a.providerId === "chatgpt-web")!.catalog = { listedCount: 1, fetchedAt: new Date().toISOString(), names: {} };
    const refresh = vi.spyOn(client, "refreshChatGptModels").mockResolvedValue({ ok: true, models: ["fresh-text"], message: "ok" });
    vi.spyOn(client, "getModelCenter").mockResolvedValue(fresh);
    const write = vi.spyOn(client, "updateModelRouting");
    await act(async () => {
      useStudioStore.setState({ modelCenterOpen: true, modelCenter: mc });
      root.render(<ModelCenterModal />);
    });
    const enable = () => document.body.querySelector<HTMLButtonElement>('[data-testid="model-assistant-enable"]');
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => enable()!.click());
    expect(refresh).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("fresh-text");
    expect(useStudioStore.getState().modelCenter?.routing.video).toEqual(mc.routing.video);
    expect(useStudioStore.getState().modelCenter?.routing.script).toBeNull();
  });

  it("refreshes the account list on demand, switches by slug and preserves video", async () => {
    const mc = structuredClone(await client.getModelCenter());
    mc.vaultAvailable = true;
    const account = mc.oauthAccounts.find((item) => item.providerId === "chatgpt-web")!;
    account.status = "connected";
    account.models = ["gpt-4.1", "gpt-4.1-mini", "gpt-5"];
    mc.routing.script = { source: "oauth", sourceId: "chatgpt-web", modelId: "gpt-5" };
    mc.routing.video = { source: "provider", sourceId: "video", modelId: "gemini-omni-1.2-flash" };
    const fresh = structuredClone(mc);
    const updated = fresh.oauthAccounts.find((item) => item.providerId === "chatgpt-web")!;
    updated.models = [...account.models, "fourth", "fifth", "sixth"];
    updated.catalog = { names: { sixth: "第六个文字模型" }, listedCount: 7, fetchedAt: new Date().toISOString() };
    const refresh = vi.spyOn(client, "refreshChatGptModels").mockResolvedValue({ ok: true, models: updated.models, message: "ok" });
    vi.spyOn(client, "getModelCenter").mockResolvedValue(fresh);
    const change = vi.spyOn(client, "updateModelRouting").mockResolvedValue(fresh.routing);
    await act(async () => {
      useStudioStore.setState({ modelCenterOpen: true, modelCenter: mc });
      root.render(<ModelCenterModal />);
    });
    expect(document.body.querySelector("select")).toBeNull();
    expect(document.body.textContent).not.toContain("暂未指定");
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => document.body.querySelector<HTMLButtonElement>('[data-testid="model-assistant-choose"]')!.click());
    expect(refresh).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain("账号目录 7 个 · 可选文字模型 6 个");
    expect(change).not.toHaveBeenCalled();
    await act(async () => document.body.querySelector<HTMLButtonElement>('button[title="sixth"]')!.click());
    expect(change).toHaveBeenCalledWith({ script: { ...mc.routing.script, modelId: "sixth" } }, fresh.routingRevision, undefined);
    expect(useStudioStore.getState().modelCenter?.routing.video).toEqual(mc.routing.video);
  });

  it("offers a video-only Omni preset with an empty masked key field and the official endpoint", async () => {
    const mc = await client.getModelCenter();
    await act(async () => {
      useStudioStore.setState({ modelCenterOpen: true, modelCenter: { ...mc, vaultAvailable: true } });
      root.render(React.createElement(ModelCenterModal));
    });
    const field = (id: string) => document.body.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!;
    await act(async () => field("model-advanced-toggle").click());
    await act(async () => field("gemini-video-preset").click());
    expect(field("provider-url-input").value).toBe("https://generativelanguage.googleapis.com");
    expect(field("provider-models-input").value).toBe("gemini-omni-1.2-flash");
    expect(field("provider-key-input").type).toBe("password");
    expect(field("provider-key-input").value).toBe("");
    expect(field("provider-save-btn").disabled).toBe(true);
  });

  it("explicitly renders 未登录／本机无法安全保存凭证 on OAuth cards when vaultAvailable is false", async () => {
    const mc = await client.getModelCenter();
    mc.vaultAvailable = false;
    mc.oauthAccounts = mc.oauthAccounts.map((acc) => ({
      ...acc,
      status: "disconnected",
      accountLabel: null,
      note: "未登录／本机无法安全保存凭证（当前系统加密凭据库不可用，已拒绝明文保存）",
    }));

    await act(async () => {
      useStudioStore.setState({ modelCenterOpen: true, modelCenter: mc });
      root.render(React.createElement(ModelCenterModal));
    });

    const gptStatus = document.body.querySelector('[data-testid="oauth-status-chatgpt-web"]');
    const gptErr = document.body.querySelector('[data-testid="oauth-error-chatgpt-web"]');
    expect(gptStatus?.textContent).toContain("未登录／本机无法安全保存凭证");
    expect(gptErr?.textContent).toContain("未登录／本机无法安全保存凭证");
  });

  it("disables AI while retaining offline pacing and surfaces independent store rejection", async () => {
    const ws = await client.openDemoProject();
    const mc = await client.getModelCenter();
    mc.vaultAvailable = false;

    const splitSpy = vi.spyOn(client, "proposeDirectorSplit").mockResolvedValue({
      ok: false,
      errorCode: "AUTH_VAULT_UNAVAILABLE",
      message: "未登录／本机无法安全保存凭证：当前环境无法安全保存或读取账号授权，已拦截 AI 拆镜（不会静默切换为离线拆镜）。",
    });

    await act(async () => {
      useStudioStore.setState({
        workspace: ws,
        activeEpisodeId: ws.episodes[0]!.id,
        activeStage: "script",
        modelCenter: mc,
      });
      root.render(React.createElement(ScriptStage));
    });

    expect(host.querySelector('[data-testid="script-vault-unavailable-banner"]')?.textContent).toContain(
      "未登录／本机无法安全保存凭证",
    );

    const runBtn = host.querySelector('[data-testid="run-director-split"]') as HTMLButtonElement;
    await act(async () => {
      runBtn.click();
    });

    expect(runBtn.disabled).toBe(true);
    expect(splitSpy).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="offline-pacing-options"]')?.textContent).toContain("本地节奏");
    expect(host.querySelector('[data-testid="run-offline-director-split"]')).not.toBeNull();
    await act(async () => { await useAiGenerationStore.getState().proposeDirector({ mode: "ai" }); });
    expect(splitSpy).toHaveBeenCalledWith(expect.objectContaining({ mode: "ai" }));
    expect(host.querySelector('[data-testid="director-split-error"]')?.textContent).toContain(
      "未登录／本机无法安全保存凭证",
    );
    expect(useAiGenerationStore.getState().directorProposal).toBeNull();
  });
});

it("keeps legacy Grok visible for sign-out without refreshing or enabling a task", async () => {
  const mc = structuredClone(await client.getModelCenter());
  mc.vaultAvailable = true;
  const acc = mc.oauthAccounts.find(a => a.providerId === "grok-web")!;
  acc.status = "connected";
  acc.models = ["manual"];
  const refresh = vi.spyOn(client, "refreshOAuthModels").mockResolvedValue({ ok: true, models: ["grok-image", "manual"], message: "ok" });
  const write = vi.spyOn(client, "updateModelRouting");
  vi.spyOn(client, "getModelCenter").mockResolvedValue(mc);
  await act(async () => {
    useStudioStore.setState({ modelCenterOpen: true, modelCenter: mc });
    root.render(<ModelCenterModal />);
  });
  const button = (id: string) => document.body.querySelector<HTMLButtonElement>('[data-testid="' + id + '"]')!;
  await act(async () => button("model-advanced-toggle").click());
  await act(async () => button("model-accounts-toggle").click());
  expect(button("refresh-grok-models")).toBeNull();
  expect(button("oauth-login-btn-grok-web")).toBeNull();
  expect(document.body.textContent).toContain("退出旧授权");
  expect(refresh).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(useStudioStore.getState().modelCenter?.routing.image).toEqual(mc.routing.image);
});
