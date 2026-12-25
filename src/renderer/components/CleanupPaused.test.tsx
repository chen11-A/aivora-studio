// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StudioTopbarProjectMenu } from "./StudioTopbarProjectMenu";
import { QuarantinedAssetsPanel } from "./QuarantinedAssetsPanel";

const mocks = vi.hoisted(() => ({
  preview: vi.fn(async () => ({ ok: true, candidates: [{ path: "assets/orphan.wav", kind: "asset", size: 4, sha256: "hash" }], message: "预览" })),
  list: vi.fn(async () => [{ batch: "batch", name: "recover.wav", sha256: "hash", conflicts: false }]),
  restore: vi.fn(async () => ({ restored: 1, skipped: 0 })),
}));
vi.mock("../lib/desktop-client", () => ({ getDesktopClient: () => ({ previewAssetCleanup: mocks.preview, listQuarantinedAssets: mocks.list, restoreQuarantinedAssets: mocks.restore }) }));

it("displays preview-only restrictions and disables cleanup and quarantine restore", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host); const clean = vi.fn();
  try {
    await act(async () => { root.render(<StudioTopbarProjectMenu projectId="p" hasActiveGeneration={false} onExportArchive={() => {}} onCleanAssets={clean} />); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="open-project-menu"]')!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="clean-assets-trigger"]')!.click(); });
    expect(host.textContent).toContain("清理预览（暂不可执行）");
    expect(host.querySelector<HTMLButtonElement>('[data-testid="confirm-clean-assets-btn"]')!.disabled).toBe(true);
    expect(clean).not.toHaveBeenCalled();
    await act(async () => { root.render(<QuarantinedAssetsPanel projectId="p" onClose={() => {}} />); });
    expect(host.textContent).toContain("恢复暂不可执行");
    expect([...host.querySelectorAll("button")].find((button) => button.textContent === "恢复暂不可用")!.disabled).toBe(true);
    expect(mocks.restore).not.toHaveBeenCalled();
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
