// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import SpatialStageModal from "./SpatialStageModal";

it("shows simplified preview disclaimer, binds local scene in-place, toggles aspect on same camera, and edits R52 scene spatial profile", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const client = getDesktopClient();
  const baseWs = await client.openDemoProject();
  // Create a fresh shot with NO associated scene asset so we exercise in-place binding
  const unlinkedScene = { ...baseWs.scenes[0]!, locationAssetId: null };
  const shot = { ...baseWs.shots[0]!, characterAssetIds: [] };
  const workspace = {
    ...baseWs,
    scenes: [unlinkedScene, ...baseWs.scenes.slice(1)],
    shots: [shot, ...baseWs.shots.slice(1)],
  };
  useStudioStore.setState({ workspace });

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(
        React.createElement(SpatialStageModal, {
          open: true,
          onClose: () => undefined,
          workspace,
          currentShot: shot,
          prevShot: null,
        }),
      );
      await new Promise((r) => setTimeout(r, 30));
    });

    // 1. Explicit simplified point-cloud / depth preview disclaimer
    const disclaimer = document.body.querySelector('[data-testid="spatial-preview-disclaimer"]');
    expect(disclaimer?.textContent).toContain("简化点云/深度预览，不代表生成画面遵循");

    // 2. Unlinked scene offers in-place local scene creation/selection modal
    const bindBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="spatial-bind-scene-btn"]');
    expect(bindBtn).toBeTruthy();
    await act(async () => {
      bindBtn!.click();
    });
    expect(document.body.querySelector('[data-testid="spatial-scene-binding"]')).toBeTruthy();
    // Close scene binding modal
    const cancelBind = [...document.body.querySelectorAll('[data-testid="spatial-scene-binding"] button')].find(
      (b) => b.textContent === "取消",
    ) as HTMLButtonElement | undefined;
    await act(async () => {
      cancelBind?.click();
    });

    // 3. Landscape / portrait same-camera preview switcher
    const toggle916 = document.body.querySelector<HTMLButtonElement>('[data-testid="spatial-aspect-toggle-9-16"]')!;
    expect(toggle916).toBeTruthy();
    await act(async () => {
      toggle916.click();
    });
    expect(document.body.querySelector('[data-testid="spatial-aspect-mismatch-note"]')?.textContent).toContain("9:16");

    // 4. Switch to R52 Scene Spatial Profile tab, add door, choose evidence, save
    const profileTab = document.body.querySelector<HTMLButtonElement>('[data-testid="spatial-sidebar-tab-profile"]')!;
    await act(async () => {
      profileTab.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(document.body.querySelector('[data-testid="scene-spatial-profile-panel"]')).toBeTruthy();
    // Default unknown evidence MUST show 需人工复核
    expect(document.body.querySelector('[data-testid="scene-spatial-review-status"]')?.textContent).toContain("需人工复核");

    const addDoorBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="scene-profile-add-door-btn"]')!;
    await act(async () => {
      addDoorBtn.click();
    });
    const evidenceSel = document.body.querySelector<HTMLSelectElement>('[data-testid="scene-profile-evidence-select"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(evidenceSel, "depth_preview");
      evidenceSel.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const saveProfileBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="scene-spatial-profile-save-btn"]')!;
    await act(async () => {
      saveProfileBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });
    // depth_preview still keeps 需人工复核 rather than passing
    expect(document.body.querySelector('[data-testid="scene-spatial-review-status"]')?.textContent).toContain("需人工复核");
    const saved = await client.v33SpatialGetSceneProfile({ projectId: workspace.project.id, sceneId: shot.sceneId });
    expect(saved?.evidenceKind).toBe("depth_preview");
    expect(saved?.doors).toHaveLength(1);
    expect(saved?.version).toBe(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useStudioStore.setState({ workspace: null });
    vi.unstubAllGlobals();
  }
});
