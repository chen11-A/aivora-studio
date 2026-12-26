import { describe, expect, it } from "vitest";
import { ProjectWorkspaceSchema } from "@shared/types/domain";
import { previewSegmentPosition, previewTimelineSnapshotKey, rehearsalScope, type EpisodePreviewTimeline } from "@shared/preview-timeline";
import { isDetailFrame, rehearsalSources, singleShotRehearsal, verifiedTrialPlan } from "./alternate-rehearsal";

function source() {
  const stamp = "2026-12-26T01:00:00Z";
  const ws = ProjectWorkspaceSchema.parse({
    dirPath: "test", project: { id: "p", name: "本剧", createdAt: stamp, updatedAt: stamp },
    episodes: [{ id: "e", projectId: "p", orderIndex: 0, title: "第一集", scriptText: "", updatedAt: stamp }],
    assets: [], scenes: [], jobs: [],
    shots: [{
      id: "s", sceneId: "scene", episodeId: "e", orderIndex: 0, title: "取信", updatedAt: stamp,
      selectedVideoTakeId: "v5", nativeAudioEnabled: false, durationSec: 7, trimInSec: 1, trimOutSec: 7,
      playbackRate: 2, freezeTailSec: 1, preservedNativeAudio: {
        mediaPath: "assets/old.mp4", mediaSha256: "a".repeat(64), sourceVersionNumber: 2, trimOutSec: 4,
      },
    }],
    takes: [{ id: "v5", versionNumber: 5, shotId: "s", kind: "video", mediaPath: "assets/selected.mp4",
      mediaSha256: "b".repeat(64), hasAudio: false, createdAt: stamp }],
  });
  const shot = ws.shots[0]!;
  const timeline: EpisodePreviewTimeline = {
    projectId: "p", episodeId: "e", snapshotKey: previewTimelineSnapshotKey(ws, "e"), totalDurationSec: 30,
    windows: [{ shotId: "s", index: 3, startSec: 18.4, endSec: 22.4, durationSec: 4,
      visualTakeId: "v5", speechTakeId: null, spokenDurationSec: null, speechOffsetSec: 0,
      trimInSec: 1, trimOutSec: 7, activePlaybackSec: 3, playbackRate: 2,
      lastIncludedVideoTimeSec: 6.96, freezeTailSec: 1,
      outgoingTransition: { type: "dissolve", durationSec: 0.4, overlapReductionSec: 0.4, audioCrossfadeMs: 400 },
    }],
    cues: [{ startSec: 18.4, endSec: 20.1, text: "停" }],
  };
  return { ws, shot, timeline };
}

describe("single-transport local rehearsal", () => {
  it("does not mount a plain editor reply or a verification for another shot", () => {
    const { ws, shot, timeline } = source();
    const reply = { ok: true as const, timeline };
    expect(() => verifiedTrialPlan(ws, shot, reply)).toThrow(/本机文件/);
    expect(() => verifiedTrialPlan(ws, shot, { ...reply, verifiedRehearsalScope: rehearsalScope(ws, "e", "other") }))
      .toThrow(/本机文件/);
    expect(verifiedTrialPlan(ws, shot, { ...reply, verifiedRehearsalScope: rehearsalScope(ws, "e", "s") })
      .sources.visual.id).toBe("v5");
  });

  it("reverses the crop at the same cut without changing source frames, original sound or the saved timeline", () => {
    const { ws, shot, timeline } = source();
    const before = JSON.stringify([ws, timeline]);
    const { clip, window, duration, start, pivot, sources } = singleShotRehearsal(ws, shot, timeline);
    expect(start).toBe(18.4);
    expect(duration).toBeCloseTo(4);
    expect(pivot).toBeCloseTo(1.7);
    expect(clip.windows).toEqual([window]);
    expect(window.outgoingTransition).toBeNull();
    expect(sources.sound).toBe("保留原声 V2");
    expect(sources.preserved?.mediaPath).toBe("assets/old.mp4");
    expect(previewSegmentPosition(window, 1).sourceVideoTimeSec).toBe(3);
    expect(previewSegmentPosition(window, 3.1).inFreezeTail).toBe(true);
    for (const t of [0, pivot! - 0.01, pivot!, duration]) {
      expect(isDetailFrame("A", t, pivot!)).toBe(t >= pivot!);
      expect(isDetailFrame("B", t, pivot!)).toBe(t < pivot!);
    }
    expect(JSON.stringify([ws, timeline])).toBe(before);
  });

  it("keeps elapsed early dialogue when moving the window to zero", () => {
    const { ws, shot, timeline } = source();
    Object.assign(shot, { dialogue: "听", audioJcutSec: -0.4, selectedSpeechTakeId: "vo", speechOffsetSec: 1 });
    ws.takes.push({ ...ws.takes[0]!, id: "vo", kind: "speech", mediaPath: "takes/voice.wav",
      promptSnapshot: "[voice:alloy] 听", hasAudio: true });
    timeline.snapshotKey = previewTimelineSnapshotKey(ws, "e");
    Object.assign(timeline.windows[0]!, { speechTakeId: "vo", spokenDurationSec: 2, speechOffsetSec: 1 });
    const { window } = singleShotRehearsal(ws, shot, timeline);
    expect(window.speechOffsetSec).toBeCloseTo(1.4);
    expect(window.spokenDurationSec).toBeCloseTo(1.6);
  });

  it("never falls back to the latest, rejected, placeholder or external visual", () => {
    const { ws, shot } = source();
    const take = ws.takes[0]!;
    expect(() => rehearsalSources(ws, { ...shot, selectedVideoTakeId: null })).toThrow(/采用/);
    take.rejected = true;
    expect(() => rehearsalSources(ws, shot)).toThrow(/采用/);
    take.rejected = false;
    for (const path of ["assets/preview.svg", "../other.mp4", "https://example.invalid/test.mp4"]) {
      take.mediaPath = path;
      expect(() => rehearsalSources(ws, shot)).toThrow(/本剧/);
    }
  });

  it("discloses silence and stops when saved selection or snapshot drift", () => {
    const { ws, shot, timeline } = source();
    expect(rehearsalSources(ws, { ...shot, preservedNativeAudio: null }).sound).toContain("静音");
    timeline.windows[0]!.visualTakeId = "other";
    expect(() => singleShotRehearsal(ws, shot, timeline)).toThrow(/选版/);
    shot.trimInSec = 2;
    expect(() => singleShotRehearsal(ws, shot, timeline)).toThrow(/保存/);
  });
});
