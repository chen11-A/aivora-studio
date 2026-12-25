// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { VisualSpecPanel } from "./VisualSpecPanel";

const mocks = vi.hoisted(() => ({
  list: vi.fn(async () => []),
  save: vi.fn(async (input: Record<string, unknown>) => ({ ...input, revision: 1, contentSha256: "digest", createdAt: "now" })),
  state: { workspace: { project: { id: "project" }, scenes: [{ id: "scene", episodeId: "episode" }], shots: [{ id: "shot", episodeId: "episode", sceneId: "scene" }], assets: [] }, activeEpisodeId: "episode", activeShotId: "shot" },
}));
vi.mock("../lib/desktop-client", () => ({ getDesktopClient: () => ({ listVisualSpecVersions: mocks.list, saveVisualSpecVersion: mocks.save }) }));
vi.mock("../store/useStudioStore", () => ({ useStudioStore: Object.assign((selector: (state: typeof mocks.state) => unknown) => selector(mocks.state), { setState: vi.fn() }) }));

it("opens the project visual scope, saves a version, and switches to the current scene", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<VisualSpecPanel onClose={() => {}} />); });
    const dialog = document.body.querySelector('[role="dialog"][aria-label="视觉规范"]')!;
    expect(dialog.textContent).toContain("生成使用文字规范");
    expect(mocks.list).toHaveBeenCalledWith({ projectId: "project", scope: "project", scopeId: "project" });
    const save = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "保存新版本")!;
    await act(async () => { save.click(); });
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ projectId: "project", scope: "project", scopeId: "project", expectedRevision: 0 }));
    expect(dialog.textContent).toContain("已保存第 1 版");
    const scene = [...dialog.querySelectorAll("button")].find((button) => button.textContent === "当前场次")!;
    await act(async () => { scene.click(); });
    expect(mocks.list).toHaveBeenCalledWith({ projectId: "project", scope: "scene", scopeId: "scene" });
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
