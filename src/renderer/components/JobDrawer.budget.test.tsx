// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { JobSchema } from "../../shared/types/domain";
import { getDesktopClient } from "../lib/desktop-client";
import { useAiGenerationStore } from "../store/useAiGenerationStore";
import { useStudioStore } from "../store/useStudioStore";
import { JobDrawer } from "./JobDrawer";

it("updates a completed video's estimate without requiring a manual refresh or a new job", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const client = getDesktopClient();
  const ws = await client.openDemoProject();
  const projectId = ws.project.id;
  const initial = await client.getBudgetOverview(projectId);
  const done = { ...initial, summary: { ...initial.summary, estimatedSettledCents: 7 } };
  const getOverview = vi.spyOn(client, "getBudgetOverview").mockResolvedValueOnce(initial).mockResolvedValue(done);
  const job = JobSchema.parse({ id: "job", projectId, kind: "video", status: "running",
    idempotencyKey: "once", inputSha256: "draft", createdAt: "now", updatedAt: "now" });
  try {
    useStudioStore.setState({ workspace: ws });
    useAiGenerationStore.setState({ jobDrawerOpen: true, jobs: [job] });
    await act(async () => root.render(<JobDrawer />));
    expect(document.body.textContent).toContain("暂估 $0.00");
    await act(async () => {
      useAiGenerationStore.setState({ jobs: [{ ...job, status: "succeeded" }] });
    });
    expect(getOverview).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).toContain("暂估 $0.07");
    expect(document.body.textContent).toContain("已完成");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useStudioStore.setState({ workspace: null });
    useAiGenerationStore.setState({ jobDrawerOpen: false, jobs: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
