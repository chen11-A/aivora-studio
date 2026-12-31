// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Snapshot } from "../app/contracts";
import { cutState } from "../stage/cut-state";
import { initialRehearsal, localRehearsal } from "../stage/rehearsal";
import { applyStudioChange, plannedContinuity } from "../stage/studio";
import { compileTimeline, type TimelineClip } from "../timeline";
import { editorRehearsal } from "./editor-rehearsal";
import { StageView } from "./StageView";

const step=8000,durationTick=150*step;
const clip:TimelineClip={id:"c18",shotId:"18",assetId:"file",takeId:"v",timelineStartTick:30*step,
  sourceInTick:12*step,sourceOutTick:162*step};
function fixture(clips:TimelineClip[]=[clip],bound=false) {
  const shots=["17","18"].map(id=>({id,title:id,durationTick,sceneId:"shop",beatIds:[],lines:[],referenceEntityIds:[]}));
  const s={project:{id:"p"},revision:183,shots,scenes:[{id:"shop",episodeId:"e"}],
    stage:{worlds:[],bindings:[]},
    film:{scriptRevision:"r",adoptedProposalId:"q",outline:{id:"o",scriptRevision:"r",entities:[]},candidates:[],adoptions:[],
      proposals:[{id:"q",scriptRevision:"r",outlineId:"o",shots}]},
    assets:[{id:"file",kind:"video",sha256:"a".repeat(64),durationTick:180*step}],
    production:{activeEpisodeId:"e",takeSelections:[{shotId:"18",takeId:"v",locked:false}],
      takes:[{id:"v",assetId:"file",shotId:"18",sourceInTick:12*step,sourceOutTick:162*step,
        scriptRevision:"r",proposalId:"q",outlineId:"o",referenceCandidateIds:[]}],episodeOverlays:[],subtitleDocuments:[]},
    timeline:{version:1,width:640,height:360,audioMode:"tracks",frameRate:{num:30,den:1},tracks:[{id:"v1",kind:"video",
      clips:[{id:"17",assetId:"file",timelineStartTick:0,sourceInTick:0,sourceOutTick:30*step},...clips]}]},
  } as unknown as Snapshot;
  if(bound){
    s.stage.worlds.push({sceneId:"shop",durationTick,objects:[],landmarks:[],cameras:[{id:"cam",name:"场次机位",fov:45,
      keyframes:[{tick:0,position:[0,2,3],target:[0,0,0]}]}]});
    s.stage.bindings.push({clipId:"c18",shotId:"18",assetId:"file",takeId:"v",cameraId:"cam",sceneId:"shop",
      sourceInTick:12*step,sourceOutTick:162*step,performanceInTick:0,performanceOutTick:durationTick});
  }
  applyStudioChange(s,{kind:"plan",shotId:"18",basis:cutState(s,s.film.proposals[0]!.shots[1]!).basis,
    plan:{...initialRehearsal("pull",5),anchor:"书页外沿"}});
  return s;
}
const read=(s:Snapshot)=>editorRehearsal(s,compileTimeline(s.timeline),"c18");

it("uses the same camera decision for a silent insert on the canvas and in the video request",()=>{
  const s=fixture(), shots=s.film.proposals[0]!.shots;
  const prev=shots[0]!, shot=shots[1]!, plan=s.stage.studio!.plans[0]!.plan;
  plan.relation="auto";
  prev.category="action"; shot.category="prop";
  expect(plannedContinuity(s,shot,prev)).toBe("camera-switch");
  shot.continuityMode="same-camera";
  expect(plannedContinuity(s,shot,prev)).toBe("same-camera");
  plan.relation="reverse";
  expect(plannedContinuity(s,shot,prev)).toBe("camera-switch");
  plan.relation="cross";
  expect(plannedContinuity(s,shot,prev)).toBe("cross-scene");
});

it("maps master frames to the saved proxy from the registered take in-point, with no scene binding",()=>{
  const s=fixture(),before=structuredClone(s),at=read(s);
  if(typeof at!=="function")throw Error(String(at));
  for(const n of [0,98,99,120,149]){
    const expected=localRehearsal("shop",s.stage.studio!.plans[0]!.plan,n*step,durationTick);
    expect(at(30+n)?.sample).toEqual({...expected,frame:30+n});
  }
  expect(at(29)).toBeUndefined();
  expect(at(180)).toBeUndefined();
  expect(s).toEqual(before);
});

it("does not stretch trimmed, held, retimed, split or dissolved media into rehearsal time",()=>{
  const cases:TimelineClip[][]=[
    [{...clip,sourceInTick:13*step}],
    [{...clip,retime:{kind:"hold",outputFrames:150}}],
    [{...clip,retime:{kind:"speed",num:2,den:1}}],
    [{...clip,sourceOutTick:72*step},{...clip,id:"other",sourceInTick:72*step,timelineStartTick:90*step}],
    [{...clip,transitionIn:{kind:"dissolve",leftClipId:"17",frames:6}}],
  ];
  for(const clips of cases)expect(typeof read(fixture(clips))).toBe("string");
  const s=fixture();
  s.stage.studio!.plans[0]!.previousBasis="old";
  expect(read(s)).toMatch(/上镜/);
  s.assets[0]!.sha256="b".repeat(64);
  expect(read(s)).toMatch(/依据/);
});

it.each([true,false])("keeps scene binding and local rehearsal separate (bound %s)",async bound=>{
  const s=fixture([clip],bound),before=structuredClone(s),edit=vi.fn();
  const node=document.createElement("div"),root=createRoot(node);
  vi.stubGlobal("React",React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  try{
    const render=(frame:number)=>React.act(async()=>root.render(React.createElement(StageView,{
      snapshot:s,plan:compileTimeline(s.timeline),frame,edit,busy:false})));
    const local=()=>node.querySelector<HTMLElement>('[data-testid="editor-local-rehearsal"]');
    await render(129);
    if(bound){
      expect(node.querySelector('[data-testid="stage-sample"]')).toBeTruthy();
      expect(local()).toBeNull();
      await React.act(async()=>node.querySelector("button")!.click());
    }
    expect(local()?.dataset.localFrame).toBe("99");
    expect(local()?.textContent).toContain("非实际回片");
    await render(150);
    expect(local()?.dataset.localFrame).toBe("120");
    await React.act(async()=>local()!.querySelector("button")!.click());
    expect(local()).toBeNull();
    expect(edit).not.toHaveBeenCalled();
    expect(s).toEqual(before);
  }finally{
    await React.act(async()=>root.unmount());
    vi.unstubAllGlobals();
  }
});
