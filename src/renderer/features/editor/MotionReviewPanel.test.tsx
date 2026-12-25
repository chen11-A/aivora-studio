// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { MotionReviewPanel } from "./MotionReviewPanel";

it("blocks unauthorized post motion on video take, authorizes via UI, and invalidates when take changes", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  const client = getDesktopClient();
  const baseWs = await client.openDemoProject();
  const baseShot = baseWs.shots[0]!;
  const videoTake1 = {
    id: "tk_vid_ui_1",
    shotId: baseShot.id,
    kind: "video" as const,
    versionNumber: 1,
    mediaPath: "assets/clip_v1.mp4",
    mediaSha256: "sha_clip_v1",
    promptSnapshot: "",
    providerInfo: "seedance",
    isSelected: true,
    durationSec: 4,
    createdAt: new Date().toISOString(),
  };
  const videoTake2 = {
    ...videoTake1,
    id: "tk_vid_ui_2",
    versionNumber: 2,
    mediaPath: "assets/clip_v2.mp4",
    mediaSha256: "sha_clip_v2",
  };
  const shotWithVid1 = {
    ...baseShot,
    cameraMove: "缓推" as const,
    selectedVideoTakeId: videoTake1.id,
  };
  const ws1 = {
    ...baseWs,
    shots: [shotWithVid1, ...baseWs.shots.slice(1)],
    takes: [...baseWs.takes, videoTake1, videoTake2],
  };
  useStudioStore.setState({ workspace: ws1 });

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(React.createElement(MotionReviewPanel, { projectId: ws1.project.id, shot: shotWithVid1 }));
      await new Promise((r) => setTimeout(r, 25));
    });

    // Initially video + 缓推 without review -> 待看片复核
    expect(host.querySelector('[data-testid="motion-review-status-badge"]')?.textContent).toBe("待看片复核");
    expect(host.querySelector('[data-testid="motion-review-decision-box"]')?.textContent).toContain("未经运动复核");

    // Save review as source_video_motion WITHOUT approval -> 未授权拦截
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="save-motion-review-btn"]')!.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(host.querySelector('[data-testid="motion-review-status-badge"]')?.textContent).toBe("未授权拦截");

    // Check explicit overlay approval and save -> 已复核授权
    await act(async () => {
      host.querySelector<HTMLInputElement>('[data-testid="motion-overlay-approved-checkbox"]')!.click();
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="save-motion-review-btn"]')!.click();
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(host.querySelector('[data-testid="motion-review-status-badge"]')?.textContent).toBe("已复核授权");

    // Switch selectedVideoTakeId to videoTake2 -> review invalidates -> 复核已失效
    const shotWithVid2 = { ...shotWithVid1, selectedVideoTakeId: videoTake2.id };
    const ws2 = { ...ws1, shots: [shotWithVid2, ...ws1.shots.slice(1)] };
    await act(async () => {
      useStudioStore.setState({ workspace: ws2 });
      root.render(React.createElement(MotionReviewPanel, { projectId: ws2.project.id, shot: shotWithVid2 }));
      await new Promise((r) => setTimeout(r, 25));
    });
    expect(host.querySelector('[data-testid="motion-review-status-badge"]')?.textContent).toBe("复核已失效");
    expect(host.querySelector('[data-testid="motion-review-decision-box"]')?.textContent).toContain("已更换");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useStudioStore.setState({ workspace: null });
    vi.unstubAllGlobals();
  }
});
