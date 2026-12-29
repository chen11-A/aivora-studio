import { describe, expect, it } from "vitest";
import {
  AUDIO_SAMPLE_RATE,
  TICKS_PER_SECOND,
  appendVideoClip,
  audioSampleAtOrAfterTick,
  compileTimeline,
  frameToTick,
  mapVideoFrame,
  reorderVideoClips,
  secondsToTicks,
  sourceFrameAtTick,
  ticksPerFrame,
  ticksToSeconds,
  trimClip,
  type TimelineClip,
  type TimelineDocument,
} from "./index";

const cinema = { num: 24000, den: 1001 };
const delivery = { num: 30000, den: 1001 };
const ft = (frame: number): number => frameToTick(frame, delivery);
const srcA = (frame: number): number => frameToTick(frame, cinema);

function clip(
  id: string,
  assetId: string,
  sourceInTick: number,
  outputFrames: number,
  outputStartFrame: number,
): TimelineClip {
  return {
    id,
    assetId,
    sourceInTick,
    sourceOutTick: sourceInTick + ft(outputFrames),
    timelineStartTick: ft(outputStartFrame),
  };
}

function fixture(): TimelineDocument {
  // Two scenes/four placements for Phase 0. Later reuse of A is intentional:
  // placement identity must be independent from the asset identity.
  return {
    version: 1,
    frameRate: delivery,
    width: 1280,
    height: 720,
    tracks: [{
      id: "picture",
      kind: "video",
      clips: [
        clip("scene1-a", "asset-a", srcA(24), 150, 0),
        clip("scene1-b", "asset-b", ft(8), 45, 150),
        clip("scene2-a", "asset-a", srcA(100), 60, 195),
        clip("scene2-b", "asset-b", ft(90), 30, 255),
      ],
    }],
  };
}

function explicitAudio(document: TimelineDocument): TimelineDocument {
  return {
    ...document,
    audioMode: "tracks",
    tracks: [
      ...document.tracks,
      {
        id: "sound",
        kind: "audio",
        clips: [{
          id: "marker",
          assetId: "wav",
          sourceInTick: 0,
          sourceOutTick: 24_000,
          timelineStartTick: ft(145),
        }],
      },
    ],
  };
}

describe("exact integer time contract", () => {
  it.each([
    [24, 1, 10_000],
    [25, 1, 9_600],
    [30, 1, 8_000],
    [60, 1, 4_000],
    [24000, 1001, 10_010],
    [30000, 1001, 8_008],
    [60000, 1001, 4_004],
  ])("represents %i/%i with exactly %i ticks", (num, den, expected) => {
    expect(ticksPerFrame({ num, den })).toBe(expected);
    expect(frameToTick(1000, { num, den })).toBe(1000 * expected);
  });

  it("preserves the 29.97 and PCM anchor", () => {
    expect(ft(150)).toBe(1_201_200);
    expect(ticksToSeconds(ft(150))).toBe(5.005);
    expect(audioSampleAtOrAfterTick(ft(150))).toBe(240_240);
    expect(audioSampleAtOrAfterTick(ft(145))).toBe(232_232);
    expect(AUDIO_SAMPLE_RATE).toBe(48_000);
    expect(secondsToTicks(5.005)).toBe(ft(150));
  });

  it("uses sample start timestamps and keeps fractional boundaries gap-free", () => {
    expect(audioSampleAtOrAfterTick(ft(1))).toBe(1602);
    expect(audioSampleAtOrAfterTick(ft(2))).toBe(3204);
    expect(audioSampleAtOrAfterTick(0)).toBe(0);
  });

  it("allows a rational CFR source even if its frame period is not a whole tick", () => {
    expect(sourceFrameAtTick(TICKS_PER_SECOND, { num: 29, den: 1 })).toBe(29);
    expect(sourceFrameAtTick(TICKS_PER_SECOND - 1, { num: 29, den: 1 })).toBe(28);
    expect(() => ticksPerFrame({ num: 29, den: 1 })).toThrow(/精确/);
  });

  it("rejects fractional/negative/overflow ticks and invalid frame rates", () => {
    expect(() => frameToTick(0.5, delivery)).toThrow();
    expect(() => frameToTick(Number.MAX_SAFE_INTEGER, delivery)).toThrow();
    expect(() => ticksPerFrame({ num: 0, den: 1 })).toThrow();
    expect(() => secondsToTicks(Infinity)).toThrow();
    expect(() => sourceFrameAtTick(-1, cinema)).toThrow();
  });
});

