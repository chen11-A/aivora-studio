import {describe,expect,it} from "vitest";
import type {Snapshot} from "./contracts";
import {adoptedTimeline} from "./worker-edits";

describe("shot occurrence replacement",()=>{
 const track={id:"v",kind:"video",clips:[
  {id:"placed",shotId:"shot",originClipId:"original-placement",assetId:"old",sourceInTick:0,sourceOutTick:240000,timelineStartTick:0,audio:{participation:"mute",gain:.25}},
  {id:"next",assetId:"neighbor",sourceInTick:0,sourceOutTick:240000,timelineStartTick:240000,audio:{participation:"native-mix",gain:.8}}]};
 const snapshot={shots:[{id:"shot"}],assets:[{id:"new",kind:"video",durationTick:500000}],timeline:{version:1,width:64,height:64,frameRate:{num:24,den:1},audioMode:"mixed",tracks:[track]}} as unknown as Snapshot;
 it("replaces an ordinary take by shot identity, preserving the occurrence and sound controls; a different duration still ripples normally",()=>{
  const doc=adoptedTimeline(snapshot,"shot","new",{id:"ordinary-take",sourceInTick:0,sourceOutTick:480000});
  expect(doc.tracks[0]!.clips).toEqual([{...track.clips[0],assetId:"new",takeId:"ordinary-take",sourceOutTick:480000},{...track.clips[1],timelineStartTick:480000}]);
 });
});
