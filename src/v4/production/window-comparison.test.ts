import { expect, it } from "vitest";
import type { Snapshot } from "../app/contracts";
import { observationBasis } from "../app/worker-extras";
import { applyProductionCommand } from "../core/production-state";
import { compileCurrentOverlay } from "../core/overlay-state";
import { overlayTimelineBasis } from "../overlay/domain";
import { artKey, type Input } from "../stage/art";
import { emptyObservation, type Observation } from "../stage/contact";
import { cutState } from "../stage/cut-state";
import { initialRehearsal } from "../stage/rehearsal";
import { compileTimeline, replaceWindow, solveSourceWindow, type TimelineDocument } from "../timeline";
import { prepareJoinWindow } from "./join-window";
import { compareWindows, observedDrafts, type MarkDraft, type TrialRange } from "./window-comparison";
import { pullClock, windowTiming } from "./window-timing";

const step=8000;
const single:TrialRange={mode:"single",shotId:"18",clipId:"18",shotOffset:0,start:0,end:150};
const join:TrialRange={...single,mode:"join"};
const late:MarkDraft={id:"A",first:"61",pull:"93",held:"132",end:"143"};
const fit:MarkDraft={id:"B",first:"62",pull:"103",held:"124",end:"147"};
const drafts=new Map<string,MarkDraft>([["b",late],["d",fit]]);

function snapshot(pair=false) {
  const original:TimelineDocument={version:1,width:640,height:360,frameRate:{num:30,den:1},tracks:[{
    kind:"video",id:"v",clips:[{id:"18",shotId:"18",takeId:"a",assetId:"a",sourceInTick:0,sourceOutTick:150*step,timelineStartTick:0}]}]};
  const assets=["a","b","c","d","e"].map(id=>({id,name:id,kind:"video",byteLength:100,durationTick:165*step,sha256:id.repeat(64)}));
  const takes=assets.map(({id})=>({id,assetId:id,shotId:"18",proposalId:"p",scriptRevision:"r",outlineId:"o",referenceCandidateIds:[],
    sourceInTick:id==="d"?step:0,sourceOutTick:(id==="c"?90:id==="d"?165:id==="e"?148:150)*step}));
  const shots=[{id:"18",sceneId:"s",durationTick:150*step,referenceEntityIds:[],lines:[],beatIds:[]}];
  const replace=(t:TimelineDocument,i:number,start:number)=>replaceWindow(t,takes[i]!,takes[i+1]!,assets,{
    clipId:"18",priorTakeId:takes[i]!.id,priorSha256:assets[i]!.sha256,takeSha256:assets[i+1]!.sha256,
    sourceStart:0,targetStart:start,targetEnd:150,usableStart:0,usableEnd:150-start,anchors:[],contact:"none",sourceApproved:true,
  });
  const timeline=pair?replace(replace(original,0,0),1,60):original;
  const result={project:{id:"project"},timeline,assets,shots,scenes:[{id:"s",episodeId:"e"}],
    stage:{worlds:[],bindings:[]},
    film:{scriptRevision:"r",adoptedProposalId:"p",outline:{id:"o",scriptRevision:"r",entities:[]},candidates:[],adoptions:[],
      proposals:[{id:"p",scriptRevision:"r",outlineId:"o",shots}]},
    production:{activeEpisodeId:"e",episodeTimelines:[],jobs:[],takes,takeSelections:[{shotId:"18",takeId:pair?"c":"a",locked:false}],
      episodeOverlays:[],subtitleDocuments:[]},
  } as unknown as Input;
  const key=artKey(result,"shot","18"),basis=cutState(result,result.film.proposals[0]!.shots[0]!).basis;
  result.stage.studio={layers:[],frozen:[],plans:[{key,basis,durationTick:step*150,
    plan:{...initialRehearsal("pull",5,1/30),anchor:"book"}}],reviews:[]};
  return result;
}

it("keeps seconds distinct from the first following project frame",()=>{
  expect(pullClock(3.28,4,step)).toEqual({startSec:3.28,stopSec:4,pull:99,held:120});
  expect(pullClock(3.28,4,10_000)).toMatchObject({pull:79,held:96});
});

it("allows the full registered alternate to be sampled behind a short occurrence, without changing placement review",()=>{
  const s={...snapshot(true),revision:1} as Snapshot;
  const selection={purpose:"take-review" as const,takeId:"b"};
  expect(observationBasis(s,selection).targets[0]).toMatchObject({clipId:"18",sourceOutTick:60*step});
  const full=observationBasis(s,{...selection,registeredWindow:true,keyTicks:[93*step,132*step]});
  expect(full.targets[0]).toMatchObject({takeId:"b",role:"alternate",sourceOutTick:150*step});
  expect(full.targets[0]?.clipId).toBeUndefined();
  expect(()=>observationBasis(s,{...selection,registeredWindow:true,clipId:"18"})).toThrow(/混用/);
  expect(()=>observationBasis(s,{...selection,registeredWindow:true,takeId:"c"})).toThrow(/未采用/);
});