describe("immutable compiled timing", () => {
  it("maps the actual source identities at a mixed-rate hard join 149/150/151", () => {
    const plan = compileTimeline(fixture());
    const expected = [
      { out: 149, assetId: "asset-a", clipId: "scene1-a", sourceFrame: 143, fps: cinema },
      { out: 150, assetId: "asset-b", clipId: "scene1-b", sourceFrame: 8, fps: delivery },
      { out: 151, assetId: "asset-b", clipId: "scene1-b", sourceFrame: 9, fps: delivery },
    ];
    for (const row of expected) {
      const found = mapVideoFrame(plan, row.out)!;
      expect(found.timelineTick).toBe(ft(row.out));
      expect(found.span.assetId).toBe(row.assetId);
      expect(found.span.clipId).toBe(row.clipId);
      expect(sourceFrameAtTick(found.sourceTick, row.fps)).toBe(row.sourceFrame);
      expect(found.sourceTick).toBeLessThan(found.span.sourceOutTick);
    }
    expect(plan.totalFrames).toBe(285);
    expect(plan.totalTicks).toBe(ft(285));
    expect(plan.totalAudioSamples48k).toBe(456_456);
    expect(mapVideoFrame(plan, plan.totalFrames)).toBeNull();
    expect(Object.isFrozen(plan.videoSpans[0])).toBe(true);
    expect(Object.isFrozen(plan.videoSpans)).toBe(true);
  });

  it("accepts a new empty timeline but has no presentable frame", () => {
    const doc: TimelineDocument = { ...fixture(), tracks: [] };
    const plan = compileTimeline(doc);
    expect(plan.totalFrames).toBe(0);
    expect(plan.totalAudioSamples48k).toBe(0);
    expect(mapVideoFrame(plan, 0)).toBeNull();
    const added = appendVideoClip(doc, "picture", {
      id: "first", assetId: "asset-a", sourceInTick: 0, sourceOutTick: ft(15),
    });
    expect(compileTimeline(added).totalFrames).toBe(15);
    expect(doc.tracks).toHaveLength(0);
  });

  it("does not accept source/timeline range errors, wrong placement order or duplicate IDs", () => {
    const doc = fixture();
    const sourceClips = doc.tracks[0]!.clips;
    const withClips = (clips: readonly TimelineClip[]): TimelineDocument => ({
      ...doc,
      tracks: [{ ...doc.tracks[0]!, clips }],
    });
    expect(() => compileTimeline(withClips([{ ...sourceClips[0]!, timelineStartTick: 1 }, ...sourceClips.slice(1)])))
      .toThrow(/无缝连接/);
    expect(() => compileTimeline(withClips([{ ...sourceClips[0]!, sourceOutTick: sourceClips[0]!.sourceOutTick - 1 }, ...sourceClips.slice(1)])))
      .toThrow(/未对齐/);
    expect(() => compileTimeline(withClips([{ ...sourceClips[0]!, sourceInTick: sourceClips[0]!.sourceOutTick }, ...sourceClips.slice(1)])))
      .toThrow(/非空/);
    expect(() => compileTimeline(withClips([sourceClips[0]!, { ...sourceClips[1]!, id: sourceClips[0]!.id }, ...sourceClips.slice(2)])))
      .toThrow(/重复/);
    expect(() => compileTimeline(withClips([...sourceClips].reverse()))).toThrow(/无缝连接/);
  });

  it("rejects implicit native and explicit duplication, non-grid audio and unsupported overlays", () => {
    const doc = explicitAudio(fixture());
    expect(() => compileTimeline({ ...doc, audioMode: "native" })).toThrow(/明确选择/);
    const marker = doc.tracks[1]!.clips[0]!;
    expect(() => compileTimeline({
      ...doc, tracks: [doc.tracks[0]!, { ...doc.tracks[1]!, clips: [{ ...marker, timelineStartTick: marker.timelineStartTick + 1 }] }],
    })).toThrow(/未对齐/);
    expect(() => compileTimeline({
      ...doc, tracks: [doc.tracks[0]!, { ...doc.tracks[1]!, clips: [marker, { ...marker, id: "overlap", timelineStartTick: ft(145) + 5 }] }],
    })).toThrow(/不可重叠/);
    expect(() => compileTimeline({
      ...doc, tracks: [...doc.tracks, { id: "overlay", kind: "video", clips: [] }],
    })).toThrow(/一个主画面/);
    const plan = compileTimeline(doc);
    expect(plan.audioMode).toBe("tracks");
    expect(plan.audioSpans[0]!.timelineStartTick).toBe(ft(145));
    expect(audioSampleAtOrAfterTick(plan.audioSpans[0]!.timelineStartTick)).toBe(232_232);
  });
});

