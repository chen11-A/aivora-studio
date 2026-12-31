import {it,expect} from "vitest";
import {compileSubtitles} from "../subtitles";
import {assertWindowSourceAllowed,compileTimeline,firstNativeSample,mapVideoFrame,originalSpan,replaceWindow,
  solveSourceWindow,validateRegisteredWindows,type TimelineDocument,type WindowEdit} from "./index";

const request={available:72,length:45,usableStart:0,usableEnd:72,anchors:[],
  attempt:{id:"second",first:19,end:60}};
it("intersects sound anchors with the complete second action, never averages contradictory starts",()=>{
  expect(solveSourceWindow(request)).toEqual({ok:true,min:15,max:19});
  expect(solveSourceWindow({...request,anchors:[{source:30,target:13}]})).toEqual({ok:true,min:17,max:17});
  expect(solveSourceWindow({...request,anchors:[{source:31,target:13},{source:50,target:33}]}))
    .toMatchObject({ok:false,gap:1});
  expect(solveSourceWindow({...request,attempt:{id:"second",first:12,end:63}})).toMatchObject({ok:false,gap:6});
});
it("allows a reviewed jump only when the continuous window fails and the complete attempt stays on one side",()=>{
  const jump={...request,anchors:[{source:11,target:10},{source:33,target:30}],
    cut:{at:20,skip:2,continuityReviewed:true as const}};
  expect(solveSourceWindow(jump).ok).toBe(false);
  expect(solveSourceWindow({...jump,attempt:{id:"two",first:30,end:37}})).toEqual({ok:true,min:1,max:1,splice:jump.cut});
});
const sha="a".repeat(64),hash="b".repeat(64);
const prior={id:"old",shotId:"18",assetId:"a",sourceInTick:10000,sourceOutTick:1210000};
const take={id:"new",shotId:"18",assetId:"b",sourceInTick:20000,sourceOutTick:740000};
const assets=[{id:"a",sha256:sha,kind:"video",durationTick:1300000},{id:"b",sha256:hash,kind:"video",durationTick:830000}];
const clip={...prior,id:"shot",takeId:prior.id,timelineStartTick:0};
const original:TimelineDocument={version:1,width:640,height:360,frameRate:{num:24,den:1},tracks:[
  {kind:"video",id:"v",clips:[clip,{id:"right",assetId:"r",sourceInTick:0,sourceOutTick:120000,timelineStartTick:1200000}]}]};
const edit:WindowEdit={clipId:clip.id,priorTakeId:prior.id,priorSha256:sha,takeSha256:hash,targetStart:96,targetEnd:120,
  sourceApproved:true,contact:"none",sourceStart:17,usableStart:0,usableEnd:72,anchors:[{source:30,target:13}]};
it("keeps the first four seconds, the physical sound source and one crossing subtitle while replacing the last second",()=>{
  const result=replaceWindow(original,prior,take,assets,edit);
  validateRegisteredWindows(result,[prior,take],assets);
  const before=compileTimeline(original),after=compileTimeline(result);
  expect(after.totalAudioSamples48k).toBe(before.totalAudioSamples48k);
  expect(after.videoSpans.at(-1)).toEqual(before.videoSpans.at(-1));
  expect(mapVideoFrame(after,95)?.sourceTick).toBe(mapVideoFrame(before,95)?.sourceTick);
  expect(mapVideoFrame(after,96)?.sourceTick).toBe(190000);
  expect(originalSpan(after.videoSpans[1]!)).toMatchObject({assetId:"a",sourceInTick:970000});
  expect(firstNativeSample(after.videoSpans[1]!)).toBe(194000);
  const line={id:"l",beatId:"b",shotId:"18",takeId:"old",originClipId:"shot",videoAssetId:"a",
    sourceInTick:940000,sourceOutTick:1100000,sourceText:"书",variants:[{language:"zh",text:"书",revision:0,manual:true}]};
  const doc={version:1 as const,language:"zh",lines:[line]};
  expect(compileSubtitles(doc,after).cues).toEqual(compileSubtitles(doc,before).cues);
  expect(original.tracks[0]!.clips[0]).toBe(clip);
  expect(()=>replaceWindow(original,prior,take,assets,{...edit,sourceStart:16})).toThrow(/源窗/);
});
it("blocks an overlapping renamed rejected source, and pre-roll outside registered handles",()=>{
  const card={disposition:"reject",evidence:{targetIndex:0,basis:{targets:[{sha256:hash,sourceInTick:0,sourceOutTick:50000}]}}};
  expect(()=>assertWindowSourceAllowed([card],take,assets,[prior,take])).toThrow(/否决/);
  expect(()=>assertWindowSourceAllowed([{...card,revoked:true}],take,assets,[prior,take])).not.toThrow();
  const right={...take,takeId:take.id,id:"right",timelineStartTick:1200000,
    transitionIn:{kind:"dissolve" as const,leftClipId:"shot",frames:2}};
  expect(()=>validateRegisteredWindows({...original,tracks:[{id:"v",kind:"video",clips:[clip,right]}]},[prior,take],assets)).toThrow(/预滚/);
});
