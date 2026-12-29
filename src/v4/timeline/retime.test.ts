import { describe, expect, it } from "vitest";
import {
  compileTimeline, frameToTick, mapVideoFrame, mapSourceRangeToPresentation, reorderVideoClips,
  rollVideoCut, setVideoRetime, sourceFrameAtTick, splitVideoClip, trimClip, validateVideoTiming,
  type TimelineDocument,
} from ".";
import { sampleStageFrame, type StageState } from "../stage";
import { compileSubtitles, compileVoiceTracks, subtitleTimelineBasis, type SubtitleDocument } from "../subtitles";

const rate = { num: 30000, den: 1001 }, sourceRate = { num: 24000, den: 1001 };
const t = (fr: number) => frameToTick(fr, rate), src = (fr: number) => frameToTick(fr, sourceRate);
const timeline: TimelineDocument = { version: 1, width: 1280, height: 720, frameRate: rate, audioMode: "tracks", tracks: [
  { id: "v", kind: "video", clips: [
    { id: "a", shotId: "shot-a", takeId: "take-a", assetId: "asset-a", sourceInTick: src(24), sourceOutTick: src(24) + t(150), timelineStartTick: 0 },
    { id: "b", shotId: "shot-b", assetId: "asset-b", sourceInTick: t(8), sourceOutTick: t(8) + t(100), timelineStartTick: t(150) },
  ] },
  { id: "a", kind: "audio", clips: [{ id: "voice", assetId: "audio", sourceInTick: 0, sourceOutTick: 4000, timelineStartTick: t(20) }] },
] };

