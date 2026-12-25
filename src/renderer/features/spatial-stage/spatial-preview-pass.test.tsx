// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ShotSpatialBlockingSchema } from "@shared/types/spatial-stage";
import { SpatialStageInspector } from "./SpatialStageInspector";

it("keeps the local view choice separate from the saved export pass", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const blocking = ShotSpatialBlockingSchema.parse({ cameraStart: { position: [0, 2, 5], target: [0, 1, 0] }, cameraEnd: { position: [0, 2, 5], target: [0, 1, 0] } });
  const preview = vi.fn(), change = vi.fn(); const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(React.createElement(SpatialStageInspector, { blocking, previewRenderPass: "backdrop_composite", onChangePreviewRenderPass: preview, activeEdge: "start", selectedActorId: null, sceneName: null, spatialWorld: null, hasSceneImage: false, aspectRatio: "16:9", bindingPanel: null, onSelectActor: vi.fn(), onChangeBlocking: change, onSaveCameraBookmark: vi.fn(), onDeleteCameraBookmark: vi.fn(), onApplyCameraBookmark: vi.fn() })));
    const select = host.querySelector<HTMLSelectElement>('[data-testid="spatial-preview-pass-select"]')!;
    expect(host.textContent).toContain("预览与导出通道不同");
    await act(async () => { select.value = "depth"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(preview).toHaveBeenCalledWith("depth"); expect(change).not.toHaveBeenCalled();
    const output = host.querySelector<HTMLSelectElement>('[data-testid="spatial-render-pass-select"]')!;
    expect(output.value).toBe("clay_color");
    await act(async () => { output.value = "backdrop_composite"; output.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ renderPass: "backdrop_composite" }));
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
