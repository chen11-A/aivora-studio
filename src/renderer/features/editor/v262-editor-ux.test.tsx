// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewTimelineSnapshotKey, type EpisodePreviewTimeline, type PreviewTimelineResult } from "@shared/preview-timeline";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";
import { EditorLivePreviewOverlay } from "./EditorLivePreviewOverlay";
import { EditorSafeZoneOverlay } from "./EditorSafeZoneOverlay";
import { EditorStage } from "./EditorStage";
import { EditorSubtitlePreviewBar } from "./ShotOverlayPreview";
import { StoryboardStage } from "../storyboard/StoryboardStage";

let root: Root;
let host: HTMLDivElement;
const client = getDesktopClient();

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLElement.prototype.setPointerCapture = vi.fn();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
  vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(12);
  vi.spyOn(client, "getAudioWaveformPeaks").mockResolvedValue({ ok: false, peaks: [], durationSec: 0, message: "DOM test" });
  useEditHistoryStore.getState().clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useEditHistoryStore.getState().clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function makeEditorFixture() {
  const workspace = await client.openDemoProject();
  const ep = workspace.episodes[0]!;
  workspace.shots = workspace.shots.filter((s) => s.episodeId === ep.id).slice(0, 2);
  workspace.project.bgmAssetId = null;
  ep.bgmCues = [];
  workspace.shots.forEach((s, i) => {
    Object.assign(s, {
      title: `回归镜头${i + 1}`, durationSec: 6, trimInSec: 0, trimOutSec: 6,
      playbackRate: 1, freezeTailSec: 0, dialogue: "", subtitle: "", dialogueCues: [], selectedSpeechTakeId: null,
    });
    const visual = workspace.takes.find((t) => t.shotId === s.id)!;
    visual.kind = "video";
    visual.mediaPath = `shot-${i}.mp4`;
    s.selectedVideoTakeId = visual.id;
  });
  const timeline: EpisodePreviewTimeline = {
    projectId: workspace.project.id,
    episodeId: ep.id,
    snapshotKey: previewTimelineSnapshotKey(workspace, ep.id),
    totalDurationSec: 12,
    windows: workspace.shots.map((s, index) => ({
      shotId: s.id, index, startSec: index * 6, endSec: (index + 1) * 6, durationSec: 6,
      trimInSec: 0, trimOutSec: 6, playbackRate: 1, activePlaybackSec: 6, lastIncludedVideoTimeSec: 5.966667,
      freezeTailSec: 0, visualTakeId: s.selectedVideoTakeId, speechTakeId: null, speechOffsetSec: 0,
      spokenDurationSec: null, outgoingTransition: null,
    })),
    cues: [],
  };
  return { workspace, timeline };
}

