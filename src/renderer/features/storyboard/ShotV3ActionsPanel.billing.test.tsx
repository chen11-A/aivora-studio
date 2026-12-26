// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { ShotV3ActionsPanel } from "./ShotV3ActionsPanel";

it("explains local playback and export versus potentially billed draft generation", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const workspace = await getDesktopClient().openDemoProject();
    await React.act(async () => root.render(<ShotV3ActionsPanel workspace={workspace} shot={workspace.shots[0]!} />));
    const id = host.querySelector('[data-testid="shot-draft-quality"]')?.getAttribute("aria-describedby");
    const note = host.querySelector("#" + id)?.textContent;
    expect(note).toContain("本地播放和导出预览不调用生成服务");
    expect(note).toContain("在线生成草稿也可能计费");
  } finally {
    await React.act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
