// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { SpatialSceneBinding } from "./SpatialSceneBinding";

it("creates and binds a local scene to the selected shot without requiring a cloud account", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient();
  const workspace = await client.openDemoProject();
  const shot = workspace.shots[0]!;
  useStudioStore.setState({ workspace });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const onBound = vi.fn();
  try {
    await act(async () => { root.render(React.createElement(SpatialSceneBinding, { open: true, workspace, shot, onClose: () => undefined, onBound })); });
    const input = document.body.querySelector<HTMLInputElement>('[aria-label="新场景名称"]')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "本地书店"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    const button = [...document.body.querySelectorAll("button")].find((element) => element.textContent === "新建并关联本镜")!;
    await act(async () => { button.click(); await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(onBound).toHaveBeenCalledOnce();
    const updated = await client.openProject(workspace.project.id);
    const asset = updated.assets.find((item) => item.kind === "scene" && item.name === "本地书店");
    expect(asset).toBeTruthy();
    expect(updated.shots.find((item) => item.id === shot.id)?.characterAssetIds).toContain(asset!.id);
  } finally { await act(async () => root.unmount()); host.remove(); useStudioStore.setState({ workspace: null }); vi.unstubAllGlobals(); }
});