describe("non-destructive placement editing", () => {
  it("ripples trim; original and later repeated asset placement stay unchanged", () => {
    const original = explicitAudio(fixture());
    const serialized = JSON.stringify(original);
    const before = compileTimeline(original);
    const shortened = trimClip(original, "picture", "scene1-a", srcA(24), srcA(24) + ft(140));
    const plan = compileTimeline(shortened);
    expect(plan.totalFrames).toBe(275);
    expect(plan.videoSpans[1]!.outputStartFrame).toBe(140);
    expect(plan.videoSpans[2]!.outputStartFrame).toBe(185);
    expect(plan.videoSpans[2]!.assetId).toBe("asset-a");
    expect(plan.videoSpans[2]!.sourceInTick).toBe(before.videoSpans[2]!.sourceInTick);
    expect(plan.videoSpans[2]!.sourceOutTick).toBe(before.videoSpans[2]!.sourceOutTick);
    expect(plan.audioSpans).toEqual(before.audioSpans);
    expect(JSON.stringify(original)).toBe(serialized);
    // Core history can restore the unchanged value, no new timeline history needed.
    expect(compileTimeline(JSON.parse(serialized))).toEqual(before);
  });

  it("reorders by exact IDs, no duplicate or retake fan-out", () => {
    const doc = fixture();
    const next = reorderVideoClips(doc, "picture", ["scene1-b", "scene1-a", "scene2-b", "scene2-a"]);
    const plan = compileTimeline(next);
    expect(plan.videoSpans.map((span) => span.clipId)).toEqual(["scene1-b", "scene1-a", "scene2-b", "scene2-a"]);
    expect(plan.videoSpans.map((span) => span.outputStartFrame)).toEqual([0, 45, 195, 225]);
    expect(plan.totalFrames).toBe(285);
    expect(() => reorderVideoClips(doc, "picture", ["scene1-a", "scene1-a", "scene2-a", "scene2-b"]))
      .toThrow(/仅一次/);
  });

  it("rejects trim that would silently destroy explicit audio", () => {
    const source = fixture();
    const withTailAudio: TimelineDocument = {
      ...source, audioMode: "tracks", tracks: [
        ...source.tracks,
        { id: "voice", kind: "audio", clips: [{
          id: "last-word", assetId: "pcm", sourceInTick: 0, sourceOutTick: ft(5), timelineStartTick: ft(280),
        }] },
      ],
    };
    expect(() => trimClip(withTailAudio, "picture", "scene1-a", srcA(24), srcA(24) + ft(149)))
      .toThrow(/超出画面/);
    expect(compileTimeline(withTailAudio).totalFrames).toBe(285);
  });
});
