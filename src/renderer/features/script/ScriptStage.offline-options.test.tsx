// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { useAiGenerationStore } from "../../store/useAiGenerationStore";
import { ScriptStage } from "./ScriptStage";

it("sends the chosen offline option from its actual entry point", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient(), ws = await client.openDemoProject();
  const spy = vi.spyOn(client, "proposeDirectorSplit").mockResolvedValue({ ok: false, message: "测试未发请求" });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => { useStudioStore.setState({ workspace: ws, activeEpisodeId: ws.episodes[0]!.id, activeStage: "script" }); root.render(<ScriptStage />); });
    const button = host.querySelector<HTMLButtonElement>('[data-testid="run-offline-director-compact"]')!;
    expect(button.disabled).toBe(false); await act(async () => button.click());
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ mode: "offline", offlineOption: "compact" }));
    expect(host.textContent).toContain("均非 AI");
  } finally {
    await act(async () => root.unmount()); host.remove();
    useStudioStore.setState({ workspace: null, activeEpisodeId: null });
    useAiGenerationStore.setState({ directorProposal: null, directorProposalTarget: null, directorSplitError: null, directorApplyError: null });
    vi.restoreAllMocks(); vi.unstubAllGlobals();
  }
});
