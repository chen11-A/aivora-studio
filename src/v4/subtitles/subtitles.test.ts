import { describe, expect, it } from "vitest";
import { compileTimeline, frameToTick, splitVideoClip, rollVideoCut, trimClip, reorderVideoClips, type TimelineDocument } from "../timeline";
import { compileSubtitles, compileVoiceTracks, exportAss, exportSrt, parseAss, parseSrt, selectSubtitleLanguage, setSubtitleVariant, subtitleTimelineBasis, type SubtitleDocument } from ".";

const rate = { num: 24000, den: 1001 };
const t = (frame: number) => frameToTick(frame, rate);
const timeline: TimelineDocument = { version: 1, audioMode: "tracks", width: 1280, height: 720, frameRate: rate, tracks: [
  { id: "v", kind: "video", clips: [
    { id: "one", shotId: "shot", takeId: "take", assetId: "video", sourceInTick: t(12), sourceOutTick: t(132), timelineStartTick: 0 },
    { id: "repeat", shotId: "shot", takeId: "take", assetId: "video", sourceInTick: t(12), sourceOutTick: t(132), timelineStartTick: t(120) },
  ] },
] };
const doc: SubtitleDocument = { version: 1, language: "zh-CN", lines: [{
  id: "line-1", beatId: "beat-1", shotId: "shot", takeId: "take", originClipId: "one", videoAssetId: "video",
  sourceInTick: t(24), sourceOutTick: t(72), sourceText: "钥匙在桌上。",
  variants: [
    { text: "钥匙在桌上。", language: "zh-CN", revision: 0, manual: true },
    { text: "The key is on the table.", language: "en-US", revision: 0, manual: false },
  ],
}] };

describe("source-anchored subtitles", () => {
  it("uses occurrence not same shot/asset reuse; exact take identity; preserves language text", () => {
    const plan = compileTimeline(timeline);
    const captions = compileSubtitles(doc, plan);
    expect(captions.cues).toHaveLength(1);
    expect(captions.cues[0]).toMatchObject({ clipId: "one", startTick: t(12), endTick: t(60), text: "钥匙在桌上。" });
    const english = compileSubtitles(selectSubtitleLanguage(doc, "en-US"), plan);
    expect(english.cues[0]?.text).toBe("The key is on the table.");
    expect(doc.lines[0]?.sourceText).toBe("钥匙在桌上。");
    const replaced = { ...timeline, tracks: [{ ...timeline.tracks[0]!, clips: [{ ...timeline.tracks[0]!.clips[0]!, takeId: "other" }, timeline.tracks[0]!.clips[1]!] }] };
    expect(compileSubtitles(doc, compileTimeline(replaced)).issues[0]?.code).toBe("missing-anchor");
    expect(subtitleTimelineBasis(plan)).not.toBe(subtitleTimelineBasis(compileTimeline(replaced)));
  });
  it("split coalesces adjoining fragments; reorder moves cue; ripple/roll update from source", () => {
    const plan = compileTimeline(timeline);
    const split = compileTimeline(splitVideoClip(timeline, "v", "one", 30, "split"));
    expect(compileSubtitles(doc, split).cues).toEqual(compileSubtitles(doc, plan).cues);
    const reordered = compileTimeline(reorderVideoClips(timeline, "v", ["repeat", "one"]));
    expect(compileSubtitles(doc, reordered).cues[0]?.startTick).toBe(t(132));
    expect(subtitleTimelineBasis(reordered)).not.toBe(subtitleTimelineBasis(plan));
    const trimmed = compileTimeline(trimClip(timeline, "v", "one", t(30), t(132)));
    const shortened = compileSubtitles(doc, trimmed);
    expect(shortened.cues[0]?.startTick).toBe(0);
    expect(shortened.issues.some((issue) => issue.code === "trimmed-cue")).toBe(true);
    const rolled = compileTimeline(rollVideoCut(timeline, "v", "one", "repeat", -8));
    expect(compileSubtitles(doc, rolled).cues[0]?.startTick).toBe(t(12));
    expect(doc.lines[0]?.sourceInTick).toBe(t(24));
  });
  it("does not permit stale or automatic overwrite of actual manual version", () => {
    const first = doc.lines[0]!.variants[0]!;
    expect(() => setSubtitleVariant(doc, "line-1", { ...first, revision: 1, text: "错", manual: false }, 0)).toThrow(/人工/);
    expect(() => setSubtitleVariant(doc, "line-1", { ...first, revision: 1, text: "错" }, 1)).toThrow(/修订/);
    const changed = setSubtitleVariant(doc, "line-1", { ...first, revision: 1, text: "钥匙在桌面。" }, 0);
    expect(changed.lines[0]?.sourceText).toBe(doc.lines[0]?.sourceText);
    expect(compileSubtitles(changed, compileTimeline(timeline)).cues[0]?.text).toBe("钥匙在桌面。");
    expect(compileSubtitles(selectSubtitleLanguage(doc, "fr"), compileTimeline(timeline)).issues[0]?.code).toBe("missing-variant");
  });
  it("validates true audio measured range, refuses overlong voice or clipped source", () => {
    const line = doc.lines[0]!, variant = line.variants[0]!;
    const voiceDoc = setSubtitleVariant(doc, line.id, { ...variant, revision: 1, voice: {
      assetId: "voice", sourceInTick: 0, sourceOutTick: 240_000,
    } }, 0);
    const assets = [{ id: "voice", kind: "audio", durationTick: 240_000 }];
    const plan = compileTimeline(timeline);
    expect(() => compileVoiceTracks(voiceDoc, plan, [])).toThrow(/实测/);
    const tracks = compileVoiceTracks(voiceDoc, plan, assets);
    expect(tracks[0]?.clips[0]).toMatchObject({ assetId: "voice", timelineStartTick: t(12), audioRole: "dialogue" });
    expect(() => compileVoiceTracks(voiceDoc, compileTimeline(trimClip(timeline, "v", "one", t(30), t(132))), assets)).toThrow(/复核/);
    const tooLong = setSubtitleVariant(voiceDoc, line.id, { ...variant, revision: 2, voice: {
      assetId: "voice", sourceInTick: 0, sourceOutTick: 720_000,
    } }, 1);
    expect(() => compileVoiceTracks(tooLong, plan, [{ ...assets[0]!, durationTick: 720_000 }])).toThrow(/超出字幕/);
  });
});

