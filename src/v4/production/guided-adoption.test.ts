import {describe,it,expect} from "vitest";
import {prepareGuidedAdoption,prepareFixedWindowAdoption} from "./guided-adoption";
import type {TimelineDocument} from "../timeline";
import type {SubtitleDocument} from "../subtitles";
const T=240000;
const timeline:TimelineDocument={version:1,width:640,height:360,frameRate:{num:24,den:1},audioMode:"tracks",
 tracks:[{id:"v",kind:"video",clips:[
  {id:"occurrence",originClipId:"origin",shotId:"shot",takeId:"old",assetId:"old-asset",sourceInTick:T,sourceOutTick:5*T,timelineStartTick:0},
  {id:"B",assetId:"b",sourceInTick:0,sourceOutTick:T,timelineStartTick:4*T}]}]};
const document:SubtitleDocument={version:1,language:"zh",lines:[{id:"l",beatId:"b",shotId:"shot",takeId:"old",videoAssetId:"old-asset",originClipId:"origin",sourceInTick:2*T,sourceOutTick:3*T,sourceText:"走。",
 variants:[{language:"zh",text:"走。",revision:0,manual:true}]}]};
const take={id:"new",shotId:"shot",assetId:"new-asset",sourceInTick:0,sourceOutTick:4*T,
 stageGuide:{basisSha256:"a".repeat(64),range:{startFrame:0,endFrame:96},options:{width:640,height:360,revision:"fixture",basisVersion:2 as const}}};
const lines=[{beatId:"b",speakerId:"actor",text:"走。"}];
describe("only one complete, exact same-window subtitle anchor may be explicitly moved",()=>{
 it("maps nonzero old source to zero new source without changing presentation; no implicit approval",()=>{
  expect(()=>prepareGuidedAdoption(timeline,document,take,lines,[],false)).toThrow("明确确认");
  const adopted=prepareGuidedAdoption(timeline,document,take,lines,[],true);
  expect(adopted.document?.lines[0]).toMatchObject({sourceInTick:T,sourceOutTick:2*T,takeId:"new",videoAssetId:"new-asset"});
  expect(adopted.timeline.tracks[0]?.clips[1]).toEqual(timeline.tracks[0]?.clips[1]);
  expect(document.lines[0]?.sourceInTick).toBe(2*T);
 });
 it("doesn't guess a partially cut source, a modified beat, split occurrence, retiming or mismatched guide window",()=>{
  const run=(t:TimelineDocument=timeline,d:SubtitleDocument=document,candidate=take,planned=lines)=>prepareGuidedAdoption(t,d,candidate,planned,[],true);
  expect(()=>run(timeline,{...document,lines:[{...document.lines[0]!,sourceInTick:0}]})).toThrow("完整源区间");
  expect(()=>run(timeline,document,take,[{...lines[0]!,text:"停。"}])).toThrow("原文台词");
  const clip=timeline.tracks[0]!.clips[0]!,neighbor=timeline.tracks[0]!.clips[1]!;
  expect(()=>run({...timeline,tracks:[{...timeline.tracks[0]!,clips:[
    {...clip,sourceOutTick:3*T},{...clip,id:"split",sourceInTick:3*T,timelineStartTick:2*T},neighbor]}]})).toThrow("单片段");
  expect(()=>run({...timeline,tracks:[{...timeline.tracks[0]!,clips:[{...clip,sourceOutTick:3*T,retime:{kind:"speed",num:1,den:2}},neighbor]}]})).toThrow("变速");
  expect(()=>run({...timeline,tracks:[{...timeline.tracks[0]!,clips:[clip,
    {...neighbor,sourceInTick:T,sourceOutTick:2*T,transitionIn:{kind:"dissolve",frames:12,leftClipId:"occurrence"}}]}]})).toThrow("叠化");
  expect(()=>run(timeline,document,{...take,stageGuide:{...take.stageGuide,range:{startFrame:1,endFrame:97}}})).toThrow("剪辑区间");
 });
});

describe("ordinary fixed-window editing does not pretend a guide or silently modify neighboring geometry",()=>{
 const prior={id:"old",assetId:"old-asset"},ordinary={id:"new-local",shotId:"shot",assetId:"new-asset",sourceInTick:0,sourceOutTick:4*T};
 const replace=(t:TimelineDocument)=>prepareFixedWindowAdoption(t,document,prior,ordinary,lines,[],true);
 it("keeps explicit unity speed metadata; rejects actual retiming, wrong take and neighboring dissolve",()=>{
  const track=timeline.tracks[0]!,clip=track.clips[0]!,neighbor=track.clips[1]!;
  const unity={kind:"speed" as const,num:1,den:1};
  expect(replace({...timeline,tracks:[{...track,clips:[{...clip,retime:unity},neighbor]}]}).timeline.tracks[0]!.clips[0]!.retime).toEqual(unity);
  expect(()=>replace({...timeline,tracks:[{...track,clips:[{...clip,takeId:"other"},neighbor]}]})).toThrow(/当前实际采用/);
  expect(()=>replace({...timeline,tracks:[{...track,clips:[{...clip,sourceOutTick:3*T,retime:{kind:"speed",num:1,den:2}},neighbor]}]})).toThrow(/变速/);
  expect(()=>replace({...timeline,tracks:[{...track,clips:[clip,{...neighbor,sourceInTick:T,sourceOutTick:2*T,transitionIn:{kind:"dissolve",frames:12,leftClipId:"occurrence"}}]}]})).toThrow(/叠化/);
 });
});
