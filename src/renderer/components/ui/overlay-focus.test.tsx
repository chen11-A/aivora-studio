// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ModalShell } from "./OverlayShell";

it("弹窗 Tab 与 Shift+Tab 在当前弹窗内循环", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => { root.render(<><button id="background">背景</button><ModalShell open onClose={() => undefined} ariaLabel="测试"><button>首项</button><button>末项</button></ModalShell></>); });
    expect(host.querySelector<HTMLElement>("#background")!.inert).toBe(true);
    const buttons = host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button');
    buttons[1]!.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(buttons[0]);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(buttons[1]);
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