it.each([single,join])("ranks the intact raw window across actual registered takes for $mode without assigning it",range=>{
  const s=snapshot(range.mode==="join");
  const before=structuredClone(s);
  const results=compareWindows(s,range,windowTiming(s,"18"),{pacing:"plan"},drafts);
  expect(results[0]).toMatchObject({outcome:"fit",source:4,take:{id:"d"},edit:{pacing:"plan"}});
  expect(results.find(t=>t.take.id==="b")).toMatchObject({outcome:"conflict",gap:18});
  expect(results.find(t=>t.take.id==="e")).toMatchObject({outcome:"conflict",gap:2});
  expect(s).toEqual(before);
});

it("rechecks and commits both sound anchors, project plan and the original audio on a split native shot",()=>{
  const s=snapshot(true);
  const marks=new Map(drafts).set("d",{...fit,a:"100",b:"124"});
  const actual=compareWindows(s,join,windowTiming(s,"18"),{pacing:"plan",a:"96",b:"120"},marks);
  const command=actual[0]!.edit!;
  expect(command.anchors).toEqual([{event:"pull",source:103,target:99},{event:"held",source:124,target:120},
    {source:100,target:96},{source:124,target:120}]);
  const apply=(edit:typeof command)=>applyProductionCommand(s,{type:"adoptShotTake",takeId:"d",fixedWindow:true,windowEdit:edit});
  expect(()=>apply({...command,anchors:command.anchors.slice(0,2)})).toThrow(/合并依据/);
  expect(()=>apply({...command,anchors:command.anchors.slice(2)})).toThrow(/卡点/);
  expect(()=>prepareJoinWindow(s,"18","d",4)).toThrow(/锁定排练/);
  apply(command);
  const after=compileTimeline(s.timeline);
  expect(after.videoSpans).toHaveLength(1);
  expect(after.videoSpans[0]).toMatchObject({takeId:"d",sourceInTick:5*step,outputFrames:150,
    lockedSource:{takeId:"a",sourceInTick:0,sourceOutTick:150*step,firstSample:0}});
});

it("does not convert a default rehearsal into a hard audio cue, or accept a natural exception implicitly",()=>{
  const s=snapshot(true),timing=windowTiming(s,"18");
  const drafts=new Map([["b",{...late,a:"96",b:"120"}]]);
  const find=(pacing?:"plan"|"natural-review",b="120")=>compareWindows(s,join,timing,{pacing,a:"96",b},drafts)
    .find(t=>t.take.id==="b")!;
  expect(find().outcome).toBe("pending");
  expect(find("plan")).toMatchObject({outcome:"conflict",gap:18});
  expect(find("natural-review").edit).toMatchObject({pacing:"natural-review",sourceStart:0,
    anchors:[{source:96,target:96},{source:120,target:120}]});
  expect(find("natural-review","119")).toMatchObject({outcome:"conflict",gap:1});
});

it("does not borrow clipped or missing motion from a different attempt",()=>{
  const request={available:165,length:150,usableStart:0,usableEnd:165,anchors:[],
    attempt:{id:"2",first:73,end:128,movement:{pull:72,held:122}}};
  expect(solveSourceWindow(request).ok).toBe(false);
  expect(solveSourceWindow({...request,pacing:"plan",
    attempt:{...request.attempt,movement:{pull:91,held:127}}}).ok).toBe(false);
  expect(solveSourceWindow({...request,attempt:{...request.attempt,movement:{pull:91,held:128}}}).ok).toBe(false);
  const s=snapshot(),entry=s.stage.studio!.plans[0]!;
  const mark=(phase:Observation["phase"],frame:number,attempt=1):Observation=>
    ({...emptyObservation(frame),phase,anchor:"book",visibility:"clear",attempt});
  const observations=[mark("grip",62),mark("pull",93),mark("held",132,2)];
  s.stage.studio!.reviews.push({key:entry.key,basis:entry.basis,observations});
  expect(windowTiming(s,"18").marked).toHaveLength(0);
  observations[2]=mark("held",132);
  const sparse=windowTiming(s,"18");
  expect(sparse.marked[0]).toMatchObject({pull:93,held:132,attempt:{first:62,end:133,id:"1"}});
  expect(observedDrafts(sparse).size).toBe(0);
  const known={...sparse.marked[0]!,note:""};
  expect(observedDrafts({marked:[known]}).get("a")).toMatchObject({id:"1",pull:"93",held:"132"});
  expect(observedDrafts({marked:[known,{...known,attempt:{...known.attempt,id:"2"}}]}).size).toBe(0);
  s.stage.studio!.reviews[0]!.basis="stale";
  expect(windowTiming(s,"18").marked).toHaveLength(0);
});

it("keeps invalidated sources and unobserved trials out of the recommendation",()=>{
  const s=snapshot();
  s.production.takes.find(t=>t.id==="d")!.staleReason="old";
  const result=compareWindows(s,single,windowTiming(s,"18"),{pacing:"plan"},drafts);
  expect(result.some(t=>t.edit)).toBe(false);
  expect(result.find(t=>t.take.id==="d")?.outcome).toBe("excluded");
});

