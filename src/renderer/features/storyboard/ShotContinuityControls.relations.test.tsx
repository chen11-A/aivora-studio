// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ShotSpatialBlockingSchema } from "@shared/types/spatial-stage";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { ShotContinuityControls } from "./ShotContinuityControls";

it("edits shot relations and intentional exceptions in ShotContinuityControls and explains warnings vs exceptions", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const client = getDesktopClient();
  const workspace = await client.openDemoProject();
  const shot1 = workspace.shots[0]!;
  const shot2 = workspace.shots[1]!;
  const camera = { position: [0, 1, 4], target: [0, 1, 0] };
  const blocking = (x: number) => ShotSpatialBlockingSchema.parse({
    cameraStart: camera, cameraEnd: camera,
    actors: [{ assetId: "actor", label: "主角", startPos: [x, 0, 0], endPos: [x, 0, 0] }],
  });
  shot2.sceneId = shot1.sceneId;
  shot1.spatialBlocking = blocking(0);
  shot2.spatialBlocking = blocking(6);
  useStudioStore.setState({ workspace });

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(React.createElement(ShotContinuityControls, { currentShot: shot2, shotIndex: 1 }));
      await new Promise((r) => setTimeout(r, 20));
    });

    // Expand continuity controls
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="toggle-continuity-controls"]')!;
    await act(async () => {
      toggle.click();
    });

    // Open relation form and save a time_jump relation WITHOUT timeJumpLabel -> should show warning!
    const addBtn = host.querySelector<HTMLButtonElement>('[data-testid="btn-add-shot-relation"]')!;
    await act(async () => {
      addBtn.click();
    });
    const typeSelect = host.querySelector<HTMLSelectElement>('[data-testid="shot-relation-type-select"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(typeSelect, "time_jump");
      typeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const saveBtn = host.querySelector<HTMLButtonElement>('[data-testid="shot-relation-save-btn"]')!;
    await act(async () => {
      saveBtn.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    const warningEl = host.querySelector('[data-testid="shot-relation-check-warning"]');
    expect(warningEl?.textContent).toContain("未明确标记时间变化");

    // An exception records the intention but cannot supply a missing time label.
    const editBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "编辑")!;
    await act(async () => {
      editBtn.click();
    });
    const excBox = host.querySelector<HTMLInputElement>('[data-testid="shot-relation-exception-checkbox"]')!;
    await act(async () => {
      excBox.click();
    });
    const reasonInput = host.querySelector<HTMLInputElement>('[data-testid="shot-relation-exception-reason-input"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(reasonInput, "刻意模糊时间线制造梦境感");
      reasonInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="shot-relation-save-btn"]')!.click();
      await new Promise((r) => setTimeout(r, 30));
    });

    expect(host.textContent).toContain("例外记录 · 刻意模糊时间线制造梦境感");
    expect(host.querySelector('[data-testid="shot-relation-check-warning"]')?.textContent).toContain("未明确标记时间变化");
    expect(host.querySelector('[data-testid="shot-relation-check-exception"]')).toBeNull();

    // The same reason may cover an explicit, version-bound position jump only.
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "编辑")!.click());
    const updatedType = host.querySelector<HTMLSelectElement>('[data-testid="shot-relation-type-select"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(updatedType, "continuous_action");
      updatedType.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="shot-relation-save-btn"]')!.click());
    const excEl = host.querySelector('[data-testid="shot-relation-check-exception"]');
    expect(excEl?.textContent).toContain("沙盘站位跳变");
    expect(excEl?.textContent).toContain("刻意模糊时间线制造梦境感");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useStudioStore.setState({ workspace: null });
    vi.unstubAllGlobals();
  }
});
