// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StudioTopbarProjectMenu } from "./StudioTopbarProjectMenu";

const candidate = { path: "assets/orphan.png", kind: "asset" as const, size: 5, sha256: "digest" };
const preview = vi.hoisted(() => vi.fn());
vi.mock("../lib/desktop-client", () => ({ getDesktopClient: () => ({ previewAssetCleanup: preview }) }));

it("previews the exact cleanup snapshot before confirmation", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  preview.mockResolvedValue({ ok: true, candidates: [candidate], message: "请核对" });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const onClean = vi.fn();
  try {
    await act(async () => { root.render(<StudioTopbarProjectMenu projectId="project" hasActiveGeneration={false} onExportArchive={() => {}} onCleanAssets={onClean} />); });
    await act(async () => { (host.querySelector('[data-testid="open-project-menu"]') as HTMLButtonElement).click(); });
    await act(async () => { (host.querySelector('[data-testid="clean-assets-trigger"]') as HTMLButtonElement).click(); });
    expect(host.querySelector('[data-testid="clean-assets-preview"]')?.textContent).toContain("assets/orphan.png");
    expect(onClean).not.toHaveBeenCalled();
    await act(async () => { (host.querySelector('[data-testid="confirm-clean-assets-btn"]') as HTMLButtonElement).click(); });
    expect(onClean).toHaveBeenCalledWith([candidate]);
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
