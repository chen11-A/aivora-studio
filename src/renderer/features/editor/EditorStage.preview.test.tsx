// @vitest-environment happy-dom
import { episodeSubtitleFixedDigest } from "@shared/episode-subtitle-track";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { previewTimelineSnapshotKey, type EpisodePreviewTimeline, type PreviewTimelineResult } from "@shared/preview-timeline";
import type { ShotFeedback } from "@shared/types/shot-feedback";
import { getDesktopClient } from "../../lib/desktop-client";
import { useStudioStore } from "../../store/useStudioStore";
import { EditorStage } from "./EditorStage";

// DOM automation uses the real EditorStage event handlers and clock. It does not decode media.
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
  vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(6);
  vi.spyOn(client, "getAudioWaveformPeaks").mockResolvedValue({ ok: false, peaks: [], durationSec: 0, message: "DOM test" });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function fixture(kind: "second-speech" | "first-speech" | "dissolve") {
  const workspace = await client.openDemoProject();
  const ep = workspace.episodes[0]!;
  workspace.shots = workspace.shots.filter((s) => s.episodeId === ep.id).slice(0, 2);
  workspace.project.bgmAssetId = null; ep.bgmCues = [];
  const speechIndex = kind === "first-speech" ? 0 : 1;
  const duration = kind === "dissolve" ? 6 : 5;
  workspace.shots.forEach((s, i) => {
    Object.assign(s, { title: `预览镜头${i + 1}`, durationSec: duration, trimInSec: 0, trimOutSec: duration, playbackRate: 1, freezeTailSec: 0, dialogue: "", subtitle: "", dialogueCues: [], selectedSpeechTakeId: null });
    const visual = workspace.takes.find((t) => t.shotId === s.id)!;
    visual.kind = "video"; visual.mediaPath = `shot-${i}.mp4`;
    s.selectedVideoTakeId = visual.id;
    if (kind === "dissolve" || i === speechIndex) {
      const speech = { ...visual, id: `speech-${i}`, kind: "speech" as const, mediaPath: `speech-${i}.wav`, durationSec: kind === "dissolve" ? 6 : 7 };
      workspace.takes.push(speech); s.selectedSpeechTakeId = speech.id; s.dialogue = "测试配音";
    }
  });
  ep.subtitleCues = kind === "second-speech" ? [{ id: "late", startSec: 11, endSec: 12, text: "快走！" }] : [];
  const timeline: EpisodePreviewTimeline = {
    projectId: workspace.project.id, episodeId: ep.id,
    snapshotKey: previewTimelineSnapshotKey(workspace, ep.id), totalDurationSec: kind === "dissolve" ? 11.4 : 12.12,
    windows: workspace.shots.map((s, index) => ({
      shotId: s.id, index, startSec: index ? kind === "first-speech" ? 7.12 : kind === "dissolve" ? 5.4 : 5 : 0,
      endSec: index ? kind === "dissolve" ? 11.4 : 12.12 : kind === "first-speech" ? 7.12 : duration,
      durationSec: kind !== "dissolve" && index === speechIndex ? 7.12 : duration,
      trimInSec: 0, trimOutSec: duration, playbackRate: 1, activePlaybackSec: duration, lastIncludedVideoTimeSec: duration - 1 / 30,
      freezeTailSec: kind !== "dissolve" && index === speechIndex ? 2.12 : 0,
      visualTakeId: s.selectedVideoTakeId, speechTakeId: s.selectedSpeechTakeId, speechOffsetSec: 0, spokenDurationSec: s.selectedSpeechTakeId ? kind === "dissolve" ? 6 : 7 : null,
      outgoingTransition: kind === "dissolve" && !index ? { type: "dissolve", durationSec: 0.6, overlapReductionSec: 0.6, audioCrossfadeMs: 600 } : null,
    })), cues: ep.subtitleCues ?? [],
  };
  return { workspace, timeline };
}
async function threeShotFixture() {
  const data = await fixture("second-speech");
  const firstTake = data.workspace.takes.find((take) => take.id === data.workspace.shots[0]!.selectedVideoTakeId)!;
  const third = { ...data.workspace.shots[0]!, id: "third-shot", orderIndex: 3, selectedVideoTakeId: "third-video" };
  data.workspace.shots.push(third);
  data.workspace.takes.push({ ...firstTake, id: "third-video", shotId: third.id, mediaPath: "shot-2.mp4" });
  data.workspace.shots.forEach((shot, index) => Object.assign(shot, { title: `三镜测试${index + 1}`, durationSec: 1, trimInSec: 0, trimOutSec: 1, selectedSpeechTakeId: null, dialogue: "" }));
  data.timeline.totalDurationSec = 3;
  data.timeline.windows = data.workspace.shots.map((shot, index) => ({ ...data.timeline.windows[0]!, shotId: shot.id, index,
    startSec: index, endSec: index + 1, durationSec: 1, trimInSec: 0, trimOutSec: 1, activePlaybackSec: 1, freezeTailSec: 0,
    lastIncludedVideoTimeSec: 0.966667, visualTakeId: shot.selectedVideoTakeId, speechTakeId: null, spokenDurationSec: null }));
  data.timeline.cues = [{ startSec: 2.2, endSec: 2.8, text: "健康镜字幕" }];
  data.timeline.snapshotKey = previewTimelineSnapshotKey(data.workspace, data.timeline.episodeId);
  return data;
}
async function mount(data: Awaited<ReturnType<typeof fixture>>) {
  await act(async () => {
    useStudioStore.setState({ workspace: data.workspace, activeEpisodeId: data.timeline.episodeId, activeStage: "editor" });
    root.render(React.createElement(EditorStage));
  });
}
async function seek(timeSec: number) {
  const area = host.querySelector('[data-testid="timeline-playhead"]')!.parentElement!;
  await act(async () => {
    area.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, pointerType: "mouse", clientX: 72 + timeSec * 48, button: 0 }));
    area.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, pointerType: "mouse" }));
  });
}
const timecode = () => host.querySelector('[data-testid="editor-timecode"]')!.textContent;

