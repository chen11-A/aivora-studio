// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DirectorInterruptedPanel } from "./DirectorInterruptedPanel";

const mocks = vi.hoisted(() => ({ list: vi.fn(), resolve: vi.fn(async () => undefined) }));
vi.mock("../../lib/desktop-client", () => ({ getDesktopClient: () => ({ listInterruptedDirectorScenes: mocks.list, resolveInterruptedDirectorScene: mocks.resolve }) }));

it("shows request and ledger uncertainty and requires all three confirmations before resolving", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const row = { inputDigest: "digest", sceneLabel: "第二场", modelLabel: "模型", createdAt: "now", ledgerId: "ledger", ledgerStatus: "settled_estimated", dispatched: true, reservedCents: 0, quotedCents: 8, settledCents: null, declaredCents: null, ledgerSnapshot: "snapshot", active: false };
  mocks.list.mockResolvedValueOnce([row]).mockResolvedValue([]);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => { root.render(<DirectorInterruptedPanel projectId="p" episodeId="e" directorLoading={false} />); });
    expect(host.textContent).toContain("第二场"); expect(host.textContent).toContain("settled_estimated");
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent === "解除此条待核标记")!; const boxes = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(button.disabled).toBe(true); expect(boxes).toHaveLength(3);
    await act(async () => { const select = host.querySelector("select")!; select.value = "no_charge"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { boxes[0]!.click(); boxes[1]!.click(); }); expect(button.disabled).toBe(true);
    await act(async () => { boxes[2]!.click(); }); expect(button.disabled).toBe(false);
    await act(async () => { button.click(); });
    expect(mocks.resolve).toHaveBeenCalledWith({ projectId: "p", episodeId: "e", inputDigest: "digest", expectedCreatedAt: "now", providerReviewed: true, confirmedNoCharge: true, confirmedAdditionalCharge: false, chargeOutcome: "no_charge", expectedLedgerSnapshot: "snapshot", understandsRetryRisk: true });
    expect(host.textContent).toContain("原账本及核对记录没有改变");
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it.each(["paid", "unknown"] as const)("requires a separate repeat-charge consent for %s", async (outcome) => {
  vi.clearAllMocks(); vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const row = { inputDigest: "next", sceneLabel: "第三场", modelLabel: "模型", createdAt: "later", ledgerId: outcome === "paid" ? "ledger2" : null, ledgerStatus: outcome === "paid" ? "settled_estimated" : null, dispatched: outcome === "paid" ? true : null, reservedCents: outcome === "paid" ? 0 : null, quotedCents: outcome === "paid" ? 37 : null, settledCents: null, declaredCents: outcome === "paid" ? 37 : null, ledgerSnapshot: outcome === "paid" ? "snap2" : null, active: false };
  mocks.list.mockResolvedValueOnce([row]).mockResolvedValue([]);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => { root.render(<DirectorInterruptedPanel projectId="p" episodeId="e" directorLoading={false} />); });
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent === "解除此条待核标记")!;
    await act(async () => { const select = host.querySelector("select")!; select.value = outcome; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(host.textContent).toContain("明确同意重新生成可能再次收费");
    const boxes = host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    await act(async () => { boxes[0]!.click(); boxes[2]!.click(); }); expect(button.disabled).toBe(true);
    await act(async () => { boxes[1]!.click(); });
    await act(async () => { button.click(); });
    expect(mocks.resolve).toHaveBeenCalledWith(expect.objectContaining({ chargeOutcome: outcome, confirmedNoCharge: false, confirmedAdditionalCharge: true, expectedLedgerSnapshot: row.ledgerSnapshot }));
  } finally { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
