// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { ModelCenterModal } from "./ModelCenterModal";

it("shows all changed and retained routes before replacing a retired video model", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const center = await getDesktopClient().getModelCenter();
  center.providers = [
    { id: "new", name: "新厂商", protocol: "gemini-official", baseUrl: "https://new.test", models: ["gemini-text"], hasSecret: true, enabled: true, keyHint: null, lastTestOk: null, lastTestMessage: null, updatedAt: "v1" },
    { id: "old", name: "旧厂商", protocol: "seedance-video", baseUrl: "https://old.test", models: [], hasSecret: true, enabled: true, keyHint: null, lastTestOk: null, lastTestMessage: null, updatedAt: "v1" },
  ];
  center.routing.video = { source: "provider", sourceId: "old", modelId: "retired-video" };
  center.routing.sts = { source: "provider", sourceId: "old", modelId: "old-voice" };
  const original = useStudioStore.getState();
  const update = vi.fn(async (_routing: typeof center.routing) => undefined);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    act(() => { useStudioStore.setState({ modelCenter: center, modelCenterOpen: true, updateRouting: update }); root.render(<ModelCenterModal />); });
    act(() => document.body.querySelector<HTMLButtonElement>('[data-testid="model-advanced-toggle"]')!.click());
    const click = [...document.body.querySelectorAll("button")].find((button) => button.textContent?.includes("一键套用"))!;
    act(() => click.click());
    expect(update).not.toHaveBeenCalled();
    const preview = document.body.querySelector('[data-testid="gemini-route-preview"]')!;
    expect(preview.textContent).toContain("旧厂商 · retired-video → 停用");
    expect(preview.textContent).toContain("旧厂商 · old-voice → 旧厂商 · old-voice（保留）");
    expect(preview.textContent).toContain("仍可能计费");
    act(() => useStudioStore.setState({ modelCenter: { ...center, providers: center.providers.map((provider) => provider.id === "new" ? { ...provider, baseUrl: "https://changed.test" } : provider) } }));
    act(() => ([...preview.querySelectorAll("button")].find((button) => button.textContent?.includes("确认变更")) as HTMLButtonElement).click());
    expect(update).not.toHaveBeenCalled();
    act(() => useStudioStore.setState({ modelCenter: center }));
    act(() => click.click());
    const freshPreview = document.body.querySelector('[data-testid="gemini-route-preview"]')!;
    act(() => ([...freshPreview.querySelectorAll("button")].find((button) => button.textContent?.includes("确认变更")) as HTMLButtonElement).click());
    expect(update).toHaveBeenCalledOnce();
    const next = update.mock.calls[0]![0] as typeof center.routing;
    expect(next.video).toBeNull();
    expect(next.sts?.modelId).toBe("old-voice");
    expect(next.script?.modelId).toBe("gemini-text");
  } finally { act(() => { root.unmount(); useStudioStore.setState(original); }); host.remove(); vi.unstubAllGlobals(); }
});
