// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { QuarantinedAssetsPanel } from "./QuarantinedAssetsPanel";

const api = vi.hoisted(() => ({
  listQuarantinedAssets: vi.fn(async () => [{ batch: "batch", name: "old.wav", sha256: "digest", conflicts: true }]),
  restoreQuarantinedAssets: vi.fn(async () => ({ restored: 0, skipped: 1 })),
}));
vi.mock("../lib/desktop-client", () => ({ getDesktopClient: () => api }));

it("shows the preview and submits exactly that snapshot for recovery", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<QuarantinedAssetsPanel projectId="project" onClose={() => {}} />); });
    expect(host.textContent).toContain("old.wav");
    expect(host.textContent).toContain("同名冲突");
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent === "恢复列表中的文件")!;
    await act(async () => { button.click(); });
    expect(api.restoreQuarantinedAssets).toHaveBeenCalledWith("project", [{ batch: "batch", name: "old.wav", sha256: "digest", conflicts: true }]);
    expect(host.textContent).toContain("跳过 1 项");
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
