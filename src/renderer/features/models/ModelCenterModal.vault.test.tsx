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

  it("displays persistent director-split-error and keeps directorProposal null when AI split blocks under vault failure", async () => {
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

    expect(splitSpy).toHaveBeenCalledWith(expect.objectContaining({ mode: "ai" }));
    expect(host.querySelector('[data-testid="director-split-error"]')?.textContent).toContain(
      "未登录／本机无法安全保存凭证",
    );
    expect(useAiGenerationStore.getState().directorProposal).toBeNull();
  });
});