describe("v2.6.2 QA ledger regressions (renderer: #01, #02, #04, #05, #06, #07)", () => {
  it("#01: freeze-tail badge sits top-right and SFX badge sits below it so neither overlaps top-left transition badge", async () => {
    await act(async () => {
      root.render(
        React.createElement(
          "div",
          { className: "relative w-[600px] h-[338px]" },
          React.createElement(EditorLivePreviewOverlay, {
            transition: { type: "dip_to_black", blackOpacity: 0.8 },
            lastTriggeredSfx: { kind: "whoosh", seq: 1 },
          }),
          React.createElement(EditorSafeZoneOverlay, {
            visible: false, aspectRatio: "16:9", flashOpacity: 0, inFreezeTail: true,
          }),
        ),
      );
    });
    const transitionBadge = host.querySelector('[data-testid="live-transition-badge"]')!;
    const freezeBadge = host.querySelector('[data-testid="live-freeze-tail-badge"]')!;
    const sfxBadge = host.querySelector('[data-testid="live-sfx-pulse-badge"]')!;
    expect(transitionBadge.className).toContain("left-2.5");
    expect(transitionBadge.className).toContain("top-2.5");
    expect(freezeBadge.className).toContain("right-2.5");
    expect(freezeBadge.className).toContain("top-2.5");
    expect(sfxBadge.className).toContain("right-2.5");
    expect(sfxBadge.className).toContain("top-9");
  });

  it("#07: 9:16 EditorSubtitlePreviewBar lifts subtitles above the 21% bottom danger zone while 16:9 stays at bottom-3", async () => {
    await act(async () => {
      root.render(
        React.createElement(EditorSubtitlePreviewBar, {
          text: "竖屏卡拉OK安全区字幕", style: "karaoke", aspectRatio: "9:16", offsetInShotSec: 1, shotDurationSec: 3,
        }),
      );
    });
    expect(host.querySelector('[data-testid="live-karaoke-subtitle"]')!.className).toContain("bottom-[23%]");

    await act(async () => {
      root.render(
        React.createElement(EditorSubtitlePreviewBar, {
          text: "横屏字幕", style: "white", aspectRatio: "16:9", offsetInShotSec: 1, shotDurationSec: 3,
        }),
      );
    });
    expect(host.querySelector('[data-testid="live-preview-subtitle"]')!.className).toContain("bottom-3");
  });

  it("#02 & #06: fmtTime displays 00:09.6 cleanly without float drift, and transient same-episode resync never blanks clips to 0", async () => {
    const data = await makeEditorFixture();
    let releaseSecond!: (val: PreviewTimelineResult) => void;
    vi.spyOn(client, "getEpisodePreviewTimeline")
      .mockResolvedValueOnce({ ok: true, timeline: data.timeline })
      .mockImplementationOnce(() => new Promise((resolve) => { releaseSecond = resolve; }));

    await act(async () => {
      useStudioStore.setState({ workspace: data.workspace, activeEpisodeId: data.timeline.episodeId, activeStage: "editor" });
      root.render(React.createElement(EditorStage));
    });

    // Seek to 9.6s -> must render 00:09.6 (not 00:09.5 from IEEE-754 (9.6 % 1) * 10 = 5.9999999999999964)
    const area = host.querySelector('[data-testid="timeline-playhead"]')!.parentElement!;
    await act(async () => {
      area.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "mouse", clientX: 72 + 9.6 * 48, button: 0 }));
      area.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "mouse" }));
    });
    expect(host.querySelector('[data-testid="editor-timecode"]')!.textContent).toContain("00:09.6 / 00:12.0");
    expect(host.querySelectorAll('[data-testid^="timeline-video-clip-"]')).toHaveLength(2);

    // Trigger same-episode workspace update while next preview read is pending
    const nextWs = structuredClone(data.workspace);
    nextWs.shots[0]!.trimOutSec = 5.5;
    const nextTl = structuredClone(data.timeline);
    nextTl.snapshotKey = previewTimelineSnapshotKey(nextWs, nextTl.episodeId);
    await act(async () => { useStudioStore.setState({ workspace: nextWs }); });

    // Clips MUST remain mounted (no 0-clip blank flash!), while Play stays safely gated until synced
    expect(host.querySelectorAll('[data-testid^="timeline-video-clip-"]')).toHaveLength(2);
    expect((host.querySelector('[data-testid="editor-play-toggle"]') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => { releaseSecond({ ok: true, timeline: nextTl }); });
    expect((host.querySelector('[data-testid="editor-play-toggle"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it("#04: shot_duplicate command supports full Ctrl+Z undo (deleteShot) and Ctrl+Y redo (duplicateShot)", async () => {
    const ws = await client.openDemoProject();
    const initialDuplicate = await client.duplicateShot({ projectId: ws.project.id, shotId: ws.shots[0]!.id });
    expect(initialDuplicate.ok).toBe(true);
    expect(initialDuplicate.workspace).toBeDefined();
    expect(initialDuplicate.newShotId).toBeTruthy();
    useStudioStore.setState({ workspace: initialDuplicate.workspace!, activeEpisodeId: ws.episodes[0]!.id });
    const deleteSpy = vi.spyOn(client, "deleteShot");
    const dupSpy = vi.spyOn(client, "duplicateShot");

    useEditHistoryStore.getState().recordShotDuplicate({
      projectId: ws.project.id,
      episodeId: ws.episodes[0]!.id,
      sourceShotId: ws.shots[0]!.id,
      duplicatedShotId: initialDuplicate.newShotId!,
      label: "复制镜头「镜1」",
    });
    expect(useEditHistoryStore.getState().undoStack).toHaveLength(1);

    const undone = await useEditHistoryStore.getState().undo();
    expect(undone).toBe(true);
    expect(deleteSpy).toHaveBeenCalledWith({ projectId: ws.project.id, shotId: initialDuplicate.newShotId });
    expect(useStudioStore.getState().workspace!.shots.some((shot) => shot.id === initialDuplicate.newShotId)).toBe(false);

    const redone = await useEditHistoryStore.getState().redo();
    expect(redone).toBe(true);
    expect(dupSpy).toHaveBeenCalledWith({ projectId: ws.project.id, shotId: ws.shots[0]!.id });
    const redoneId = (await dupSpy.mock.results[0]!.value).newShotId;
    expect(redoneId).toBeTruthy();
    expect(useStudioStore.getState().workspace!.shots.some((shot) => shot.id === redoneId)).toBe(true);

    // Second undo must delete the newly re-created duplicatedShotId
    await useEditHistoryStore.getState().undo();
    expect(deleteSpy).toHaveBeenLastCalledWith({ projectId: ws.project.id, shotId: redoneId });
    expect(useStudioStore.getState().workspace!.shots.some((shot) => shot.id === redoneId)).toBe(false);
  });

  it("#05: exportCurrentEpisode strips raw Electron IPC remote-method prefix if IPC ever rejects", async () => {
    const ws = await client.openDemoProject();
    useStudioStore.setState({ workspace: ws, activeEpisodeId: ws.episodes[0]!.id, exporting: false, saveState: "saved" });
    vi.spyOn(client, "exportEpisodeVideo").mockRejectedValue(
      new Error("Error invoking remote method 'aivora:media:export-episode': Error: 镜头「镜2」的素材文件不存在，请重新导入。"),
    );

    await useStudioStore.getState().exportCurrentEpisode({ exportMode: "formal" });
    const res = useStudioStore.getState().lastExportResult;
    expect(res?.ok).toBe(false);
    expect(res?.message).toBe("镜头「镜2」的素材文件不存在，请重新导入。");
    expect(res?.message).not.toContain("Error invoking remote method");
  });

  it("#08: StoryboardStage lifts subtitle overlay to bottom-14 on video takes and keeps bottom-3 on still images", async () => {
    const ws = await client.openDemoProject();
    const ep = ws.episodes[0]!;
    const shot = ws.shots.find((s) => s.episodeId === ep.id)!;
    shot.subtitle = "分镜字幕测试";
    const take = ws.takes.find((t) => t.shotId === shot.id)!;
    take.kind = "video";
    take.mediaPath = "sample-video.mp4";
    shot.selectedVideoTakeId = take.id;

    await act(async () => {
      useStudioStore.setState({ workspace: ws, activeEpisodeId: ep.id, activeShotId: shot.id, activeStage: "storyboard" });
      root.render(React.createElement(StoryboardStage));
    });
    expect(host.querySelector('[data-testid="storyboard-subtitle-overlay"]')!.className).toContain("bottom-14");

    const wsImg = structuredClone(ws);
    const imgShot = wsImg.shots.find((s) => s.id === shot.id)!;
    const imgTake = wsImg.takes.find((t) => t.id === take.id)!;
    imgTake.kind = "image";
    imgTake.mediaPath = "sample-image.png";
    imgShot.selectedVideoTakeId = null;
    imgShot.selectedImageTakeId = imgTake.id;
    await act(async () => {
      useStudioStore.setState({ workspace: wsImg, activeEpisodeId: ep.id, activeShotId: shot.id, activeStage: "storyboard" });
    });
    expect(host.querySelector('[data-testid="storyboard-subtitle-overlay"]')!.className).toContain("bottom-3");
  });
});
