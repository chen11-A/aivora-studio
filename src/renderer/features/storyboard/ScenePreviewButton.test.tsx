// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildSpeechSnapshot } from "@shared/media-selection";
import { getDesktopClient } from "../../lib/desktop-client";
import { buildBrowserPreviewTimeline } from "../../lib/v24-preview-fallback";
import { useStudioStore } from "../../store/useStudioStore";
import { sliceScenePreview } from "./ScenePreviewButton";
import { StoryboardStage } from "./StoryboardStage";

const client = getDesktopClient();
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function fixture() {
  const workspace = structuredClone(await client.openDemoProject());
  const original = workspace.shots[0]!;
  const a = { ...original, id: "angle-a", sceneId: "bank", title: "渡口远景", visualPrompt: "船从桥下缓缓驶出。", dialogue: "船到了。", selectedSpeechTakeId: "speech-a" };
  const b = { ...a, id: "angle-b", title: "船头反打", visualPrompt: "老人收起船篙。", dialogue: "过来吧。", selectedSpeechTakeId: null };
  const c = { ...b, id: "inside", title: "船舱内", sceneId: "cabin" };
  workspace.shots = [{ ...c, id: "before" }, a, b, c, { ...b, id: "return" }].map((s, i) => ({
    ...s, orderIndex: i, durationSec: 2, trimInSec: 0, trimOutSec: 2,
    selectedImageTakeId: null, selectedVideoTakeId: null, speaker: "", speakerAssetId: null,
  }));
  workspace.takes = [{
    ...workspace.takes[0]!, id: "speech-a", kind: "speech", shotId: "angle-a", mediaPath: "test.wav",
    promptSnapshot: "", durationSec: 3, isSelected: true,
  }];
  const result = buildBrowserPreviewTimeline(new Map([[workspace.project.id, workspace]]), workspace.project.id, a.episodeId);
  if (!result.ok) throw new Error(result.message);
  return { workspace, a, b, timeline: result.timeline };
}
const modal = () => host.querySelector<HTMLElement>('[data-testid="scene-preview"]')!;
async function openScene(data: Awaited<ReturnType<typeof fixture>>) {
  await act(async () => {
    useStudioStore.setState({ workspace: data.workspace, activeEpisodeId: data.a.episodeId, activeShotId: data.b.id, activeStage: "storyboard" });
    root.render(React.createElement(StoryboardStage));
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="btn-preview-scene"]')!.click());
}

describe("本场预演", () => {
  it("限当前连续场段，保留场内叠化、配音延长和剪点，不带跨场字幕和场尾转场", async () => {
    const { workspace, b, timeline } = await fixture();
    const transition = { type: "dissolve" as const, durationSec: 0.5, overlapReductionSec: 0.5, audioCrossfadeMs: 500 };
    timeline.windows[1]!.outgoingTransition = transition;
    const second = timeline.windows[2]!;
    second.startSec -= 0.5; second.endSec -= 0.5;
    second.outgoingTransition = transition;
    timeline.cues = [{ startSec: 0, endSec: 8, text: "别场字幕" }];
    const before = structuredClone(timeline);
    const sliced = sliceScenePreview(timeline, workspace.shots, b)!;
    expect(sliced.windows.map((s) => [s.index, s.shotId, s.startSec, s.endSec, s.outgoingTransition])).toEqual([
      [0, "angle-a", 0, 3.12, transition], [1, "angle-b", 2.62, 4.62, null],
    ]);
    expect(sliced.totalDurationSec).toBe(4.62);
    expect(sliced.cues).toEqual([]);
    expect(timeline).toEqual(before);
    expect(sliceScenePreview(timeline, workspace.shots, { ...b, episodeId: "outside" })).toBeNull();
  });

  it("从分镜第二镜点入，从场首读有效配音，没画面用文字卡，没配音不补假声", async () => {
    const data = await fixture();
    const before = structuredClone(data.workspace);
    const request = vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await openScene(data);
    expect(request).toHaveBeenCalledTimes(1);
    expect(modal().textContent).toContain("1/2 · 渡口远景");
    expect(modal().textContent).toContain("文字预演 · 船从桥下缓缓驶出。");
    expect(modal().querySelector("audio")?.getAttribute("src")).toContain("test.wav");
    const slider = modal().querySelector<HTMLInputElement>('input[type="range"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "3.3");
      slider.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(modal().textContent).toContain("2/2 · 船头反打");
    expect(modal().textContent).toContain("未配独立人声");
    expect(modal().querySelector("audio")).toBeNull();
    expect(data.workspace).toEqual(before);
    expect(useStudioStore.getState().activeShotId).toBe("angle-b");
  });

  it("时间字幕单独显示，不会沿用镜头里残留的说话人", async () => {
    const data = await fixture();
    const shot = data.workspace.shots.find((s) => s.id === data.a.id)!;
    Object.assign(shot, { dialogue: "", subtitle: "十年后", speaker: "三鬼爷", selectedSpeechTakeId: null });
    const result = buildBrowserPreviewTimeline(
      new Map([[data.workspace.project.id, data.workspace]]), data.workspace.project.id, shot.episodeId,
    );
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue(result);
    await openScene(data);
    expect(modal().textContent).toContain("（无台词）");
    expect(modal().textContent).toContain("字幕：十年后");
    expect(modal().textContent).not.toContain("三鬼爷：十年后");
    expect(modal().querySelector("audio")).toBeNull();
  });

  it("改词后不播放过期配音，读取失败时可以原地重试", async () => {
    const data = await fixture();
    const ws = data.workspace;
    ws.takes[0]!.promptSnapshot = buildSpeechSnapshot("旧台词", "nova");
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValueOnce({ ok: false, message: "时间轴同步失败" })
      .mockResolvedValue(buildBrowserPreviewTimeline(new Map([[ws.project.id, ws]]), ws.project.id, data.a.episodeId));
    await openScene(data);
    expect(modal().textContent).toContain("时间轴同步失败");
    expect(modal().querySelector("audio")).toBeNull();
    await act(async () => modal().querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(modal().textContent).toContain("台词已改·待重配");
    expect(modal().querySelector("audio")).toBeNull();
  });
});
