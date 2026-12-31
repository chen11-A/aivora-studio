import {expect,it} from "vitest";
import {compileTimeline} from "../timeline";
import {checkDialogueCoverage} from "./dialogue-coverage";
import type {MediaProbe} from "./types";

const plan=compileTimeline({version:1,width:640,height:360,frameRate:{num:24,den:1},
  tracks:[{kind:"video",id:"v",clips:[{id:"18",assetId:"v1",sourceInTick:0,sourceOutTick:240000,timelineStartTick:0}]}]});
const line={shotId:"18",lineId:"23",startTick:120000,endTick:240000};
const probe:MediaProbe={kind:"video",container:"mp4",durationTick:240000,
  video:{streamIndex:0,width:640,height:360,constantFrameRate:true,frameCount:24,startTick:0,frameRate:plan.frameRate}};
const audio={streamIndex:1,startTick:0,sampleRate:48000,channels:2,durationTick:120000};
it("checks voice source coverage per line without counting stream padding or making empty shots speak",async()=>{
  await expect(checkDialogueCoverage(plan,[],async()=>({probe}))).resolves.toBeUndefined();
  await expect(checkDialogueCoverage(plan,[line],async()=>({probe}))).rejects.toThrow(/对白/);
  await expect(checkDialogueCoverage(plan,[line],async()=>({probe:{...probe,audio}}))).rejects.toThrow(/对白/);
  await expect(checkDialogueCoverage(plan,[line],async()=>({probe:{...probe,audio:{...audio,durationTick:240000}}}))).resolves.toBeUndefined();
});

it("keeps unrelated native tracks, ambient sources and other caption voices out of the line",async()=>{
  const load=async()=>({probe:{...probe,audio:{...audio,durationTick:240000}}});
  await expect(checkDialogueCoverage(plan,[{...line,shotId:"19"}],load)).rejects.toThrow(/对白/);
  const ambient=compileTimeline({version:1,width:640,height:360,frameRate:plan.frameRate,audioMode:"mixed",
    tracks:[{kind:"video",id:"v",clips:[{id:"18",assetId:"v1",sourceInTick:0,sourceOutTick:240000,
      timelineStartTick:0,audio:{participation:"clean-ambient"}}]}]});
  await expect(checkDialogueCoverage(ambient,[line],load)).rejects.toThrow(/对白/);
  const independent={trackId:"subtitle-voice:other",clipId:"voice",assetId:"a",sourceInTick:0,sourceOutTick:120000,
    timelineStartTick:120000,timelineEndTick:240000,role:"dialogue" as const,gain:1};
  const withTrack=(trackId:string,gain=1)=>({...ambient,audioSpans:[{...independent,trackId,gain}]});
  await expect(checkDialogueCoverage(withTrack(independent.trackId),[line],load)).rejects.toThrow(/对白/);
  await expect(checkDialogueCoverage(withTrack("manual",0),[line],load)).rejects.toThrow(/对白/);
  for(const id of ["subtitle-voice:23","manual"])
    await expect(checkDialogueCoverage(withTrack(id),[line],load)).resolves.toBeUndefined();
});

it("uses the same 48kHz rounding as the mixer for late native audio",async()=>{
  const early={...line,startTick:0,endTick:120000};
  const late=(startTick:number)=>async()=>({probe:{...probe,audio:{...audio,startTick}}});
  await expect(checkDialogueCoverage(plan,[early],late(119999))).rejects.toThrow(/对白/);
  await expect(checkDialogueCoverage(plan,[early],late(119995))).resolves.toBeUndefined();
});