describe("subtitle formats, frame boundaries and diagnostics", () => {
  it("SRT and ASS multilingual text round trips with exact membership of output frames", () => {
    const plan = compileTimeline(timeline);
    for (const language of ["zh-CN", "en-US"]) {
      const result = compileSubtitles(selectSubtitleLanguage(doc, language), plan);
      const expected = result.cues[0]!;
      for (const timed of [parseSrt(exportSrt(result)), parseAss(exportAss(result, { width: 1280, height: 720 }))]) {
        expect(timed[0]?.text).toBe(expected.text);
        for (let frame = 0; frame < plan.totalFrames; frame++) {
          const tick = t(frame);
          expect(tick >= timed[0]!.startTick && tick < timed[0]!.endTick).toBe(tick >= expected.startTick && tick < expected.endTick);
        }
      }
    }
  });
  it("detects overlaps and flags fast/long lines; blocks export on errors", () => {
    const line = doc.lines[0]!;
    const expanded = { ...doc, lines: [line, { ...line, id: "other", variants: [
      { language: "zh-CN", revision: 0, manual: true, text: "需要阅读非常多非常多非常多非常多非常多非常多非常多的字幕内容" },
    ] }] };
    const plan = compileSubtitles(expanded, compileTimeline(timeline));
    expect(plan.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining(["overlap", "reading-speed", "safe-area"]));
    expect(() => exportSrt(plan)).toThrow(/错误/);
    expect(() => exportAss(plan, { width: 1280, height: 720 })).toThrow(/错误/);
  });
  it("rejects malformed timecode and arbitrary ASS drawing or effect tags", () => {
    expect(() => parseSrt("1\n00:00:02,000 --> 00:00:01,000\n错")).toThrow();
    expect(() => parseAss("[Events]\nFormat: Start, End, Text\nDialogue: 0:00:00.00,0:00:01.00,{\\p1}drawing")).toThrow(/标签/);
    const changed = setSubtitleVariant(doc, "line-1", { ...doc.lines[0]!.variants[0]!, revision: 1, text: "{\\pos(1,1)}text" }, 0);
    expect(() => exportAss(compileSubtitles(changed, compileTimeline(timeline)), { width: 1280, height: 720 })).toThrow(/控制字符/);
  });
});
