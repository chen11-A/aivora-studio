// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { ModelCenterModal } from "./ModelCenterModal";

it("offers checked empty slots only, preserves retired assignments and clears stale proposals", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const center = await getDesktopClient().getModelCenter();
  center.vaultAvailable = true;
  center.routing.script = null;
  center.routingRevision = "v1";
  center.providers = [
    { id: "new", name: "新厂商", protocol: "gemini-official", baseUrl: "https://new.test", models: ["gemini-text", "gemini-image"], catalogModels: ["gemini-text","gemini-image"], hasSecret: true, enabled: true, keyHint: null, lastTestOk: null, lastTestMessage: null, updatedAt: "v1" },
    { id: "old", name: "旧厂商", protocol: "seedance-video", baseUrl: "https://old.test", models: [], hasSecret: true, enabled: true, keyHint: null, lastTestOk: null, lastTestMessage: null, updatedAt: "v1" },
  ];
  center.routing.video = { source: "provider", sourceId: "old", modelId: "retired-video" };
  center.routing.sts = { source: "provider", sourceId: "old", modelId: "old-voice" };
  const original = useStudioStore.getState();
  const update = vi.fn(async (_routing: Partial<typeof center.routing>, _revision?: string, _suggestions?: boolean) => undefined);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    act(() => { useStudioStore.setState({ modelCenter: center, modelCenterOpen: true, updateRouting: update }); root.render(<ModelCenterModal />); });
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="model-advanced-toggle"]')!.click());
    const check = () => document.body.querySelector<HTMLInputElement>('details input[type="checkbox"]')!;
    const confirm = () => [...document.body.querySelectorAll("button")].find(b => b.textContent === "确认勾选项")!;
    expect(check().checked).toBe(false);
    act(() => check().click());
    expect(update).not.toHaveBeenCalled();
    act(() => useStudioStore.setState({ modelCenter: { ...center, routingRevision: "v2" } }));
    expect(check().checked).toBe(false);
    expect(confirm().disabled).toBe(true);
    act(() => check().click());
    await act(async () => confirm().click());
    expect(update).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledWith({ script: { source: "provider", sourceId: "new", modelId: "gemini-text" } }, "v2", true);
    expect(center.routing.video?.modelId).toBe("retired-video");
    expect(center.routing.sts?.modelId).toBe("old-voice");
  } finally { act(() => { root.unmount(); useStudioStore.setState(original); }); host.remove(); vi.unstubAllGlobals(); }
});
