// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computeVisualReviewInputDigest } from "@shared/visual-review-digest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { ShotV3ActionsPanel } from "./ShotV3ActionsPanel";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("R41 ShotV3ActionsPanel trimmed playback, auxiliary approval & stale review indicator", () => {
  it("clamps 1x source review playback strictly to [trimInSec, trimOutSec]", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    const client = getDesktopClient();
    const workspace = structuredClone(await client.openDemoProject());
    const shot = workspace.shots[0]!;
    shot.durationSec = 6;
    shot.trimInSec = 3;
    shot.trimOutSec = 6;
    shot.selectedVideoTakeId = "review-video";
    workspace.takes.push({
      ...workspace.takes[0]!,
      id: "review-video",
      shotId: shot.id,
      kind: "video",
      mediaPath: "assets/review.mp4",
      durationSec: 6,
      isSelected: true,
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        useStudioStore.setState({ workspace });
        root.render(React.createElement(ShotV3ActionsPanel, { workspace, shot }));
      });
      const button = [...host.querySelectorAll("button")].find((item) =>
        item.textContent?.includes("原速复核裁后源片"),
      )!;
      await act(async () => button.click());
      expect(host.textContent).toContain("最终混音请在成片中复核");
      const video = host.querySelector("video")!;
      await act(async () => video.dispatchEvent(new Event("loadedmetadata", { bubbles: true })));
      expect(video.currentTime).toBe(3);
      video.currentTime = 6;
      await act(async () => video.dispatchEvent(new Event("timeupdate", { bubbles: true })));
      expect(pause).toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("labels planned sample times and marks persisted visual review as 已过期 when trim or prompt changes", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const client = getDesktopClient();
    const workspace = structuredClone(await client.openDemoProject());
    const shot = workspace.shots[0]!;
    const initialDigest = computeVisualReviewInputDigest(workspace, shot.id, null);

    vi.spyOn(client, "getShotVisualReview").mockResolvedValue({
      ok: true,
      record: null,
      currentDigest: initialDigest,
      isStale: false,
      staleReason: null,
    });
    vi.spyOn(client, "inspectShotVisuals").mockResolvedValue({
      ok: true,
      localOnly: true,
      inputDigest: initialDigest,
      message: "抽样完成",
      noteText: "未逐帧检查",
      sampleTimesSec: [3.17, 3.5],
      issues: [],
      score: null,
    } as Awaited<ReturnType<typeof client.inspectShotVisualsV33>>);

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        useStudioStore.setState({ workspace, modelCenter: null });
        root.render(React.createElement(ShotV3ActionsPanel, { workspace, shot }));
      });
      const button = [...host.querySelectorAll("button")].find((item) =>
        item.textContent?.includes("本地视觉初筛"),
      )!;
      await act(async () => button.click());
      expect(host.textContent).toContain("计划抽样源时间：3.17秒、3.50秒");
      expect(host.textContent).toContain("实际帧号及成片映射待核验");
      expect(host.querySelector('[data-testid="shot-visual-review-stale"]')).toBeNull();

      // Now edit trimOutSec -> persisted/session visual review MUST immediately display "已过期"!
      const trimmedShot = { ...shot, trimOutSec: Math.max(0.5, shot.durationSec - 0.5) };
      const trimmedWorkspace = {
        ...workspace,
        shots: workspace.shots.map((item) => (item.id === shot.id ? trimmedShot : item)),
      };
      await act(async () => {
        useStudioStore.setState({ workspace: trimmedWorkspace, modelCenter: null });
        root.render(
          React.createElement(ShotV3ActionsPanel, {
            workspace: trimmedWorkspace,
            shot: trimmedShot,
          }),
        );
      });
      const staleBanner = host.querySelector('[data-testid="shot-visual-review-stale"]');
      expect(staleBanner).not.toBeNull();
      expect(staleBanner!.textContent).toContain("已过期");
      expect(host.textContent).toContain("未逐帧检查");

      const nextShot = workspace.shots.find(item => item.id !== shot.id)!;
      await act(async () => {
        root.render(<ShotV3ActionsPanel workspace={trimmedWorkspace} shot={nextShot} />);
      });
      expect(host.textContent).not.toContain("未逐帧检查");
      expect(client.inspectShotVisuals).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("shows remote visual approval preview, blocks stale confirmation, and sends only with explicit approvalId", async () => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const client = getDesktopClient();
    const workspace = structuredClone(await client.openDemoProject());
    const shot = workspace.shots[0]!;
    const preview = {
      approvalId: "visual-approval",
      kind: "visual" as const,
      provider: "测试",
      modelId: "vision",
      endpoint: "https://example.test/chat/completions",
      content: "实际视觉检查提示词",
      media: "上传裁后 9 帧拼图；不上传音频。",
      quotedCents: 2,
      costNote: "图片费用未知",
      expiresAt: Date.now() + 60_000,
    };
    const prepare = vi
      .spyOn(client, "prepareAuxiliaryAction")
      .mockResolvedValue({ ok: true, preview });
    const inspect = vi
      .spyOn(client, "inspectShotVisualsV33")
      .mockResolvedValue({ ok: true, message: "模拟结果", noteText: "需要人工复核" });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        useStudioStore.setState({ workspace });
        root.render(React.createElement(ShotV3ActionsPanel, { workspace, shot }));
      });
      const button = (text: string) =>
        [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(text))!;

      await act(async () => button("联网视觉审片").click());
      expect(prepare).toHaveBeenCalledWith({
        kind: "visual",
        observationOnly: true,
        projectId: workspace.project.id,
        shotId: shot.id,
      });
      expect(inspect).not.toHaveBeenCalled();
      expect(host.textContent).toContain("实际视觉检查提示词");
      expect(host.textContent).toContain("当前选中首帧");
      expect(host.textContent).toContain("不会直接发送 3D 场景或轨迹");
      expect(host.textContent).toContain("图片费用未知");

      // Editing shot disables confirm button
      const changedShot = { ...shot, visualPrompt: `${shot.visualPrompt}已改` };
      await act(async () => {
        root.render(
          React.createElement(ShotV3ActionsPanel, {
            workspace: {
              ...workspace,
              shots: workspace.shots.map((item) => (item.id === shot.id ? changedShot : item)),
            },
            shot: changedShot,
          }),
        );
      });
      expect(button("确认发送").disabled).toBe(true);
      expect(inspect).not.toHaveBeenCalled();

      // Restoring shot allows explicit confirmation with approvalId
      await act(async () => {
        root.render(React.createElement(ShotV3ActionsPanel, { workspace, shot }));
      });
      await act(async () => button("确认发送").click());
      expect(inspect).toHaveBeenCalledWith(
        expect.objectContaining({ approvalId: "visual-approval", observationOnly: true }),
      );
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
