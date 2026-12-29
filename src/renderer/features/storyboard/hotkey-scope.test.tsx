// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Shot, Take } from "@shared/types/domain";
import { useStoryboardHotkeys } from "./useStoryboardHotkeys";

it("数字键仅在候选区移动焦点，不会直接采用版本", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const adopt = vi.fn(), toggle = vi.fn();
  const shot = { id: "s" } as Shot, take = { id: "t", kind: "image" } as Take;
  function Fixture() {
    useStoryboardHotkeys({ epShots: [shot], currentShot: shot, shotTakes: [take], onSelectShot: vi.fn(), onSelectTake: adopt, onTogglePlay: toggle });
    return <><button id="outside">任务</button><div data-take-keyboard-region tabIndex={0}><button data-take-keyboard-item>候选一</button></div></>;
  }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<Fixture />); });
    const outside = host.querySelector<HTMLButtonElement>("#outside")!;
    outside.focus(); outside.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
    outside.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    expect(adopt).not.toHaveBeenCalled(); expect(toggle).not.toHaveBeenCalled();
    const region = host.querySelector<HTMLElement>("[data-take-keyboard-region]")!;
    region.focus(); region.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
    expect(document.activeElement).toBe(host.querySelector("[data-take-keyboard-item]"));
    expect(adopt).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