function crossingOverlay() {
  const s=snapshot(), track=s.timeline.tracks[0]!;
  s.timeline={...s.timeline,tracks:[{...track,clips:[
    {id:"17",assetId:"a",timelineStartTick:0,sourceInTick:0,sourceOutTick:30*step},
    {...track.clips[0]!,timelineStartTick:30*step},
    {id:"19",assetId:"a",timelineStartTick:180*step,sourceInTick:0,sourceOutTick:30*step},
  ]}]};
  const hash="f".repeat(64);
  s.assets.push({id:"ink",name:"ink",sha256:hash,kind:"image",byteLength:100,relativePath:"ink.png"});
  s.production.episodeOverlays.push({episodeId:"e",timelineBasis:overlayTimelineBasis(compileTimeline(s.timeline)),
    document:{version:1,clips:[{id:"words",assetId:"ink",sha256:hash,kind:"still",sourceInTick:0,sourceOutTick:0,
      timelineStartTick:170*step,timelineEndTick:205*step,width:.5,height:.5,
      keyframes:[{frameOffset:0,x:0,y:0,opacity:1}]}]}});
  s.stage.studio!.plans[0]!.basis=cutState(s,s.film.proposals[0]!.shots[0]!).basis;
  return s;
}

it("shows all source timing conflicts under a static overlay crossing into the next shot, with no write decision",()=>{
  const s=crossingOverlay(), before=structuredClone(s);
  const trials=compareWindows(s,single,windowTiming(s,"18"),{pacing:"plan"},drafts);
  expect(trials.find(t=>t.take.id==="b")).toMatchObject({outcome:"conflict",gap:18});
  expect(trials.find(t=>t.take.id==="c")).toMatchObject({outcome:"conflict",gap:60});
  expect(trials[0]).toMatchObject({outcome:"preview",take:{id:"d"},source:4});
  expect(trials[0]!.applyBlocked).toContain("主帧 [170, 180)（片段内 [140, 150)）");
  expect(trials.every(t=>!t.edit)).toBe(true);
  const clean=snapshot();
  const edit=compareWindows(clean,single,windowTiming(clean,"18"),{pacing:"plan"},drafts)[0]!.edit!;
  expect(()=>applyProductionCommand(s,{type:"adoptShotTake",takeId:"d",fixedWindow:true,windowEdit:{
    ...edit,preserveStill:{reviewed:true,basis:"fake"}}})).toThrow(/V2 覆盖/);
  expect(s).toEqual(before);
});

it("keeps a disjoint still only with explicit unchanged proof, even at the adjoining frame",()=>{
  const s=crossingOverlay(), before=compileCurrentOverlay(s)!;
  const inputs=new Map(drafts).set("d",{...fit,end:"138"});
  const tryEnd=(end:number)=>compareWindows(s,{...single,end},windowTiming(s,"18"),{pacing:"plan"},inputs)[0]!;
  expect(tryEnd(141).applyBlocked).toContain("主帧 [170, 171)");
  const edit=tryEnd(140).edit!;
  expect(edit.preserveStill?.reviewed).toBe(true);
  const apply=(windowEdit:typeof edit)=>applyProductionCommand(s,{type:"adoptShotTake",takeId:"d",fixedWindow:true,windowEdit});
  expect(()=>apply({...edit,preserveStill:undefined})).toThrow(/重新核对/);
  expect(()=>apply({...edit,targetEnd:141})).toThrow(/V2 覆盖/);
  const frame=s.production.episodeOverlays[0]!.document.clips[0]!.keyframes[0]!;
  frame.x=.25;
  expect(()=>apply(edit)).toThrow(/重新核对/);
  frame.x=0;
  apply(edit);
  const after=compileCurrentOverlay(s)!;
  expect(after.clips).toEqual(before.clips);
  expect(after.timelineBasis).not.toBe(before.timelineBasis);
  const spans=compileTimeline(s.timeline).videoSpans;
  expect(spans[1]).toMatchObject({takeId:"d",outputFrames:140,lockedSource:{takeId:"a",firstSample:0}});
  expect(spans[2]).toMatchObject({takeId:"a",sourceInTick:140*step,outputFrames:10});
  expect(spans[3]).toMatchObject({clipId:"19",outputStartFrame:180});
});

it("keeps stale, animated or locked windows read-only without hiding length conflicts",()=>{
  for(const issue of ["stale","animated","locked"]) {
    const s=crossingOverlay(),layer=s.production.episodeOverlays[0]!;
    if(issue==="stale")layer.timelineBasis="old";
    if(issue==="animated")layer.document.clips[0]!.keyframes.push({frameOffset:5,x:.25,y:0,opacity:1});
    if(issue==="locked")s.production.takeSelections[0]!.locked=true;
    const trials=compareWindows(s,{...single,end:60},windowTiming(s,"18"),{},
      new Map([["c",{contact:"none" as const}]]));
    expect(trials.find(t=>t.take.id==="c")).toMatchObject({outcome:"preview",applyBlocked:expect.any(String)});
    expect(trials.some(t=>t.edit)).toBe(false);
    expect(compareWindows(s,single,windowTiming(s,"18"),{},new Map()).find(t=>t.take.id==="c")?.gap).toBe(60);
  }
});
