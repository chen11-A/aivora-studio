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
