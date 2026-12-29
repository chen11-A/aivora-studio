import { describe, expect, it } from "vitest";
import { compileTimeline, frameToTick, mapVideoFrame, reorderVideoClips, rollVideoCut, setVideoRetime,
  setVideoTransition, splitVideoClip, trimClip, validateTransitions, type TimelineDocument } from ".";
import { sampleStageContributors, sampleStageFrame, type StageState } from "../stage";
import { compileSubtitles, subtitleTimelineBasis, type SubtitleDocument } from "../subtitles";

const rate = { num: 30, den: 1 }, ft = (f: number) => frameToTick(f, rate);
const lengths = [180, 150, 270, 180, 240, 210, 300, 270];
function document(mode: "native" | "tracks" = "native"): TimelineDocument {
  let start = 0;
  const clips = lengths.map((length, i) => {
    const value = { id: `clip-${i}`, shotId: `shot-${i}`, assetId: `asset-${i%2}`,
      timelineStartTick: ft(start), sourceInTick: ft(10+i), sourceOutTick: ft(10+i+length) };
    start += length;
    return value;
  });
  return { version: 1, width: 1280, height: 720, frameRate: rate, audioMode: mode,
    tracks: [{ id: "v", kind: "video", clips }, ...(mode === "tracks" ? [{ id: "a", kind: "audio" as const, clips: [
      { id: "voice", assetId: "wav", timelineStartTick: ft(175), sourceInTick: 0, sourceOutTick: ft(10) },
    ] }] : [])] };
}
describe("explicit pre-cut dissolve in existing presentation duration", () => {
  it("all 7 windows retain 60s total, exact two contributor identity and same source/audio hard cut", () => {
    const before = compileTimeline(document());
    let edited = document();
    for (let i = 1; i < 8; i++) edited = setVideoTransition(edited, "v", `clip-${i}`, { kind: "dissolve", frames: 5 });
    const plan = compileTimeline(edited);
    expect(plan.totalFrames).toBe(1800);
    expect(plan.totalTicks).toBe(14_400_000);
    expect(plan.totalAudioSamples48k).toBe(2_880_000);
    expect(plan.transitions).toHaveLength(7);
    expect(plan.videoSpans.map((span) => span.nativeAudio)).toEqual(before.videoSpans.map((span) => span.nativeAudio));
    validateTransitions(plan);
    for (const [index, effect] of plan.transitions.entries()) {
      const A = before.videoSpans[index]!, B = before.videoSpans[index+1]!;
      expect(effect).toMatchObject({ leftClipId: A.clipId, rightClipId: B.clipId,
        startFrame: B.outputStartFrame-5, endFrame: B.outputStartFrame, sourceInTick: B.sourceInTick-ft(5) });
      const preceding = mapVideoFrame(plan,effect.startFrame-1)!;
      expect(preceding.contributors).toHaveLength(1);
      for (let i = 0; i < 5; i++) {
        const frame = mapVideoFrame(plan,effect.startFrame+i)!;
        const [a,b] = frame.contributors;
        expect(frame.span.clipId).toBe(A.clipId); // primary audio/subtitle anchor
        expect(frame.sourceTick).toBe(A.sourceOutTick-ft(5-i));
        expect(a).toMatchObject({ sourceTick: frame.sourceTick, weightNumerator: 4-i, weightDenominator: 4, handle: false });
        expect(b).toMatchObject({ sourceTick: B.sourceInTick-ft(5-i), weightNumerator: i, weightDenominator: 4, handle: true });
        expect(b?.span.clipId).toBe(B.clipId);
      }
      expect(mapVideoFrame(plan,effect.endFrame)?.contributors[0]).toMatchObject({ sourceTick: B.sourceInTick, weightNumerator: 1, weightDenominator: 1, handle: false });
    }
    expect(mapVideoFrame(plan,1800)).toBeNull();
  });
  it("retains immutable explicit audio track and supports valid roll/trim without extending audio", () => {
    const doc = document("tracks"), before = compileTimeline(doc);
    const edited = setVideoTransition(doc, "v", "clip-1", { kind: "dissolve", frames: 5 });
    const rolled = rollVideoCut(edited, "v", "clip-0", "clip-1", -2);
    const plan = compileTimeline(rolled);
    expect(plan.totalFrames).toBe(before.totalFrames);
    expect(plan.audioSpans).toEqual(before.audioSpans);
    expect(plan.transitions[0]?.endFrame).toBe(178);
    expect(plan.transitions[0]?.sourceInTick).toBe(ft(4));
    const shortened = trimClip(edited,"v","clip-0",ft(10),ft(10+170));
    expect(compileTimeline(shortened).transitions[0]?.endFrame).toBe(170);
    expect(compileTimeline(setVideoTransition(edited,"v","clip-1"))).toEqual(before);
  });
  it("rejects insufficient handles and hidden predecessor retarget; refuses affected split/retime", () => {
    const doc = document("tracks");
    expect(() => setVideoTransition(doc, "v", "clip-1", {kind:"dissolve",frames:12})).toThrow(/真实可用源区间/);
    expect(() => setVideoTransition(doc, "v", "clip-1", {kind:"dissolve",frames:1})).toThrow(/两个/);
    expect(() => setVideoTransition(doc, "v", "clip-0", {kind:"dissolve",frames:5})).toThrow(/首镜头/);
    const edited = setVideoTransition(doc, "v", "clip-1", {kind:"dissolve",frames:5});
    expect(() => reorderVideoClips(edited,"v",["clip-2","clip-1","clip-0","clip-3","clip-4","clip-5","clip-6","clip-7"])).toThrow(/相邻/);
    expect(() => trimClip(edited,"v","clip-1",ft(4),ft(160))).toThrow(/真实可用源区间/);
    expect(() => trimClip(edited,"v","clip-0",ft(10),ft(14))).toThrow(/左侧镜头/);
    expect(() => rollVideoCut(edited,"v","clip-0","clip-1",-7)).toThrow(/真实可用源区间/);
    expect(() => splitVideoClip(edited,"v","clip-0",20,"split")).toThrow(/取消相邻/);
    expect(() => splitVideoClip(edited,"v","clip-1",200,"split")).toThrow(/取消相邻/);
    expect(() => setVideoRetime(edited,"v","clip-0",{kind:"hold",outputFrames:100})).toThrow(/暂不支持叠化/);
    const plan = compileTimeline(edited);
    expect(() => validateTransitions({...plan,transitions:[{...plan.transitions[0]!,sourceInTick:0}]})).toThrow(/不一致/);
    expect(() => validateTransitions({...plan,transitions:[]})).toThrow(/不一致/);
  });
  it("subtitles stay hard-cut anchored while dual stage contributors expose actual handle availability", () => {
    const doc = document(), before = compileTimeline(doc);
    const plan = compileTimeline(setVideoTransition(doc,"v","clip-1",{kind:"dissolve",frames:5}));
    const subtitle: SubtitleDocument = {version:1,language:"zh",lines:[{id:"line",beatId:"beat",shotId:"shot-1",
      originClipId:"clip-1",videoAssetId:"asset-1",sourceInTick:ft(11),sourceOutTick:ft(20),sourceText:"你好",
      variants:[{language:"zh",text:"你好",manual:true,revision:0}]}]};
    expect(compileSubtitles(subtitle,plan).cues).toEqual(compileSubtitles(subtitle,before).cues);
    expect(compileSubtitles(subtitle,plan).cues[0]?.startTick).toBe(ft(180));
    expect(subtitleTimelineBasis(plan)).not.toBe(subtitleTimelineBasis(before));
    const stage: StageState = { worlds:[{sceneId:"scene",durationTick:ft(300),landmarks:[],objects:[],
      cameras:[{id:"cam",name:"camera",fov:40,keyframes:[{tick:0,position:[0,1,5],target:[0,0,0]}]}]}],
      bindings:[
        {clipId:"clip-0",shotId:"shot-0",assetId:"asset-0",sceneId:"scene",cameraId:"cam",
          sourceInTick:ft(10),sourceOutTick:ft(190),performanceInTick:0,performanceOutTick:ft(180)},
        {clipId:"clip-1",shotId:"shot-1",assetId:"asset-1",sceneId:"scene",cameraId:"cam",
          sourceInTick:ft(11),sourceOutTick:ft(161),performanceInTick:ft(100),performanceOutTick:ft(250)},
      ]};
    expect(sampleStageFrame(stage,plan,177)).toBeNull();
    const samples = sampleStageContributors(stage,plan,177);
    expect(samples).toHaveLength(2);
    expect(samples[0]).toMatchObject({clipId:"clip-0",weightNumerator:2,weightDenominator:4,sample:{performanceTick:ft(177)}});
    expect(samples[1]).toMatchObject({clipId:"clip-1",sourceTick:ft(8),weightNumerator:2,weightDenominator:4,sample:null});
    expect(sampleStageFrame(stage,plan,180)?.performanceTick).toBe(ft(100));
    const withHandle = structuredClone(stage);
    withHandle.bindings[1]!.sourceInTick=ft(6); withHandle.bindings[1]!.performanceInTick=ft(95);
    expect(sampleStageContributors(withHandle,plan,177)[1]?.sample?.performanceTick).toBe(ft(97));
  });
});