describe("explicit source/presentation retime", () => {
  it("half and double speed preserve exact mixed-CFR source sampling and cuts", () => {
    const slow = setVideoRetime(timeline, "v", "a", { kind: "speed", num: 1, den: 2 });
    const fast = setVideoRetime(slow, "v", "b", { kind: "speed", num: 2, den: 1 });
    const plan = compileTimeline(fast);
    expect(plan.totalFrames).toBe(350);
    expect(plan.videoSpans.map((span) => span.outputFrames)).toEqual([300, 50]);
    const before = compileTimeline(timeline);
    expect(plan.audioSpans).toEqual(before.audioSpans);
    for (let frame = 0; frame < plan.totalFrames; frame++) {
      const mapping = mapVideoFrame(plan, frame)!;
      if (frame < 300) {
        expect(mapping.sourceTick).toBe(src(24) + t(frame) / 2);
        expect(sourceFrameAtTick(mapping.sourceTick, sourceRate)).toBe(24 + Math.floor(frame * 2 / 5));
      } else {
        expect(mapping.span.clipId).toBe("b");
        expect(mapping.sourceTick).toBe(t(8) + t(frame - 300) * 2);
      }
    }
    expect(mapVideoFrame(plan, 350)).toBeNull();
    expect(mapVideoFrame(plan, 299)?.span.clipId).toBe("a");
    expect(mapVideoFrame(plan, 300)?.span.clipId).toBe("b");
    expect(compileTimeline(timeline)).toEqual(before);
  });
  it("inverse map exactly matches floor sampling for a non-integral rational offset", () => {
    const fractional = compileTimeline(setVideoRetime(timeline, "v", "b", { kind: "speed", num: 2, den: 3 }));
    const span = fractional.videoSpans[1]!;
    const low = span.sourceInTick + t(5) + 1, high = span.sourceInTick + t(40) - 1;
    const mapped = mapSourceRangeToPresentation(span, low, high)!;
    for (let f = span.outputStartFrame; f < span.outputStartFrame + span.outputFrames; f++) {
      const frame = mapVideoFrame(fractional, f)!;
      expect(frame.sourceTick).toBe(span.sourceInTick + Math.floor(t(f-span.outputStartFrame)*2/3));
      expect(frame.timelineTick >= mapped.startTick && frame.timelineTick < mapped.endTick)
        .toBe(frame.sourceTick >= low && frame.sourceTick < high);
    }
  });
  it("hold duration explicit; next cut and untouched absolute sound preserved", () => {
    const frozen = setVideoRetime(timeline, "v", "a", { kind: "hold", outputFrames: 50 });
    const plan = compileTimeline(frozen);
    expect(plan.totalFrames).toBe(150);
    expect(plan.videoSpans[0]?.sourceOutTick).toBe(src(24) + t(150));
    for (let frame = 0; frame < 50; frame++) expect(mapVideoFrame(plan, frame)?.sourceTick).toBe(src(24));
    expect(mapVideoFrame(plan, 50)?.span.clipId).toBe("b");
    expect(plan.audioSpans).toEqual(compileTimeline(timeline).audioSpans);
    expect(compileTimeline(setVideoRetime(frozen, "v", "a"))).toEqual(compileTimeline(timeline));
  });
  it("rejects audible native retime, invalid rational/frame duration and unsupported edit cases", () => {
    const native = { ...timeline, audioMode: "native" as const, tracks: timeline.tracks.slice(0, 1) };
    expect(() => setVideoRetime(native, "v", "a", { kind: "speed", num: 1, den: 2 })).toThrow(/原声/);
    expect(() => setVideoRetime(native, "v", "a", { kind: "hold", outputFrames: 100 })).toThrow(/原声/);
    expect(() => setVideoRetime(timeline, "v", "a", { kind: "speed", num: 0, den: 1 })).toThrow(/正整数/);
    expect(() => setVideoRetime(timeline, "v", "a", { kind: "speed", num: 7, den: 1 })).toThrow();
    expect(() => setVideoRetime(timeline, "v", "a", { kind: "hold", outputFrames: 0 })).toThrow();
    const slow = setVideoRetime(timeline, "v", "a", { kind: "speed", num: 1, den: 2 });
    expect(() => splitVideoClip(slow, "v", "a", 10, "new")).toThrow(/分割/);
    expect(() => rollVideoCut(slow, "v", "a", "b", 1)).toThrow(/滚动/);
    expect(() => validateVideoTiming({ ...compileTimeline(slow).videoSpans[0]!, outputFrames: 150 }, rate)).toThrow(/映射/);
  });
  it("ripple trim and reorder use presentation lengths, not source duration", () => {
    const slow = setVideoRetime(timeline, "v", "a", { kind: "speed", num: 1, den: 2 });
    const trimmed = trimClip(slow, "v", "a", src(24), src(24) + t(100));
    expect(compileTimeline(trimmed).videoSpans[1]?.outputStartFrame).toBe(200);
    const reordered = reorderVideoClips(trimmed, "v", ["b", "a"]);
    expect(compileTimeline(reordered).videoSpans[1]?.outputStartFrame).toBe(100);
    expect(compileTimeline(reordered).totalFrames).toBe(300);
  });
  it("shared stage source-to-performance map follows speed and hold, including mid-motion", () => {
    const state: StageState = { worlds: [{ sceneId: "s", durationTick: t(500), objects: [
      { id: "o", entityId: "e", shape: "box", size: [1,1,1], keyframes: [
        { tick: 0, position: [0,0,0], rotation: [0,0,0] }, { tick: t(500), position: [10,0,0], rotation: [0,0,0] },
      ] },
    ], landmarks: [], cameras: [{ id: "c", name: "camera", fov: 45, keyframes: [
      { tick: 0, position: [0,2,5], target: [0,0,0] },
    ] }] }], bindings: [{ clipId: "a", assetId: "asset-a", shotId: "shot-a", sceneId: "s", cameraId: "c",
      sourceInTick: src(24), sourceOutTick: src(24)+t(150), performanceInTick: t(50), performanceOutTick: t(200) }] };
    const slow = compileTimeline(setVideoRetime(timeline, "v", "a", { kind: "speed", num: 1, den: 2 }));
    const hold = compileTimeline(setVideoRetime(timeline, "v", "a", { kind: "hold", outputFrames: 150 }));
    expect(sampleStageFrame(state, slow, 150)?.performanceTick).toBe(t(125));
    expect(sampleStageFrame(state, hold, 100)?.performanceTick).toBe(t(50));
  });
  it("source-anchored subtitle inverse map uses same ticks and voice alignment is blocked", () => {
    const subtitles: SubtitleDocument = { version: 1, language: "zh", lines: [{
      id: "line", beatId: "beat", shotId: "shot-a", takeId: "take-a", originClipId: "a", videoAssetId: "asset-a",
      sourceInTick: src(24) + t(20), sourceOutTick: src(24) + t(60), sourceText: "你好。",
      variants: [{ language: "zh", revision: 0, manual: true, text: "你好。", voice: { assetId: "audio", sourceInTick: 0, sourceOutTick: 4000 } }],
    }] };
    const slow = compileTimeline(setVideoRetime(timeline, "v", "a", { kind: "speed", num: 1, den: 2 }));
    const fast = compileTimeline(setVideoRetime(timeline, "v", "a", { kind: "speed", num: 2, den: 1 }));
    const cue = compileSubtitles(subtitles, slow);
    expect(cue.cues[0]).toMatchObject({ startTick: t(40), endTick: t(120) });
    expect(cue.issues.some((item) => item.code === "retimed-cue")).toBe(true);
    expect(compileSubtitles(subtitles, fast).cues[0]).toMatchObject({ startTick: t(10), endTick: t(30) });
    expect(subtitleTimelineBasis(slow)).not.toBe(subtitleTimelineBasis(fast));
    expect(() => compileVoiceTracks(subtitles, slow, [{ id: "audio", kind: "audio", durationTick: 4000 }])).toThrow(/配音/);
    const hold = compileTimeline(setVideoRetime(timeline, "v", "a", { kind: "hold", outputFrames: 150 }));
    expect(compileSubtitles(subtitles, hold).cues).toEqual([]);
    expect(subtitleTimelineBasis(hold)).not.toBe(subtitleTimelineBasis(compileTimeline(timeline)));
    expect(mapSourceRangeToPresentation(hold.videoSpans[0]!, src(24), src(24)+1)).toMatchObject({ startTick: 0, endTick: t(150) });
  });
});