async function openReview(notes: (frame: ShotFeedback) => ShotFeedback[]) {
  const data = await fixture("second-speech");
  const { workspace, timeline } = data;
  const segment = timeline.windows[1]!;
  const take = workspace.takes.find(t => t.id === segment.visualTakeId)!;
  const sha = "a".repeat(64);
  take.mediaSha256 = sha;
  timeline.snapshotKey = previewTimelineSnapshotKey(workspace, timeline.episodeId);
  const frame: ShotFeedback = {
    id: "frame", projectId: timeline.projectId, episodeId: timeline.episodeId, shotId: segment.shotId,
    episodeDigest: timeline.snapshotKey, expectedEpisodeDigest: timeline.snapshotKey,
    takeId: take.id, expectedTakeId: take.id, mediaSha256: sha, episodeTimeSec: 6, sourceTimeSec: 1,
    text: "核对信纸", previousShotId: timeline.windows[0]!.shotId, nextShotId: null, createdAt: "2026-01-01",
    annotations: [
      { id: "rect", kind: "rect", x: 0.25, y: 0.3, w: 0.4, h: 0.5, label: "信纸" },
      { id: "pin", kind: "pin", x: 0.6, y: 0.4, label: "指尖" },
    ],
  };
  vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline });
  vi.spyOn(client, "listEpisodeShotFeedback").mockResolvedValue(notes(frame));
  await mount(data);
  await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="editor-review-playlist"]')!.click());
}
const locate = (id: string) => document.body.querySelector<HTMLButtonElement>(`[data-testid="review-locate-${id}"]`);
const overlay = () => host.querySelector('[data-testid="editor-active-feedback-overlay"]');

