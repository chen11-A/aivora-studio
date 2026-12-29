import { describe, expect, it } from "vitest";
import {
  appendAudioClip, compileTimeline, frameToTick, mapVideoFrame, moveAudioClip,
  rollVideoCut, setAudioGain, setVideoAudio, sourceFrameAtTick, splitVideoClip,
  trimClip, validateAudioOwnership, type TimelineClip, type TimelineDocument,
} from ".";

const fps = { num: 30, den: 1 };
const ft = (frame: number) => frameToTick(frame, fps);
const sourceFps = { num: 24000, den: 1001 };
const lengths = [180, 150, 270, 180, 240, 210, 300, 270];
function nativeDoc(): TimelineDocument {
  let start = 0;
  const clips = lengths.map((length, i): TimelineClip => {
    const source = frameToTick(100 + 20 * i, sourceFps);
    const clip = { id: `clip-${i}`, assetId: `asset-${i % 2}`, shotId: `shot-${i}`,
      sourceInTick: source, sourceOutTick: source + ft(length), timelineStartTick: ft(start) };
    start += length;
    return clip;
  });
  return { version: 1, width: 1920, height: 1080, frameRate: fps, tracks: [{ id: "v", kind: "video", clips }] };
}
function mixedDoc(): TimelineDocument {
  const source = nativeDoc();
  return { ...source, audioMode: "mixed", tracks: [{ ...source.tracks[0]!,
    clips: source.tracks[0]!.clips.map((clip, i) => ({ ...clip, audio: {
      participation: i === 0 ? "clean-ambient" : "mute", gain: 0.5,
    } })) }] };
}
const dialog: TimelineClip = { id: "voice", assetId: "voice-a", sourceInTick: 0, sourceOutTick: ft(20),
  timelineStartTick: ft(170), audioRole: "dialogue", gain: 0.75 };

describe("Phase 2 exact scene/source mapping", () => {
  it("maps all seven joins in a 60s eight-shot mixed-source sequence", () => {
    const plan = compileTimeline(nativeDoc());
    expect(plan.totalFrames).toBe(1800);
    expect(plan.totalTicks).toBe(14_400_000);
    expect(plan.totalAudioSamples48k).toBe(2_880_000);
    let start = 0;
    for (let i = 0; i < lengths.length; i++) {
      const end = start + lengths[i]!;
      const sourceIn = frameToTick(100 + 20 * i, sourceFps);
      const first = mapVideoFrame(plan, start)!;
      const last = mapVideoFrame(plan, end - 1)!;
      expect(first.sourceTick).toBe(sourceIn);
      expect(first.span.shotId).toBe(`shot-${i}`);
      expect(last.sourceTick).toBe(sourceIn + ft(lengths[i]! - 1));
      expect(sourceFrameAtTick(last.sourceTick, sourceFps))
        .toBe(100 + 20 * i + Math.floor((lengths[i]! - 1) * 8000 / 10010));
      if (i < lengths.length - 1) {
        expect(mapVideoFrame(plan, end)?.span.clipId).toBe(`clip-${i + 1}`);
        expect(mapVideoFrame(plan, end + 1)?.sourceTick)
          .toBe(frameToTick(120 + 20 * i, sourceFps) + ft(1));
      }
      start = end;
    }
    expect(mapVideoFrame(plan, 1800)).toBeNull();
  });
  it("split is source-identical and preserves shot binding across a new occurrence", () => {
    const doc = nativeDoc();
    const before = compileTimeline(doc);
    const after = compileTimeline(splitVideoClip(doc, "v", "clip-0", 70, "slot-new"));
    expect(after.totalTicks).toBe(before.totalTicks);
    for (let i = 0; i < before.totalFrames; i++) {
      const a = mapVideoFrame(before, i)!, b = mapVideoFrame(after, i)!;
      expect([b.span.assetId, b.span.shotId, b.sourceTick]).toEqual([a.span.assetId, a.span.shotId, a.sourceTick]);
    }
    expect(mapVideoFrame(after, 70)?.span.clipId).toBe("slot-new");
    expect(() => splitVideoClip(doc, "v", "clip-0", 180, "new")).toThrow(/内部/);
    expect(() => splitVideoClip(doc, "v", "clip-0", 70, "clip-1")).toThrow(/重复/);
  });
  it("roll edits both neighboring ranges atomically and leaves the total/other repeated placement", () => {
    const doc = nativeDoc();
    const before = compileTimeline(doc);
    const after = compileTimeline(rollVideoCut(doc, "v", "clip-0", "clip-1", 7));
    expect(after.totalTicks).toBe(before.totalTicks);
    expect(after.videoSpans[0]?.outputFrames).toBe(187);
    expect(after.videoSpans[1]?.sourceInTick).toBe(before.videoSpans[1]!.sourceInTick + ft(7));
    expect(after.videoSpans.slice(2)).toEqual(before.videoSpans.slice(2));
    expect(() => rollVideoCut(doc, "v", "clip-0", "clip-2", 1)).toThrow(/相邻/);
    expect(() => rollVideoCut(doc, "v", "clip-0", "clip-1", -181)).toThrow();
    expect(compileTimeline(doc)).toEqual(before);
  });
});

