// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../lib/desktop-client";
import { useStudioStore } from "../store/useStudioStore";
import { StudioShell } from "./StudioShell";

it("演示警示常驻状态栏，保留操作入口，桌面仍显示真实保存状态", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const initial = useStudioStore.getState();
  const footer = () => host.querySelector('[data-testid="studio-statusbar"]')!;
  const show = (demo: boolean) => React.act(async () => {
    root.render(<StudioShell demo={demo}><div>工作区</div></StudioShell>);
  });
  try {
    const workspace = await getDesktopClient().openDemoProject();
    useStudioStore.setState({ workspace, activeEpisodeId: workspace.episodes[0]!.id, saveState: "saved" });
    await show(true);
    const warning = footer().querySelector('[data-testid="demo-loss-notice"]');
    expect(warning?.getAttribute("role")).toBe("status");
    expect(warning?.textContent).toContain("浏览器演示");
    expect(warning?.textContent).toContain("关闭后修改会丢失");
    expect(footer().textContent).not.toContain("已自动保存");
    expect(footer().textContent).not.toContain(workspace.dirPath);
    for (const id of ["toggle-guided-view", "toggle-theme-mode", "open-about"]) {
      expect(footer().querySelector(`button[data-testid="${id}"]`)).not.toBeNull();
    }
    await show(false);
    expect(host.querySelector('[data-testid="demo-loss-notice"]')).toBeNull();
    expect(footer().textContent).toContain("已自动保存");
    expect(footer().textContent).toContain(workspace.dirPath);
  } finally {
    await React.act(async () => root.unmount());
    useStudioStore.setState(initial, true);
    host.remove();
    vi.unstubAllGlobals();
  }
});
