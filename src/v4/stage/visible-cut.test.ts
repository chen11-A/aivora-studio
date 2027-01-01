import { expect, it } from "vitest";
import { canonicalJson } from "../core/json";
import type { DirectorShot } from "../film";
import type { Input } from "./art";
import { emptyObservation, pullTiming, validateObservation, type Observation } from "./contact";
import { cutState } from "./cut-state";
import { fingerContinuity, releaseContinuity, seamNotes } from "./seam-review";
import { applyStudioChange, matchesPrior } from "./studio";

const tick = 8000;
const shots:DirectorShot[] = ["16","17","18"].map(id=>({
  id,sceneId:"room",title:id,beatIds:[],lines:[],referenceEntityIds:[],durationTick:150*tick,
}));
function fixture(dissolve=false) {
  const clips = shots.map(({id},i)=>({id,shotId:id,takeId:id,assetId:id,timelineStartTick:i*150*tick,
    sourceInTick:30*tick,sourceOutTick:180*tick,
    ...(dissolve && i===2 ? {transitionIn:{kind:"dissolve" as const,frames:8,leftClipId:"17"}} : {})}));
  const scene={id:"room",episodeId:"e",title:"书店"};
  const base={scriptRevision:"w",outlineId:"o"};
  return {
    project:{id:"p",title:"书店",scriptText:"纸角"},episodes:[{id:"e",title:"一"}],scenes:[scene],shots,
    stage:{worlds:[],bindings:[]},timeline:{version:1,frameRate:{num:30,den:1},width:640,height:360,
      audioMode:"tracks",tracks:[{id:"main",kind:"video",clips}]},
    production:{activeEpisodeId:"e",episodeTimelines:[],jobs:[],subtitleDocuments:[],episodeOverlays:[],
      takeSelections:shots.map(({id})=>({shotId:id,takeId:id,locked:false})),
      takes:shots.map(({id})=>({...base,id,assetId:id,shotId:id,proposalId:"d",referenceCandidateIds:[],
        sourceInTick:0,sourceOutTick:180*tick}))},
    assets:shots.map(({id})=>({id,kind:"video",name:id,relativePath:id+".mp4",sha256:id.repeat(32),byteLength:10,durationTick:180*tick})),
    film:{scriptRevision:"w",scriptSources:[],previousOutlines:[],outline:{scriptRevision:"w",id:"o",scenes:[scene],entities:[],beats:[]},
      proposals:[{...base,id:"d",shots}],adoptedProposalId:"d",variants:[],candidates:[],adoptions:[]},
  } satisfies Input;
}
function layer(s:Input,start:number,end:number) {
  const clip={id:"pic",assetId:"ink",kind:"still" as const,sha256:"a".repeat(64),width:100,height:100,
    sourceInTick:0,sourceOutTick:(end-start)*tick,timelineStartTick:start*tick,timelineEndTick:end*tick,
    keyframes:[{frameOffset:0,x:0,y:0,opacity:1}]};
  s.assets.push({id:"ink",kind:"image",name:"字",relativePath:"ink.png",sha256:clip.sha256,byteLength:50});
  s.production.episodeOverlays.push({episodeId:"e",timelineBasis:"before",document:{version:1,clips:[clip]}});
  return clip;
}
it("rechecks the full previous evidence when upgrading an old cut",()=>{
  const prior=shots[1]!,cut=cutState(fixture(),prior);
  const prev={prior,cut,entry:undefined,observations:[],basis:canonicalJson({id:prior.id,cut:cut.basis,observations:[]})};
  const legacy=JSON.parse(cut.basis);
  delete legacy.layers;delete legacy.cues;delete legacy.visibleCutVersion;
  const old={id:prior.id,cut:canonicalJson(legacy),observations:[]};
  expect(matchesPrior(canonicalJson(old),prev)).toBe(true);
  expect(matchesPrior(canonicalJson({...old,observations:[emptyObservation(180)]}),prev)).toBe(false);
  expect(matchesPrior(canonicalJson({...old,id:"16"}),prev)).toBe(false);
  expect(matchesPrior(canonicalJson({...old,cut:canonicalJson({...legacy,width:1280})}),prev)).toBe(false);
  expect(matchesPrior(undefined,prev)).toBe(false);
});
it("18 rebind preserves 16 and 17 but not changed pixels or placement",()=>{
  const s:Input=fixture();
  const clip=layer(s,300,330);
  const bases=()=>shots.map(shot=>cutState(s,shot).basis);
  const before=bases();
  s.production.episodeOverlays[0]!.timelineBasis="after";
  expect(bases()).toEqual(before);
  clip.keyframes[0]!.x=.2;
  expect(bases().map((b,i)=>b===before[i])).toEqual([true,true,false]);
  const changed=bases();
  clip.sha256="b".repeat(64);
  expect(bases()[2]).not.toBe(changed[2]);
  const asset=s.assets[2]!;
  const prev=bases();
  s.assets[2]={...asset,sha256:"c".repeat(64)};
  expect(bases().map((b,i)=>b===prev[i])).toEqual([true,true,false]);
});
it("includes incoming transition handle only once it contributes",()=>{
  const s:Input=fixture(true);
  const basis=()=>cutState(s,shots[2]!).basis;
  const old=basis();
  const clip=layer(s,292,293);
  expect(basis()).toBe(old);
  clip.timelineEndTick=294*tick;
  expect(basis()).not.toBe(old);
});
it("mapped subtitle changes only the visible shot and legacy equality is strict",()=>{
  const s:Input=fixture();
  const state=()=>cutState(s,shots[2]!);
  const old=state();
  const legacy=JSON.parse(old.basis);
  delete legacy.layers; delete legacy.cues; delete legacy.visibleCutVersion;
  expect(old.acceptsBasis(canonicalJson(legacy))).toBe(true);
  const prior=cutState(s,shots[1]!).basis;
  s.production.subtitleDocuments.push({episodeId:"e",document:{version:1,language:"zh",lines:[{
    id:"l",beatId:"b",shotId:"18",originClipId:"18",videoAssetId:"18",sourceInTick:30*tick,sourceOutTick:90*tick,
    sourceText:"信",variants:[{language:"zh",text:"信",revision:0,manual:true}],
  }]}});
  expect(state().basis).not.toBe(old.basis);
  expect(state().acceptsBasis(canonicalJson(legacy))).toBe(false);
  expect(cutState(s,shots[1]!).basis).toBe(prior);
});
it("uses source clock, exact anchor and adjacent labels, never free notes",()=>{
  const cut=cutState(fixture(),shots[1]!);
  const mark=(frame:number,phase:Observation["phase"]):Observation=>({...emptyObservation(frame),
    anchor:"同一纸角",visibility:"clear",phase,note:String(frame)});
  const plan={anchor:"同一纸角",startSec:1.5,stopSec:2.5};
  const rows=[mark(179,"grip"),mark(180,"pull"),mark(209,"pull"),mark(210,"held")];
  expect(pullTiming(rows,cut,plan)).toContain("+0.500");
  expect(pullTiming(rows.slice(1),cut,plan)).toContain("缺相邻");
  expect(pullTiming(rows,cut,{...plan,anchor:"同一纸角附近"})).toContain("证据不足");
});

