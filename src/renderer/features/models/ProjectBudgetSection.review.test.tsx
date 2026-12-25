// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { ProjectBudgetSection } from "./ProjectBudgetSection";

it("shows zero-dollar unknowns while collapsed and ignores late responses from the previous project", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient(), ws = await client.openDemoProject(), old = useStudioStore.getState();
  const a = { ...ws, project: { ...ws.project, id: "a" } }, b = { ...ws, project: { ...ws.project, id: "b" } };
  const overview = (projectId: string, count: number) => ({ summary: { projectId, maxBudgetCents: 0, settledCents: 0, estimatedSettledCents: 0, reservedCents: 0, unknownHoldCents: 0, unknownHoldCount: count, remainingCents: null }, recoveryItems: [] });
  let resolveA!: (v: ReturnType<typeof overview>) => void;
  vi.spyOn(client, "getBudgetOverview").mockImplementation((id) => id === "a" ? new Promise((resolve) => { resolveA = resolve; }) : Promise.resolve(overview(id, 1)));
  vi.spyOn(client, "listUnknownTextLedgerReviews").mockResolvedValue([{ ledgerId: "b-record", snapshot: "s", inputSha256: "hash", providerLabel: "provider", modelId: "model", note: "", createdAt: "now", reservedCents: 0, remoteTaskId: null, active: false, unavailableReason: null }]);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => { useStudioStore.setState({ workspace: a }); root.render(<ProjectBudgetSection />); });
    await act(async () => { useStudioStore.setState({ workspace: b }); });
    expect(host.textContent).toContain("1 笔待核账记录");
    expect(host.textContent).not.toContain("b-record");
    await act(async () => resolveA(overview("a", 9)));
    expect(host.textContent).not.toContain("9 笔");
    await act(async () => [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("查看待核记录"))!.click());
    expect(host.textContent).toContain("b-record");
    await act(async () => [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("核对这一条"))!.click());
    expect(host.textContent).toContain("核对依据");
    await act(async () => useStudioStore.setState({ workspace: { ...ws, project: { ...ws.project, id: "c" } } }));
    expect(host.textContent).not.toContain("核对依据");
    expect(host.textContent).not.toContain("b-record");
  } finally { await act(async () => { root.unmount(); useStudioStore.setState(old); }); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