describe("Review playlist frame annotations", () => {
  it("waits for the selected source frame and clears the overlay permanently on a same-shot seek", async () => {
    await openReview(frame => [frame]);
    await act(async () => locate("frame")!.click());
    const video = host.querySelector("video")!;
    expect(video.currentTime).toBeCloseTo(1, 6);
    // happy-dom does not decode video. Emulate the media events independently of the playhead.
    const landed = async (time: number) => {
      await act(async () => {
        video.currentTime = time;
        Object.defineProperty(video, "seeking", { value: false, configurable: true });
        video.dispatchEvent(new Event("seeked"));
      });
    };
    await landed(0.95);
    expect(overlay()).toBeNull();
    await landed(1);
    expect(overlay()?.textContent).toContain("#1 信纸");
    expect(overlay()?.textContent).toContain("#2 指尖");
    expect(overlay()?.textContent).toContain("核对信纸");
    await seek(6.1);
    expect(overlay()).toBeNull();
    await seek(6);
    await landed(1);
    expect(overlay()).toBeNull();
  });

  it("rejects wrong projects, episodes, cuts, takes, source identities and both invalid clocks", async () => {
    await openReview(frame => [
      frame,
      { ...frame, id: "otherProject", projectId: "elsewhere" },
      { ...frame, id: "otherEpisode", episodeId: "elsewhere" },
      { ...frame, id: "cut", episodeDigest: "old", expectedEpisodeDigest: "old" },
      { ...frame, id: "take", takeId: "previous", expectedTakeId: "previous" },
      { ...frame, id: "file", mediaSha256: "b".repeat(64) },
      { ...frame, id: "time", episodeTimeSec: 3 },
      { ...frame, id: "source", sourceTimeSec: 1.01 },
      { ...frame, id: "legacy", episodeTimeSec: null, sourceTimeSec: null, annotations: [] },
    ]);
    expect(locate("otherProject")).toBeNull();
    expect(locate("otherEpisode")).toBeNull();
    for (const id of ["cut", "take", "file", "time", "source"]) expect(locate(id)?.disabled).toBe(true);
    expect(locate("frame")?.disabled).toBe(false);
    expect(locate("legacy")?.textContent).toContain("跳转本镜");
    await act(async () => locate("legacy")!.click());
    expect(overlay()).toBeNull();
  });
});

