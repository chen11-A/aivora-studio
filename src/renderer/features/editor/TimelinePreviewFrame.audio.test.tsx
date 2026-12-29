// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EpisodePreviewTimeline } from "@shared/preview-timeline";
import { ProjectWorkspaceSchema, type ProjectWorkspace, type Shot } from "@shared/types/domain";
import { TimelinePreviewFrame } from "./TimelinePreviewFrame";
import { useTimelinePlayback } from "./useTimelinePlayback";

vi.mock("../../lib/desktop-client", () => ({
  getDesktopClient: () => ({ mediaUrl: (_id: string, media: string) => "data:audio/mp4," + media }),
}));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(modes: Array<Shot["audioMode"]>) {
  const now = new Date().toISOString();
  const workspace = ProjectWorkspaceSchema.parse({
    project: { id: "project", name: "场景试听", createdAt: now, updatedAt: now }, dirPath: "fixture",
    episodes: [{ id: "ep", projectId: "project", orderIndex: 1, title: "预演", scriptText: "", updatedAt: now }],
    assets: [], scenes: [], jobs: [],
    shots: modes.map((audioMode, i) => ({
      id: "shot-" + i, episodeId: "ep", sceneId: "scene", orderIndex: i, title: "镜头" + i, updatedAt: now,
      dialogue: "原声", durationSec: 4, trimOutSec: 4, audioMode, nativeAudioEnabled: false,
      selectedSpeechTakeId: "speech-" + i, selectedVideoTakeId: "video-" + i,
      preservedNativeAudio: {
        mediaPath: "locked-" + i + ".mp4", mediaSha256: "sample", capturedDialogue: "原声",
        trimInSec: 1, trimOutSec: 7, playbackRate: 1.5, offsetSec: 0.2,
      },
    })),
    takes: modes.flatMap((_, i) => ["video", "speech"].map((kind) => ({
      id: kind + "-" + i, kind, shotId: "shot-" + i, versionNumber: 1, createdAt: now,
      mediaPath: kind + "-" + i + (kind === "video" ? ".mp4" : ".wav"), isSelected: true,
    }))),
  });
  return workspace;
}

function Player({ workspace, at }: { workspace: ProjectWorkspace; at: number }) {
  const timeline: EpisodePreviewTimeline = {
    projectId: workspace.project.id, episodeId: "ep", snapshotKey: "snapshot", cues: [],
    totalDurationSec: workspace.shots.length === 2 ? 7.4 : 4,
    windows: workspace.shots.map((shot, index) => ({
      shotId: shot.id, index, startSec: index * 3.4, endSec: index * 3.4 + 4, durationSec: 4, trimInSec: 0,
      trimOutSec: 4, playbackRate: 1, activePlaybackSec: 4, lastIncludedVideoTimeSec: 3.96, freezeTailSec: 0,
      visualTakeId: shot.selectedVideoTakeId, speechTakeId: shot.selectedSpeechTakeId,
      speechOffsetSec: 0, spokenDurationSec: shot.audioMode === "native_dialogue" ? null : 4,
      outgoingTransition: workspace.shots[index + 1]
        ? { type: "dissolve", durationSec: 0.6, overlapReductionSec: 0.6, audioCrossfadeMs: 600 }
        : null,
    })),
  };
  const playback = useTimelinePlayback(workspace.shots, timeline);
  return <TimelinePreviewFrame workspace={workspace} playback={{ ...playback, playing: true, playheadSec: at }} fallback={null} />;
}

async function render(workspace: ProjectWorkspace, at = 0.8) {
  await act(async () => root.render(<Player workspace={workspace} at={at} />));
  return Array.from(host.querySelectorAll("audio"));
}

it("plays the locked native source alone at its own rate, trim, offset and gain despite selected TTS", async () => {
  const workspace = fixture(["native_dialogue"]);
  workspace.shots[0]!.preservedNativeAudio!.gainDb = -3;
  const audio = await render(workspace);
  expect(host.querySelector("video")?.volume).toBe(0);
  expect(audio).toHaveLength(1);
  expect(audio[0]!.src).toContain("locked-0.mp4");
  expect(audio[0]!.currentTime).toBeCloseTo(1.9);
  expect(audio[0]!.playbackRate).toBe(1.5);
  expect(audio[0]!.volume).toBeCloseTo(10 ** (-3 / 20));
  expect(vi.mocked(HTMLMediaElement.prototype.play).mock.contexts).toContain(audio[0]);
});

it("keeps the selected dub available when switching between clip dialogue, dubbing and locked dialogue", async () => {
  const workspace = fixture(["native_dialogue"]);
  const shot = workspace.shots[0]!;
  shot.nativeAudioEnabled = true;
  expect(await render(workspace)).toHaveLength(0);
  expect(host.querySelector("video")?.volume).toBe(1);
  shot.nativeAudioEnabled = false;
  shot.audioMode = "tts_dub";
  expect((await render(workspace)).map((el) => el.src)).toEqual([expect.stringContaining("speech-0.wav")]);
  shot.audioMode = "native_dialogue";
  expect((await render(workspace)).map((el) => el.src)).toEqual([expect.stringContaining("locked-0.mp4")]);
  expect(shot.selectedSpeechTakeId).toBe("speech-0");
  expect(host.querySelector("video")?.volume).toBe(0);
});

it("does not duck an ambient recording for an inactive dub, and excludes it in TTS-only mode", async () => {
  const workspace = fixture(["native_dialogue"]);
  const shot = workspace.shots[0]!;
  shot.preservedNativeAudio!.capturedDialogue = "";
  expect((await render(workspace))[0]?.volume).toBeCloseTo(1);
  shot.audioMode = "tts_dub";
  const dub = await render(workspace);
  expect(dub.map((el) => el.src)).toEqual([expect.stringContaining("speech-0.wav")]);
  shot.audioMode = "ambient_plus_vo";
  const mixed = await render(workspace);
  expect(mixed).toHaveLength(2);
  expect(mixed.find((el) => el.src.includes("locked-0"))?.volume).toBeCloseTo(10 ** (-10 / 20));
});

it("never unmutes the source video just because a requested dub is missing", async () => {
  const workspace = fixture(["tts_dub"]);
  Object.assign(workspace.shots[0]!, { selectedSpeechTakeId: null, nativeAudioEnabled: true, preservedNativeAudio: null });
  expect(await render(workspace)).toHaveLength(0);
  expect(host.querySelector("video")?.volume).toBe(0);
});

it("retains the incoming native recording through a dissolve without adding the inactive dub", async () => {
  const audio = await render(fixture(["tts_dub", "native_dialogue"]), 3.7);
  expect(audio).toHaveLength(2);
  expect(audio.map((el) => el.src)).toEqual([expect.stringContaining("speech-0.wav"), expect.stringContaining("locked-1.mp4")]);
  for (const el of audio) expect(el.volume).toBeCloseTo(0.5);
});

it("does not reactivate a stale recording or TTS after the dialogue changes", async () => {
  const workspace = fixture(["native_dialogue"]);
  workspace.shots[0]!.dialogue = "对白已更改";
  expect(await render(workspace)).toHaveLength(0);
  expect(host.querySelector("video")?.volume).toBe(0);
});
