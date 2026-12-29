// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { CandidateRetimingDialog } from "./CandidateRetimingDialog";

it("requires an explicit matching speed before confirming the candidate and preserved audio", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const ws = await getDesktopClient().openDemoProject();
  const shot = { ...ws.shots[0]!, durationSec: 4, trimInSec: 0, trimOutSec: 4, playbackRate: 1, freezeTailSec: 0 };
  const take = { ...ws.takes[0]!, durationSec: 3 };
  const confirm = vi.fn(), host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<CandidateRetimingDialog shot={shot} take={take} onClose={() => {}} onConfirm={confirm} />));
    const button = host.querySelector<HTMLButtonElement>('[data-testid="confirm-candidate-retiming"]')!;
    expect(button.disabled).toBe(true);
    const rate = host.querySelector<HTMLInputElement>('[aria-label="候选速度"]')!;
    await act(async () => { const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!; setter.call(rate, "0.75"); rate.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(confirm).toHaveBeenCalledWith({ trimInSec: 0, trimOutSec: 3, playbackRate: 0.75 });
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