describe("EditorStage finalized preview entry point (DOM automation)", () => {
  it("opens feedback on the playhead shot with both clocks and a fixed selection", async () => {
    const data = await fixture("second-speech");
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await mount(data);
    await seek(6);
    const open = host.querySelector<HTMLButtonElement>('[data-testid="editor-shot-feedback"]')!;
    expect(open.getAttribute("accesskey")).toBe("j");
    await act(async () => open.click());
    const panel = document.body.querySelector('[data-testid="roundtrip-feedback-section"]')!;
    const select = panel.querySelector<HTMLSelectElement>('[data-testid="feedback-shot-select"]')!;
    expect(select.value).toBe(data.timeline.windows[1]!.shotId);
    expect(select.disabled).toBe(true);
    expect(panel.textContent).toContain("集内 6.00s · 源片 1.00s");
    expect(panel.querySelector('[data-testid="toggle-director-assistant"]')).toBeTruthy();
  });

  it("pauses an unbound legacy SRT until the author confirms the current visual", async () => {
    const data = await fixture("second-speech");
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await mount(data);
    expect(host.querySelector('[data-testid="episode-srt-stale"]')?.textContent).toContain("已暂停");
    expect(host.querySelector('[data-testid="episode-subtitle-track"]')).toBeNull();
    const fixed = structuredClone(data.workspace);
    fixed.episodes[0]!.subtitleCutDigest = episodeSubtitleFixedDigest(fixed, fixed.episodes[0]!.id);
    await act(async () => { useStudioStore.setState({ workspace: fixed }); });
    expect(host.querySelector('[data-testid="episode-srt-stale"]')).toBeNull();
  });

  it("shows a stale imported SRT and explicitly restores the original clock without shifting cues", async () => {
    const data = await fixture("second-speech");
    const episode = data.workspace.episodes[0]!;
    episode.subtitleCutDigest = "stale-cut";
    data.timeline.snapshotKey = previewTimelineSnapshotKey(data.workspace, episode.id);
    data.timeline.cues = [{ startSec: 5, endSec: 6, text: "按镜字幕" }];
    const saved = structuredClone(data.workspace);
    saved.episodes[0]!.subtitleCutDigest = episodeSubtitleFixedDigest(saved, episode.id);
    const pin = vi.spyOn(client, "setEpisodeSubtitleCues").mockResolvedValue({ ok: true, workspace: saved, message: "固定字幕时钟" });
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await mount(data);
    const banner = host.querySelector('[data-testid="episode-srt-stale"]');
    expect(banner?.textContent).toContain("已暂停");
    expect(host.querySelector('[data-testid="episode-subtitle-track"]')).toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-testid="editor-inspector-tab-subtitle"]')?.click(); });
    expect(host.querySelector('[data-testid="shot-subtitle-timing-controls"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="episode-srt-start-input"]')).toBeNull();
    expect(host.querySelector('[data-testid="btn-clear-episode-srt"]')).toBeNull();
    expect(host.querySelector('[data-testid="btn-import-srt-subtitles"]')).not.toBeNull();
    await act(async () => { banner?.querySelector("button")?.click(); });
    expect(pin).toHaveBeenCalledWith({
      projectId: data.workspace.project.id, episodeId: episode.id,
      subtitleCutDigest: episodeSubtitleFixedDigest(data.workspace, episode.id),
    });
    expect(host.querySelector('[data-testid="episode-srt-stale"]')).toBeNull();
  });

  it("seeks the real timeline control to 11.5s and displays the late subtitle", async () => {
    const data = await fixture("second-speech");
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await mount(data); await seek(11.5);
    expect(timecode()).toContain("00:11.5 / 00:12.1");
    expect(host.querySelector('[data-testid="live-preview-subtitle"]')?.textContent).toBe("快走！");
    expect(host.textContent).toContain("预览镜头2");
    expect(host.querySelector("video")?.currentTime).toBeCloseTo(5 - 1 / 30, 6);
    expect(host.querySelector("audio")?.currentTime).toBeCloseTo(6.5, 3);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "End" })); });
    expect(timecode()).toContain("00:12.1 / 00:12.1");
  });
  it("moves the downstream cut to 7.12s when the first speech extends", async () => {
    const data = await fixture("first-speech");
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await mount(data); await seek(7.11);
    expect(host.querySelector("video")?.getAttribute("src")).toContain("shot-0.mp4");
    expect(host.querySelector("video")!.volume).toBe(0);
    expect(host.querySelector("audio")!.volume).toBe(1);
    await seek(7.12);
    expect(host.querySelector("video")?.getAttribute("src")).toContain("shot-1.mp4");
    expect(host.querySelector("video")?.currentTime).toBe(0);
    expect(host.querySelector("video")!.volume).toBe(1);
  });
  it("previews both source windows inside the exact dissolve overlap (mutes raw video under TTS by default; -10dB in ambient_plus_vo)", async () => {
    const data = await fixture("dissolve");
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await mount(data); await seek(5.7);
    const videos = host.querySelectorAll("video");
    expect(videos).toHaveLength(2);
    expect(videos[0]!.currentTime).toBeCloseTo(5.7, 3);
    expect(videos[1]!.currentTime).toBeCloseTo(0.3, 3);
    expect(Number(videos[1]!.parentElement!.style.opacity)).toBeCloseTo(0.5, 3);
    const audio = host.querySelectorAll("audio");
    expect(audio).toHaveLength(2);
    expect(audio[0]!.currentTime).toBeCloseTo(5.7, 3);
    expect(audio[1]!.currentTime).toBeCloseTo(0.3, 3);
    expect(audio[0]!.volume).toBeCloseTo(0.5, 3);
    expect(audio[1]!.volume).toBeCloseTo(0.5, 3);
    // Default auto mode mutes raw video audio completely under TTS to prevent dual-voice bleed
    expect(videos[0]!.volume).toBe(0);
    expect(videos[1]!.volume).toBe(0);
    await seek(6);
    expect(host.querySelectorAll("video")).toHaveLength(1);
    expect(host.querySelector("video")?.currentTime).toBeCloseTo(0.6, 3);
    expect(timecode()).toContain("/ 00:11.4");
  });
  it.each([80, 100].flatMap((audioCrossfadeMs) => [true, false].map((withSpeech) => ({ audioCrossfadeMs, withSpeech }))))(
    "matches dip gain at both sides: $audioCrossfadeMs ms, TTS=$withSpeech", async ({ audioCrossfadeMs, withSpeech }) => {
    const data = await fixture("dissolve");
    data.workspace.shots.forEach((shot) => { shot.audioMode = "ambient_plus_vo"; });
    data.workspace.shots[0]!.seamTransitionType = "dip_to_black";
    if (!withSpeech) {
      data.workspace.shots.forEach((shot) => { shot.selectedSpeechTakeId = null; shot.dialogue = ""; });
      data.timeline.windows.forEach((window) => { window.speechTakeId = null; window.spokenDurationSec = null; });
    }
    data.timeline.totalDurationSec = 12;
    data.timeline.windows[0]!.outgoingTransition = { type: "dip_to_black", durationSec: 0.6, overlapReductionSec: 0, audioCrossfadeMs };
    Object.assign(data.timeline.windows[1]!, { startSec: 6, endSec: 12 });
    data.timeline.snapshotKey = previewTimelineSnapshotKey(data.workspace, data.timeline.episodeId);
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await mount(data);
    for (const offsetMs of [-120, -90, -60, -40, -20, -10, 0, 10, 20, 40, 60, 90, 120]) {
      await seek(6 + offsetMs / 1000);
      const gain = Math.min(1, Math.abs(offsetMs) / audioCrossfadeMs);
      expect(host.querySelectorAll("video")).toHaveLength(1);
      expect(host.querySelectorAll("audio")).toHaveLength(withSpeech ? 1 : 0);
      expect(host.querySelector("video")!.volume, `native ${offsetMs}ms`).toBeCloseTo((withSpeech ? Math.pow(10, -10 / 20) : 1) * gain, 6);
      if (withSpeech) expect(host.querySelector("audio")!.volume, `TTS ${offsetMs}ms`).toBeCloseTo(gain, 6);
      expect(timecode()).toContain("/ 00:12.0");
    }
  });
  it("seeks inside the final 24fps frame when stepping a paused 30fps timeline", async () => {
    const data = await fixture("first-speech");
    const last = 4.958333;
    data.timeline.windows[0]!.lastIncludedVideoTimeSec = last;
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await mount(data); await seek(5 - 1 / 30);
    const position = host.querySelector("video")!.currentTime;
    expect(position).toBeGreaterThan(119 / 24);
    expect(position).toBeLessThan(5);
  });
  it("freezes at the decoded last included PTS rather than the exclusive trim-out", async () => {
    const data = await fixture("first-speech");
    Object.assign(data.timeline.windows[0]!, { trimInSec: 0.2, trimOutSec: 0.9, activePlaybackSec: 0.7, lastIncludedVideoTimeSec: 0.3 });
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await mount(data); await seek(6.5);
    expect(host.querySelector("video")!.currentTime).toBeCloseTo(0.3, 6);
  });
  it("promotes the decoded element across a hard cut without loading the next clip again", async () => {
    const frames = new Map<number, FrameRequestCallback>(); let frameId = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
    const advance = async (now: number) => {
      const entry = frames.entries().next().value;
      expect(entry).toBeDefined();
      const [id, callback] = entry!; frames.delete(id);
      await act(async () => { callback(now); });
    };
    const data = await fixture("second-speech");
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await mount(data); await seek(4.99);
    await act(async () => { (host.querySelector('[data-testid="editor-play-toggle"]') as HTMLButtonElement).click(); });
    await advance(1000);
    const next = host.querySelector<HTMLVideoElement>('[data-prewarm="true"]');
    expect(next).not.toBeNull();
    expect(next!.muted).toBe(true);
    await advance(1035);
    expect(host.querySelector("video:not([data-prewarm])")).toBe(next);
    expect(next!.muted).toBe(false);
  });
  it.each([{ direction: "ahead", mediaTime: 5.020 }, { direction: "behind", mediaTime: 4.900 }])(
    "continuous Play enters hold exactly when media is slightly $direction", async ({ mediaTime }) => {
    const frames = new Map<number, FrameRequestCallback>(); let frameId = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++frameId, callback); return frameId; });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
    const advance = async (now: number) => {
      const entry = frames.entries().next().value;
      expect(entry).toBeDefined();
      const [id, callback] = entry!; frames.delete(id);
      await act(async () => { callback(now); });
    };
    const data = await fixture("second-speech");
    vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: data.timeline });
    await mount(data); await seek(9.99);
    const video = host.querySelector("video")!; const speech = host.querySelector("audio")!;
    const target = data.timeline.windows[1]!.lastIncludedVideoTimeSec!;
    let currentTime = mediaTime;
    const setVideoTime = vi.fn((value: number) => { currentTime = value; });
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => currentTime, set: setVideoTime });
    await act(async () => { (host.querySelector('[data-testid="editor-play-toggle"]') as HTMLButtonElement).click(); });
    await advance(1000);
    expect(currentTime).toBe(mediaTime); // Playback drift is still within the ordinary 120ms tolerance.
    setVideoTime.mockClear();
    vi.mocked(HTMLMediaElement.prototype.play).mockClear();
    vi.mocked(HTMLMediaElement.prototype.pause).mockClear();
    await advance(1020); // The actual clock crosses local 5s into the speech-extended hold.
    expect(video.currentTime).toBe(target);
    expect(setVideoTime).toHaveBeenCalledTimes(1);
    expect(vi.mocked(HTMLMediaElement.prototype.pause).mock.contexts).toContain(video);
    expect(vi.mocked(HTMLMediaElement.prototype.pause).mock.contexts).not.toContain(speech);
    expect(vi.mocked(HTMLMediaElement.prototype.play).mock.contexts).toContain(speech);
    for (const now of [1040, 1060, 1080]) await advance(now);
    expect(video.currentTime).toBe(target);
    expect(setVideoTime).toHaveBeenCalledTimes(1); // A stable hold must not seek again each frame.
    expect((host.querySelector('[data-testid="editor-play-toggle"]') as HTMLButtonElement).title).toContain("暂停预览");
  });
  it.each(["unavailable", "decode_failed"] as const)("keeps three-shot playback and recovery controls for %s media", async (kind) => {
    const data = await threeShotFixture();
    const broken = structuredClone(data.timeline);
    broken.windows[1]!.lastIncludedVideoTimeSec = null;
    broken.windows[1]!.visualIssue = { kind, message: "素材文件缺失或无法解码。请恢复原文件后重试，或到分镜导入替换视频。" };
    const read = vi.spyOn(client, "getEpisodePreviewTimeline").mockResolvedValue({ ok: true, timeline: broken });
    await mount(data);
    const play = host.querySelector('[data-testid="editor-play-toggle"]') as HTMLButtonElement;
    expect(play.disabled).toBe(false); expect(timecode()).toContain("/ 00:03.0");
    expect(host.querySelector('[data-testid="export-readiness-card"]')!.textContent).toContain("画面 2/3");
    expect(host.querySelector('[data-testid="export-readiness-card"]')!.textContent).not.toContain("正片已就绪");
    expect(host.querySelectorAll('[data-testid^="timeline-video-clip-"]')).toHaveLength(3);
    expect(host.querySelector('[data-testid="preview-media-issues"]')!.textContent).toContain("三镜测试2");
    expect(host.querySelector('[data-testid="preview-media-issues"]')!.textContent).toContain("恢复原文件");
    await seek(0.5); expect(host.querySelector("video")!.getAttribute("src")).toContain("shot-0.mp4");
    await act(async () => { play.click(); }); expect(play.title).toContain("暂停预览");
    await seek(1.5); expect(host.querySelector("video")).toBeNull(); expect(host.textContent).toContain("素材异常");
    await act(async () => { play.click(); }); expect(play.title).toContain("暂停预览");
    await act(async () => { (host.querySelector(`[data-testid="preview-replace-${data.workspace.shots[1]!.id}"]`) as HTMLButtonElement).click(); });
    expect(useStudioStore.getState().activeStage).toBe("storyboard"); expect(useStudioStore.getState().activeShotId).toBe(data.workspace.shots[1]!.id);
    await act(async () => { useStudioStore.setState({ activeStage: "editor" }); });
    await seek(2.5); expect(host.querySelector("video")!.getAttribute("src")).toContain("shot-2.mp4");
    expect(host.querySelector('[data-testid="live-preview-subtitle"]')?.textContent).toBe("健康镜字幕");
    let restore!: (value: PreviewTimelineResult) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { restore = resolve; }));
    await act(async () => { (host.querySelector('[data-testid="preview-issue-retry"]') as HTMLButtonElement).click(); });
    expect(timecode()).toContain("/ 00:03.0"); expect(play.disabled).toBe(false); // Keep the known timeline while retrying the file.
    await act(async () => { restore({ ok: true, timeline: data.timeline }); });
    expect(host.querySelector('[data-testid="preview-media-issues"]')).toBeNull();
    await seek(1.5); expect(host.querySelector("video")!.getAttribute("src")).toContain("shot-1.mp4");
    expect(read).toHaveBeenCalledTimes(2);
  });
  it("replays the baseline whole-request failure as a disabled three-shot preview", async () => {
    const data = await threeShotFixture();
    vi.spyOn(client, "getEpisodePreviewTimeline").mockRejectedValue(new Error("预览素材路径不可用"));
    await mount(data);
    expect((host.querySelector('[data-testid="editor-play-toggle"]') as HTMLButtonElement).disabled).toBe(true);
    expect(host.querySelectorAll('[data-testid^="timeline-video-clip-"]')).toHaveLength(0);
    expect(host.textContent).toContain("预览素材路径不可用");
  });
  it("discards a delayed old read and rejects a mismatched persisted snapshot", async () => {
    const old = await fixture("second-speech"); const next = await fixture("dissolve");
    let release!: (value: PreviewTimelineResult) => void;
    const read = vi.spyOn(client, "getEpisodePreviewTimeline")
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }))
      .mockResolvedValue({ ok: true, timeline: next.timeline });
    await mount(old);
    expect((host.querySelector('[data-testid="editor-play-toggle"]') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { useStudioStore.setState({ workspace: next.workspace }); });
    expect(timecode()).toContain("/ 00:11.4");
    await act(async () => { release({ ok: true, timeline: old.timeline }); });
    expect(timecode()).toContain("/ 00:11.4");
    read.mockResolvedValue({ ok: true, timeline: old.timeline });
    await act(async () => { useStudioStore.setState({ workspace: { ...next.workspace, project: { ...next.workspace.project, bgmVolumeDb: -12 } } }); });
    expect(host.textContent).toContain("剪辑仍在保存");
    expect((host.querySelector('[data-testid="editor-play-toggle"]') as HTMLButtonElement).disabled).toBe(true);
  });
});
