// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { episodeSubtitleFixedDigest } from "@shared/episode-subtitle-track";
import { previewTimelineSnapshotKey, type EpisodePreviewTimeline } from "@shared/preview-timeline";
import { getDesktopClient } from "../../lib/desktop-client";
import { useEditHistoryStore } from "../../store/useEditHistoryStore";
import { useStudioStore } from "../../store/useStudioStore";
import { computeLiveCinematicPreview } from "./EditorSafeZoneOverlay";
import { EditorStage } from "./EditorStage";
import {
  computeCursorCenteredZoom,
  computeRollTrimPatch,
  computeSlipTrimPatch,
  formatSmpteTimecode,
} from "./timeline-math";
import { clearFilmstripMemoryCache } from "./TimelineRulerAndFilmstrip";
import type { TimelineSegment } from "./useTimelinePlayback";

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
  vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(10);
  vi.spyOn(client, "getAudioWaveformPeaks").mockResolvedValue({
    ok: false,
    peaks: [],
    durationSec: 0,
    message: "DOM test",
  });
  clearFilmstripMemoryCache();
  useEditHistoryStore.getState().clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  clearFilmstripMemoryCache();
  useEditHistoryStore.getState().clear();
  useStudioStore.setState({ workspace: null, activeShotId: null, toast: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function buildProFixture() {
  const workspace = await client.openDemoProject();
  const ep = workspace.episodes[0]!;
  workspace.shots = workspace.shots.filter((s) => s.episodeId === ep.id).slice(0, 2);
  workspace.project.bgmAssetId = null;
  ep.bgmCues = [];
  ep.subtitleCutDigest = episodeSubtitleFixedDigest(workspace, ep.id);
  ep.subtitleCues = [{ id: "srt_2", startSec: 6.0, endSec: 8.5, text: "第二镜整集字幕" }];

  workspace.shots.forEach((s, i) => {
    Object.assign(s, {
      title: `专业镜${i + 1}`,
      durationSec: 5,
      trimInSec: 1,
      trimOutSec: 6,
      playbackRate: 1,
      freezeTailSec: 0,
      dialogue: i === 1 ? "风起了" : "",
      subtitle: "",
      dialogueCues: [],
      selectedSpeechTakeId: null,
      audioJcutSec: i === 1 ? -0.8 : 0,
      actionSfxCues: i === 0 ? [{ id: "sfx_1", kind: "sword" as const, offsetSec: 1.5, volumeDb: -3 }] : [],
    });
    const visual = workspace.takes.find((t) => t.shotId === s.id)!;
    visual.kind = "video";
    visual.mediaPath = `assets/pro-${i}.mp4`;
    visual.durationSec = 10;
    s.selectedVideoTakeId = visual.id;

    if (i === 1) {
      const sp = {
        ...visual,
        id: "speech_jcut_1",
        kind: "speech" as const,
        mediaPath: "assets/speech-1.wav",
        durationSec: 2.4,
      };
      workspace.takes.push(sp);
      s.selectedSpeechTakeId = sp.id;
    }
  });

  const timeline: EpisodePreviewTimeline = {
    projectId: workspace.project.id,
    episodeId: ep.id,
    snapshotKey: previewTimelineSnapshotKey(workspace, ep.id),
    totalDurationSec: 10,
    windows: workspace.shots.map((s, index) => ({
      shotId: s.id,
      index,
      startSec: index * 5,
      endSec: (index + 1) * 5,
      durationSec: 5,
      trimInSec: 1,
      trimOutSec: 6,
      playbackRate: 1,
      activePlaybackSec: 5,
      lastIncludedVideoTimeSec: 5.966667,
      freezeTailSec: 0,
      visualTakeId: s.selectedVideoTakeId,
      speechTakeId: s.selectedSpeechTakeId,
      speechOffsetSec: 0,
      spokenDurationSec: index === 1 ? 2.4 : null,
      outgoingTransition: null,
    })),
    cues: ep.subtitleCues,
  };
  return { workspace, timeline, ep };
}

describe("M5 Pro NLE Timeline, Dual-Buffered Pre-Warm, J/K/L Shuttle, Slip/Roll & Filmstrip Sprites", () => {
  it("computes exact SMPTE timecode, Slip trim, Roll trim, cursor-centered zoom, and still-image Ken Burns CSS", () => {
    expect(formatSmpteTimecode(0, 30)).toBe("00:00:00");
    expect(formatSmpteTimecode(5.5, 30)).toBe("00:05:15");

    const leftSeg = {
      index: 0,
      startSec: 0,
      endSec: 4,
      durationSec: 4,
      trimInSec: 1,
      trimOutSec: 5,
      playbackRate: 1,
      shot: { durationSec: 4 },
    } as unknown as TimelineSegment;
    const rightSeg = {
      index: 1,
      startSec: 4,
      endSec: 8,
      durationSec: 4,
      trimInSec: 2,
      trimOutSec: 6,
      playbackRate: 1,
      shot: { durationSec: 4 },
    } as unknown as TimelineSegment;

    // Slip keeps 4.0s duration invariant while clamping inside [0, 8.0s] source
    const slipped = computeSlipTrimPatch(leftSeg, 2.2, 8.0);
    expect(slipped).toEqual({ trimInSec: 3.2, trimOutSec: 7.2 });
    const slippedClamped = computeSlipTrimPatch(leftSeg, 9.0, 8.0);
    expect(slippedClamped).toEqual({ trimInSec: 4, trimOutSec: 8 });

    // Roll shifts shared cut point by +1.2s keeping total pair duration = 8.0s
    const rolled = computeRollTrimPatch(leftSeg, rightSeg, 1.2, 8.0);
    expect(rolled.left).toEqual({ trimInSec: 1, trimOutSec: 6.2 });
    expect(rolled.right).toEqual({ trimInSec: 3.2, trimOutSec: 6 });
    expect(
      rolled.left.trimOutSec - rolled.left.trimInSec + (rolled.right.trimOutSec - rolled.right.trimInSec),
    ).toBeCloseTo(8, 3);

    // Cursor-centered zoom anchors the exact timeline second under the mouse cursor
    const zoomed = computeCursorCenteredZoom({
      currentZoom: 1,
      deltaZoom: 1,
      cursorClientX: 72 + 240, // 5.0s mark at 48px/s when scrollLeft=0, containerLeft=0
      containerLeftX: 0,
      currentScrollLeft: 0,
    });
    expect(zoomed.nextZoom).toBe(2);
    // At zoom=2 (96px/s), 5.0s is at 480px; 72 + 480 - (72 + 240) = 240px scrollLeft!
    expect(zoomed.nextScrollLeft).toBe(240);

    // Still-image Ken Burns live preview (`缓推` scales from 1.0 -> 1.12)
    const kbStart = computeLiveCinematicPreview({
      colorGrade: "none",
      offsetInShotSec: 0,
      isStillImage: true,
      cameraMove: "缓推",
      shotDurationSec: 4,
    });
    const kbEnd = computeLiveCinematicPreview({
      colorGrade: "none",
      offsetInShotSec: 4,
      isStillImage: true,
      cameraMove: "缓推",
      shotDurationSec: 4,
    });
    expect(kbStart.mediaStyle.transform).toBeUndefined();
    expect(kbEnd.mediaStyle.transform).toContain("scale(1.120)");
  });

  it("supports ,/. 30fps frame-step, J/K/L shuttle, dual-<video> pre-warm 1.5s before cut, J-Cut audio lead-in, filmstrips, and SRT ripple toggle", async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let frameId = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.set(++frameId, cb);
      return frameId;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });

    const data = await buildProFixture();
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({
      ok: true,
      timeline: data.timeline,
    });
    vi.spyOn(client, "getMediaFilmstrip").mockResolvedValue({
      ok: true,
      cached: true,
      spriteMediaPath: ".cache/filmstrips/fs_demo_4.webp",
      tileCount: 4,
      message: "ok",
    });
    const setCuesSpy = vi.spyOn(client, "setEpisodeSubtitleCues").mockImplementation(async (req) => ({
      ok: true,
      workspace: {
        ...data.workspace,
        episodes: data.workspace.episodes.map((e) =>
          e.id === req.episodeId ? { ...e, subtitleCues: req.subtitleCues ?? e.subtitleCues } : e,
        ),
      },
      message: "rippled",
    }));

    await act(async () => {
      useStudioStore.setState({
        workspace: data.workspace,
        activeEpisodeId: data.ep.id,
        activeStage: "editor",
      });
      root.render(React.createElement(EditorStage));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // 1. SMPTE ruler & cached WebP filmstrip rendered
    expect(host.querySelector('[data-testid="timeline-timecode-ruler"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="timeline-smpte-readout"]')?.textContent).toBe("00:00:00");
    expect(host.querySelectorAll('[data-testid="timeline-clip-filmstrip"]').length).toBeGreaterThan(0);
    expect(host.querySelector('[data-testid="timeline-sfx-marker-0-0"]')).not.toBeNull();

    // 2. `.` and `,` step exact 1/30s frames
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "." }));
    });
    expect(host.querySelector('[data-testid="timeline-smpte-readout"]')?.textContent).toBe("00:00:01");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "." }));
    });
    expect(host.querySelector('[data-testid="timeline-smpte-readout"]')?.textContent).toBe("00:00:02");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "," }));
    });
    expect(host.querySelector('[data-testid="timeline-smpte-readout"]')?.textContent).toBe("00:00:01");

    // The inspection timebase is independent of the output settings and keyboard focus.
    const stepFps = host.querySelector<HTMLSelectElement>('[data-testid="editor-step-fps"]')!;
    await act(async () => {
      stepFps.value = "25";
      stepFps.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Home" }));
    });
    await act(async () => {
      for (let i = 0; i < 25; i++) window.dispatchEvent(new KeyboardEvent("keydown", { key: "." }));
    });
    expect(host.querySelector('[data-testid="timeline-smpte-readout"]')?.textContent).toBe("00:01:00");
    await act(async () => {
      stepFps.dispatchEvent(new KeyboardEvent("keydown", { key: ",", bubbles: true }));
    });
    expect(host.querySelector('[data-testid="timeline-smpte-readout"]')?.textContent).toBe("00:01:00");
    await act(async () => {
      stepFps.value = "30";
      stepFps.dispatchEvent(new Event("change", { bubbles: true }));
    });

    // 3. Seek to 4.4s (0.6s before the 5.0s cut -> inside J-Cut -0.8s lead-in AND inside 1.5s prewarm window!)
    const area = host.querySelector('[data-testid="timeline-playhead"]')!.parentElement!;
    await act(async () => {
      area.dispatchEvent(
        new PointerEvent("pointerdown", {
          bubbles: true,
          pointerId: 1,
          pointerType: "mouse",
          clientX: 72 + 4.4 * 48,
          button: 0,
        }),
      );
      area.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "mouse" }));
    });

    // J-Cut (-0.8s on Shot 2 starting at 5.0s -> enters at 4.2s!): Shot 2's speech audio is already mounted at 0.2s!
    const jcutAudio = host.querySelector("audio");
    expect(jcutAudio).not.toBeNull();
    expect(jcutAudio!.currentTime).toBeCloseTo(0.2, 2);
    // While paused, standby prewarm video is NOT mounted
    expect(host.querySelector('[data-testid="prewarm-next-video"]')).toBeNull();

    // 4. Press `L` twice -> starts playing at +1x, then escalates shuttle to +2x AND mounts prewarm-next-video!
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "l" }));
    });
    const prewarmVideo = host.querySelector<HTMLVideoElement>('[data-testid="prewarm-next-video"]');
    expect(prewarmVideo).not.toBeNull();
    expect(prewarmVideo!.currentTime).toBeCloseTo(1.0, 2); // Pre-seeked to Shot 2's trimInSec = 1.0s!

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "l" }));
    });
    expect(host.querySelector('[data-testid="timeline-shuttle-badge"]')?.textContent).toBe("+2x");

    // Press `K` -> stops shuttle & unmounts prewarm video
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k" }));
    });
    expect(host.querySelector('[data-testid="timeline-shuttle-badge"]')).toBeNull();
    expect(host.querySelector('[data-testid="prewarm-next-video"]')).toBeNull();

    // 5. Shift+Click multi-selects clips and enables batch transition bar without jumping playhead
    const clip0 = host.querySelector('[data-testid="timeline-video-clip-0"]')!;
    const clip1 = host.querySelector('[data-testid="timeline-video-clip-1"]')!;
    await act(async () => {
      clip0.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, shiftKey: true, button: 0 }));
      clip1.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, shiftKey: true, button: 0 }));
    });
    expect(host.querySelector('[data-testid="timeline-multiselect-bar"]')?.textContent).toContain("已选 2 镜");
    const beforeMismatch = useStudioStore.getState().workspace!.shots.map((shot) => shot.trimOutSec);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="btn-mark-out"]')!.click());
    expect(useStudioStore.getState().workspace!.shots.map((shot) => shot.trimOutSec)).toEqual(beforeMismatch);
    expect(useStudioStore.getState().toast).toContain("播放位置不在所选镜头内");
    await act(async () => { clip1.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 })); });
    expect(host.textContent).toContain("正在预览：专业镜2");

    // 6. Enable `"🔗 字幕涟漪"` and mark trim-out at 4.4s timeline (source 5.4s vs old 6.0s -> -0.6s ripple on Shot 2 SRT!)
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="btn-toggle-srt-ripple"]')!.click();
    });
    await act(async () => {
      // Select Shot 1 first so markTrimOut targets Shot 1
      clip0.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    });
    await act(async () => {
      area.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "mouse", clientX: 72 + 4.4 * 48, button: 0 }));
      area.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "mouse" }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="btn-mark-out"]')!.click();
    });
    expect(setCuesSpy).toHaveBeenCalled();
    const rippledArg = setCuesSpy.mock.calls[0]![0];
    expect(rippledArg.subtitleCues![0]!.startSec).toBeCloseTo(5.4, 2);
  });
});
