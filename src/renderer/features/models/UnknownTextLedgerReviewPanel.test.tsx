// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { UnknownTextLedgerReviewPanel } from "./UnknownTextLedgerReviewPanel";

it("requires an explicit per-record amount, evidence and confirmations before review", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient();
  const row = { ledgerId: "ledger-1", snapshot: "snapshot-1", inputSha256: "digest-1", providerLabel: "offline", modelId: "text", note: "费用未知", createdAt: "2026-01-01", reservedCents: 10, remoteTaskId: null, active: false, unavailableReason: null };
  vi.spyOn(client, "listUnknownTextLedgerReviews").mockResolvedValueOnce([row]).mockResolvedValue([]);
  const review = vi.spyOn(client, "confirmUnknownTextLedgerReview").mockResolvedValue();
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(<UnknownTextLedgerReviewPanel projectId="p" onReviewed={() => undefined} />));
    const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
    await act(async () => button("核对这一条").click());
    expect(review).not.toHaveBeenCalled();
    expect(button("确认声明").disabled).toBe(true);
    const fields = host.querySelectorAll('input:not([type="checkbox"])');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(fields[0], "0.37"); fields[0]!.dispatchEvent(new Event("input", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(fields[1], "供应商账单"); fields[1]!.dispatchEvent(new Event("input", { bubbles: true }));
      host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((box) => box.click());
    });
    await act(async () => button("确认声明").click());
    expect(review).toHaveBeenCalledOnce();
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ ledgerId: "ledger-1", snapshot: "snapshot-1", declaredCents: 37, providerReviewed: true, amountDeclared: true, understandsRetryRisk: true }));
    expect(host.textContent).toContain("不会自动重发");
    expect(host.textContent).toContain("用户声明");
  } finally { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