describe("Phase 2 ownership and absolute audio", () => {
  it("mixes confirmed ambient and dialogue, with independent pre-lap and exact gain", () => {
    const doc = appendAudioClip(mixedDoc(), "d", dialog);
    const plan = compileTimeline(doc);
    expect(plan.videoSpans[0]?.nativeAudio).toEqual({ participation: "clean-ambient", gain: 0.5 });
    expect(plan.videoSpans[1]?.nativeAudio).toBeUndefined();
    expect(plan.audioSpans[0]).toMatchObject({ timelineStartTick: ft(170), timelineEndTick: ft(190), role: "dialogue", gain: 0.75 });
    const moved = moveAudioClip(doc, "d", "voice", ft(175));
    expect(compileTimeline(moved).audioSpans[0]?.timelineEndTick).toBe(ft(195));
    expect(compileTimeline(setAudioGain(moved, "d", "voice", 0.25)).audioSpans[0]?.gain).toBe(0.25);
    expect(() => setAudioGain(doc, "d", "voice", NaN)).toThrow(/音量/);
    expect(() => moveAudioClip(doc, "d", "voice", ft(1790))).toThrow(/超出画面/);
    const rippled = trimClip(doc, "v", "clip-0", doc.tracks[0]!.clips[0]!.sourceInTick,
      doc.tracks[0]!.clips[0]!.sourceOutTick - ft(1));
    expect(compileTimeline(rippled).audioSpans).toEqual(plan.audioSpans);
  });
  it("rejects hidden mixed-source doubling and requires the actual explicit choice", () => {
    const doc = appendAudioClip(mixedDoc(), "d", dialog);
    expect(() => setVideoAudio(doc, "v", "clip-0", { participation: "native-mix" })).toThrow(/独立对白/);
    const replacement = setVideoAudio(doc, "v", "clip-0", { participation: "replace" });
    expect(compileTimeline(replacement).videoSpans[0]?.nativeAudio).toBeUndefined();
    const sameAsset = { ...dialog, assetId: "asset-0", audioRole: "ambience" as const };
    expect(() => appendAudioClip(mixedDoc(), "a", sameAsset)).toThrow(/重复播放/);
    expect(() => appendAudioClip(mixedDoc(), "a", { ...dialog, audioRole: undefined })).toThrow(/明确/);
    expect(() => compileTimeline({ ...nativeDoc(), audioMode: "mixed" })).toThrow(/音频归属/);
    const plan = compileTimeline(doc);
    expect(() => validateAudioOwnership({ ...plan, videoSpans: [{ ...plan.videoSpans[0]!,
      nativeAudio: { participation: "native-mix", gain: 1 } }, ...plan.videoSpans.slice(1)] })).toThrow(/独立对白/);
  });
  it("permits J cut from a video asset before that picture, but rejects duplicate overlap", () => {
    const audio: TimelineClip = { ...dialog, assetId: "asset-1", audioRole: "ambience", sourceInTick: ft(5),
      sourceOutTick: ft(15), timelineStartTick: ft(170) };
    const doc = appendAudioClip(mixedDoc(), "premix", audio);
    expect(compileTimeline(doc).audioSpans[0]?.timelineEndTick).toBe(ft(180));
    expect(() => appendAudioClip(doc, "duplicate", { ...audio, id: "copy" })).toThrow(/重复播放/);
    const secondNative = setVideoAudio(doc, "v", "clip-1", { participation: "clean-ambient" });
    expect(() => moveAudioClip(secondNative, "premix", audio.id, ft(175))).toThrow(/重复播放/);
  });
  it("legacy defaults remain identical in audio meaning", () => {
    const doc = nativeDoc();
    expect(compileTimeline(doc).videoSpans.every((span) => span.nativeAudio?.participation === "native-mix")).toBe(true);
    const tracks = { ...doc, audioMode: "tracks" as const };
    expect(compileTimeline(tracks).videoSpans.every((span) => !span.nativeAudio)).toBe(true);
    expect(() => appendAudioClip(doc, "d", dialog)).toThrow(/明确选择/);
  });
});