function sample(frame:number,phase:Observation["phase"],corner=.25):Observation {
  return {...emptyObservation(frame),phase,visibility:"clear",anchor:"左页下角",
    marks:{spineTop:[.7,.1],spineBottom:[.7,.9],edgeTop:[.4,.1],edgeBottom:[.4,.9],
      corner:[corner,.4],finger:[corner+.01,.4]}};
}
it("uses page-relative fingertip distance across camera changes, even with identical labels",()=>{
  for (const phase of ["approach","touch"] as const) {
    const before=sample(149,phase), after=sample(150,phase);
    for (const p of Object.values(after.marks)) if (p) p[0]=1-p[0];
    expect(fingerContinuity(before,after)).toContain("仅比较标点");
    after.marks.finger=[.6,.4];
    expect(fingerContinuity(before,after)).toContain("疑似退回");
    expect(fingerContinuity(before,{...after,attempt:2})).toContain("尝试编号");
    expect(fingerContinuity(before,{...after,marks:{}})).toContain("证据不足");
    expect(fingerContinuity(before,{...after,visibility:"finger"})).toContain("遮挡");
  }
});
it("keeps a reaching hand distinct from moving the paper after release",()=>{
  const held=sample(150,"held"), off=sample(165,"released"), reach=sample(180,"reach");
  const rest=sample(299,"resting");
  delete rest.marks.finger;
  expect(releaseContinuity([held,off,reach],299)).toContain("证据不足");
  expect(releaseContinuity([held,off,reach,rest],299)).toContain("未见纸角明显移位");
  expect(releaseContinuity([held,off,reach,sample(222,"pull"),rest],299)).toContain("二次抽纸");
  expect(releaseContinuity([held,off,sample(180,"reach",.12),rest],299)).toContain("移位");
  expect(releaseContinuity([held,off,{...reach,anchor:"另一本"},rest],299)).toContain("证据不足");
});
it("binds support and arrival evidence to the actual clips and drops stale observations",()=>{
  const s:Input=fixture();
  const prev=shots[0]!, shot=shots[1]!;
  const record=(sh:DirectorShot,observation:Observation)=>applyStudioChange(s,{
    kind:"observe",shotId:sh.id,basis:cutState(s,sh).basis,observation,
  });
  s.film.outline!.entities.push({id:"owner",kind:"character",name:"店员"});
  const read=()=>seamNotes(s,prev,shot,prev.id,shot.id).join();
  const out:Observation={...sample(149,"resting"),supportHand:"right",supporterId:"owner"};
  record(prev,out);
  expect(read()).toContain("依据不足");
  const incoming:Observation={...sample(150,"resting"),supportHand:"left",supporterId:"owner",
    arrival:"enters",entrantId:"owner"};
  record(shot,incoming);
  expect(read()).toContain("换扶");
  expect(read()).toContain("入画动机待核");
  record(shot,{...incoming,entranceCue:"门响后转身"});
  expect(read()).toContain("门响后转身");
  expect(seamNotes(s,prev,shot,prev.id,"stale").join()).toContain("证据不足");
  layer(s,150,151);
  expect(read()).not.toContain("门响后转身");
  expect(read()).toContain("旧观察");
  expect(()=>validateObservation({...out,supportHand:"自动"} as unknown as Observation)).toThrow(/扶页手/);
});
