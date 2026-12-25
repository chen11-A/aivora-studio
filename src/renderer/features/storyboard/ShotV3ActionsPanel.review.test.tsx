// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { ShotV3ActionsPanel } from "./ShotV3ActionsPanel";

afterEach(() => { useStudioStore.setState({ workspace: null }); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.innerHTML = ""; });

it("opens source playback at the selected in-point and stops at the out-point", async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  const workspace = structuredClone(await getDesktopClient().openDemoProject());
  const shot = workspace.shots[0]!;
  shot.durationSec = 6; shot.trimInSec = 3; shot.trimOutSec = 6; shot.selectedVideoTakeId = "review-video";
  workspace.takes.push({ ...workspace.takes[0]!, id: "review-video", shotId: shot.id, kind: "video", mediaPath: "assets/review.mp4", durationSec: 6, isSelected: true });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(React.createElement(ShotV3ActionsPanel, { workspace, shot })));
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("原速复核裁后源片"));
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(host.textContent).toContain("最终混音请在成片中复核");
    const video = host.querySelector("video")!;
    await act(async () => video.dispatchEvent(new Event("loadedmetadata", { bubbles: true })));
    expect(video.currentTime).toBe(3);
    video.currentTime = 6;
    await act(async () => video.dispatchEvent(new Event("timeupdate", { bubbles: true })));
    expect(pause).toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("labels sampled source times as planned, with actual frame mapping unverified", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient();
  const workspace = structuredClone(await client.openDemoProject());
  const shot = workspace.shots[0]!;
  vi.spyOn(client, "inspectShotVisuals").mockResolvedValue({ ok: true, message: "抽样完成", noteText: "未逐帧检查", sampleTimesSec: [3.17, 3.5] });
  useStudioStore.setState({ workspace });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(React.createElement(ShotV3ActionsPanel, { workspace, shot })));
    const button = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("本地视觉初筛"));
    await act(async () => button!.click());
    expect(host.textContent).toContain("计划抽样源时间：3.17秒、3.50秒");
    expect(host.textContent).toContain("实际帧号及成片映射待核验");
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("shows the source, exact prompt and remote cost before explicitly sending review frames", async () => {
  vi.stubGlobal("React", React); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = getDesktopClient(), workspace = structuredClone(await client.openDemoProject()), shot = workspace.shots[0]!;
  const preview = { approvalId: "visual-approval", kind: "visual" as const, provider: "测试", modelId: "vision", endpoint: "https://example.test/chat/completions", content: "实际视觉检查提示词", media: "上传裁后 9 帧拼图；不上传音频。", quotedCents: 2, costNote: "图片费用未知", expiresAt: Date.now() + 60000 };
  const prepare = vi.spyOn(client, "prepareAuxiliaryAction").mockResolvedValue({ ok: true, preview });
  const inspect = vi.spyOn(client, "inspectShotVisuals").mockResolvedValue({ ok: true, message: "模拟结果", noteText: "需要人工复核" });
  useStudioStore.setState({ workspace });
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(React.createElement(ShotV3ActionsPanel, { workspace, shot })));
    const button = (text: string) => [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(text))!;
    await act(async () => button("联网视觉审片").click());
    expect(prepare).toHaveBeenCalledWith({ kind: "visual", projectId: workspace.project.id, shotId: shot.id });
    expect(inspect).not.toHaveBeenCalled();
    expect(host.textContent).toContain("实际视觉检查提示词");
    expect(host.textContent).toContain("当前选中首帧");
    expect(host.textContent).toContain("不会直接发送 3D 场景或轨迹");
    expect(host.textContent).toContain("图片费用未知");
    const changedShot = { ...shot, visualPrompt: `${shot.visualPrompt}已改` };
    await act(async () => root.render(React.createElement(ShotV3ActionsPanel, { workspace: { ...workspace, shots: workspace.shots.map((item) => item.id === shot.id ? changedShot : item) }, shot: changedShot })));
    expect(button("确认发送").disabled).toBe(true);
    expect(inspect).not.toHaveBeenCalled();
    await act(async () => root.render(React.createElement(ShotV3ActionsPanel, { workspace, shot })));
    await act(async () => button("确认发送").click());
    expect(inspect).toHaveBeenCalledWith(expect.objectContaining({ approvalId: "visual-approval" }));
  } finally { await act(async () => root.unmount()); host.remove(); }
});
