// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { auditEpisodeSeamsContinuity } from "@shared/seam-continuity-audit";
import { getDesktopClient } from "../../lib/desktop-client";
import { AdoptedSeamReview } from "./AdoptedSeamReview";

vi.mock("../../store/useStudioStore", () => ({ flushPendingSaves: async () => true }));

it("未核实的普通试片可播但不能确认，看片后更换试片也不可继承确认", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    const client = getDesktopClient();
    const workspace = await client.openDemoProject();
    const episodeId = workspace.episodes[0]!.id;
    const audit = { ...auditEpisodeSeamsContinuity(workspace, episodeId).seams[0]!,
      evidence: { digest: "selected", label: "采用的两镜" } };
    vi.spyOn(client, "previewShotSeam")
      .mockResolvedValueOnce({ ok: true, mediaPath: "preview.mp4", message: "普通预览，不能确认通过。" })
      .mockResolvedValueOnce({ ok: true, mediaPath: "pair.mp4", message: "试片", reviewDigest: "selected" })
      .mockResolvedValueOnce({ ok: true, mediaPath: "new.mp4", message: "重建", reviewDigest: "selected" });
    const review = vi.fn();
    await act(async () => root.render(<AdoptedSeamReview projectId={workspace.project.id}
      episodeId={episodeId} audit={audit} onReview={review} />));
    const preview = () => host.querySelector<HTMLButtonElement>('[data-testid="btn-preview-seam"]')!;
    const confirmButton = () => host.querySelector<HTMLButtonElement>('[data-testid="btn-seam-mark-verified"]');
    await act(async () => preview().click());
    expect(host.querySelector("video")).toBeTruthy();
    expect(host.textContent).toContain("普通预览");
    expect(confirmButton()).toBeNull();
    await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "关闭接缝试片")!.click());
    await act(async () => preview().click());
    const video = host.querySelector("video")!;
    Object.defineProperty(video, "played", { value: { length: 1, start: () => 0, end: () => 4 } });
    Object.defineProperty(video, "duration", { value: 4 });
    await act(async () => { video.dispatchEvent(new Event("ended")); });
    for (const check of Array.from(host.querySelectorAll("input"))) await act(async () => check.click());
    expect(confirmButton()!.disabled).toBe(false);
    await act(async () => confirmButton()!.click());
    expect(review).not.toHaveBeenCalled();
    expect(host.textContent).toContain("请重新看片");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
