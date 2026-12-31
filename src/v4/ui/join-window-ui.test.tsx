// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Snapshot } from "../app/contracts";
import { overlayTimelineBasis } from "../overlay/domain";
import { prepareJoinWindow } from "../production/join-window";
import { compileTimeline, replaceWindow, type TimelineClip, type TimelineDocument } from "../timeline";
import { EditorWindow } from "./EditorWindow";

const step = 8000;
const hash = (id:string) => id.repeat(64);
function fixture() {
  const assets = ["a","b","c","d"].map(id=>({ id, name:id, kind:id==="d"?"image":"video", sha256:hash(id), durationTick:150*step }));
  const takes = ["a","b","c"].map(id=>({ id, shotId:"18", assetId:id, sourceInTick:0, sourceOutTick:(id==="c"?90:150)*step,
    scriptRevision:"r", proposalId:"p", outlineId:"o", referenceCandidateIds:[] }));
  const original: TimelineDocument = {version:1, width:640, height:360, frameRate:{num:30,den:1},
    tracks:[{id:"main",kind:"video",clips:[{id:"18",shotId:"18",takeId:"a",assetId:"a",timelineStartTick:0,
      sourceInTick:0,sourceOutTick:150*step}]}]};
  const replace = (timeline:TimelineDocument,i:number,start:number) =>
    replaceWindow(timeline,takes[i]!,takes[i+1]!,assets,{
      clipId:"18",priorTakeId:takes[i]!.id,priorSha256:assets[i]!.sha256,takeSha256:assets[i+1]!.sha256,
      sourceStart:0,targetStart:start,targetEnd:150,usableStart:0,usableEnd:150-start,anchors:[],contact:"none",sourceApproved:true,
    });
  const timeline=replace(replace(original,0,0),1,60);
  const shots=[{id:"18",sceneId:"s",referenceEntityIds:[]}];
  return {project:{id:"project"},revision:175,timeline,assets,shots,scenes:[{id:"s",episodeId:"e"}],
    film:{scriptRevision:"r",adoptedProposalId:"p",outline:{id:"o",scriptRevision:"r"},candidates:[],adoptions:[],
      proposals:[{id:"p",scriptRevision:"r",outlineId:"o",shots}]},
    production:{activeEpisodeId:"e",takes,takeSelections:[{shotId:"18",takeId:"c",locked:false}],episodeOverlays:[
      {episodeId:"e",timelineBasis:overlayTimelineBasis(compileTimeline(timeline)),document:{version:1,clips:[
        {id:"ink",kind:"still",assetId:"d",sha256:hash("d"),sourceInTick:0,sourceOutTick:0,width:1,height:1,
          timelineStartTick:0,timelineEndTick:150*step,keyframes:[{frameOffset:0,x:0,y:0,opacity:1}]}]}}]},
  } as unknown as Snapshot;
}

it.each([0,1])("opens from placement %i and requires separate picture, V2 and final decisions",async index=>{
  const snapshot=fixture();
  const span=compileTimeline(snapshot.timeline).videoSpans[index]!;
  const edit=vi.fn(),confirm=vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const holder=document.createElement("div");
  document.body.append(holder);
  const root=createRoot(holder);
  vi.stubGlobal("React",React);
  vi.stubGlobal("confirm",confirm);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  try{
    await React.act(async()=>root.render(React.createElement(EditorWindow,{snapshot,span,frame:span.outputStartFrame,disabled:false,edit})));
    const panel=holder.querySelector<HTMLElement>('[data-testid="join-window"]')!;
    const pick=panel.querySelector("select")!;
    const choose=async(value:string)=>React.act(async()=>{
      pick.value=value;
      pick.dispatchEvent(new Event("change",{bubbles:true}));
    });
    await choose("b");
    const button=panel.querySelector("button")!;
    const boxes=panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(panel.textContent).toContain("[0, 150)");
    expect(panel.textContent).toContain("V2 静图");
    expect(boxes).toHaveLength(2);
    expect(button.disabled).toBe(true);
    await React.act(async()=>boxes[0]!.click());
    expect(button.disabled).toBe(true);
    await React.act(async()=>boxes[1]!.click());
    expect(button.disabled).toBe(false);
    await React.act(async()=>button.click());
    expect(edit).not.toHaveBeenCalled();
    await choose("a");
    await choose("b");
    expect(button.disabled).toBe(true);
    expect(panel.querySelectorAll("input:checked")).toHaveLength(0);
    for(const box of panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
      await React.act(async()=>box.click());
    await React.act(async()=>button.click());
    expect(edit).toHaveBeenCalledExactlyOnceWith({
      type:"adoptShotTake",takeId:"b",fixedWindow:true,windowEdit:prepareJoinWindow(snapshot,"18","b",0),
    },expect.any(String));
    expect(button.disabled).toBe(true);
  }finally{
    await React.act(async()=>root.unmount());
    holder.remove();
    vi.unstubAllGlobals();
  }
});

it("blocks short windows, changed references, rejected footage, old overlay bindings and motion layers",()=>{
  const prepare=(s:Snapshot)=>prepareJoinWindow(s,"18","b",0);
  expect(()=>prepareJoinWindow(fixture(),"18","b",1)).toThrow(/不足/);
  const locked=fixture(); locked.production.takeSelections[0]!.locked=true;
  expect(()=>prepare(locked)).toThrow(/锁定/);
  const old=fixture(); old.production.takes[0]!.proposalId="other";
  expect(()=>prepare(old)).toThrow(/同稿/);
  const rejected=fixture();
  rejected.film.revisionCards=[{disposition:"reject",evidence:{targetIndex:0,basis:{targets:[
    {sha256:hash("b"),sourceInTick:0,sourceOutTick:step}]}}}] as unknown as Snapshot["film"]["revisionCards"];
  expect(()=>prepare(rejected)).toThrow(/否决/);
  const stale=fixture(); stale.production.episodeOverlays[0]!.timelineBasis="other";
  expect(()=>prepare(stale)).toThrow(/V2/);
  const moving=fixture();
  moving.production.episodeOverlays[0]!.document.clips[0]!.keyframes.push({frameOffset:20,x:0,y:0,opacity:0});
  expect(()=>prepare(moving)).toThrow(/动态/);
});

it("keeps hard audio cues while comparing full takes and clears confirmations on edits",async()=>{
  const snapshot=fixture();
  const span=compileTimeline(snapshot.timeline).videoSpans[1]!;
  const edit=vi.fn(),holder=document.createElement("div");
  document.body.append(holder);
  const root=createRoot(holder);
  vi.stubGlobal("React",React);
  vi.stubGlobal("confirm",()=>true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  try{
    await React.act(async()=>root.render(React.createElement(EditorWindow,{snapshot,span,frame:60,disabled:false,edit})));
    const panel=holder.querySelector<HTMLElement>('[data-testid="join-window"]')!;
    const select=panel.querySelector("select")!;
    const choose=(id:string)=>React.act(async()=>{
      select.value=id;
      select.dispatchEvent(new Event("change",{bubbles:true}));
    });
    const set=(label:string,value:string)=>React.act(async()=>{
      const field=panel.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(field,value);
      field.dispatchEvent(new Event("input",{bubbles:true}));
    });
    await choose("b");
    await set("动作 1","96");await set("声音 1","96");
    await set("动作 2","120");await set("声音 2","119");
    expect(panel.textContent).toContain("相差 1 帧");
    expect(panel.querySelector("button")!.disabled).toBe(true);
    await set("声音 2","120");
    const approve=async()=>{
      for(const box of panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))
        await React.act(async()=>box.click());
    };
    await approve();
    expect(panel.querySelector("button")!.disabled).toBe(false);
    await choose("a");
    expect(panel.textContent).toContain("声点需同时填写");
    await choose("b");
    expect(panel.querySelector("button")!.disabled).toBe(true);
    await approve();
    await React.act(async()=>panel.querySelector("button")!.click());
    expect(edit.mock.calls[0]?.[0].windowEdit.anchors).toEqual([{source:96,target:96},{source:120,target:120}]);
  } finally {
    await React.act(async()=>root.unmount());
    holder.remove();vi.unstubAllGlobals();
  }
});

it("keeps the single-window ranking readable under V2, only unlocking after an explicit disjoint review",async()=>{
  const snapshot=fixture();
  snapshot.timeline={...snapshot.timeline,tracks:[{id:"main",kind:"video",clips:[
    {id:"18",shotId:"18",assetId:"a",takeId:"a",sourceInTick:0,sourceOutTick:150*step,timelineStartTick:0}
  ]}]};
  snapshot.production.takeSelections[0]!.takeId="a";
  const plan=compileTimeline(snapshot.timeline),span=plan.videoSpans[0]!;
  const layer=snapshot.production.episodeOverlays[0]!;
  layer.timelineBasis=overlayTimelineBasis(plan);
  layer.document.clips[0]!.timelineStartTick=120*step;
  const edit=vi.fn(),holder=document.createElement("div");
  document.body.append(holder);
  const root=createRoot(holder);
  vi.stubGlobal("React",React);
  vi.stubGlobal("confirm",()=>true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  try{
    await React.act(async()=>root.render(React.createElement(EditorWindow,{snapshot,span,frame:119,disabled:false,edit})));
    const panel=holder.querySelector<HTMLElement>('[data-testid="editor-window"]')!;
    const choose=(index:number,value:string)=>React.act(async()=>{
      const field=panel.querySelectorAll("select")[index]!;
      field.value=value;
      field.dispatchEvent(new Event("change",{bubbles:true}));
    });
    const button=()=>Array.from(panel.querySelectorAll("button")).find(b=>b.textContent==="确认保声换画")!;
    expect(panel.querySelector('[data-testid="window-readonly"]')!.textContent).toContain("[120, 150)");
    expect(panel.textContent).toContain("缺 60 帧");
    await choose(0,"b");await choose(1,"none");
    expect(panel.textContent).toContain("仅预排");
    expect(button().disabled).toBe(true);
    expect(panel.querySelector('input[type="checkbox"]')).toBeNull();
    await React.act(async()=>panel.querySelectorAll("button")[1]!.click());
    await choose(0,"b");await choose(1,"none");
    const boxes=panel.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    expect(boxes).toHaveLength(2);
    await React.act(async()=>boxes[0]!.click());
    expect(button().disabled).toBe(true);
    await React.act(async()=>boxes[1]!.click());
    expect(button().disabled).toBe(false);
    await React.act(async()=>button().click());
    expect(edit.mock.calls[0]?.[0].windowEdit).toMatchObject({targetEnd:120,preserveStill:{reviewed:true}});
  }finally{
    await React.act(async()=>root.unmount());
    holder.remove();vi.unstubAllGlobals();
  }
});

it("rejects discontinuous locks, a different shot, retiming and a cut inside the replacement",()=>{
  const s=fixture(), command=prepareJoinWindow(s,"18","b",0);
  const [a,b]=s.timeline.tracks[0]!.clips;
  const merge=(changes:Partial<TimelineClip>)=>replaceWindow({...s.timeline,
    tracks:[{...s.timeline.tracks[0]!,clips:[a!,{...b!,...changes}]}]},
    s.production.takes[2]!,s.production.takes[1]!,s.assets,command);
  expect(()=>merge({lockedSource:{...b!.lockedSource!,firstSample:96001}})).toThrow(/原声/);
  expect(()=>merge({lockedSource:{...b!.lockedSource!,takeId:"other"}})).toThrow(/原声/);
  expect(()=>merge({originClipId:"other"})).toThrow(/相邻/);
  expect(()=>merge({shotId:"other"})).toThrow();
  expect(()=>merge({timelineStartTick:61*step})).toThrow();
  expect(()=>merge({retime:{kind:"speed",num:2,den:1}})).toThrow(/变速/);
  expect(()=>merge({transitionIn:{kind:"dissolve",leftClipId:"18",frames:2}})).toThrow();
  command.cut={at:60,skip:1,continuityReviewed:true};
  expect(()=>merge({})).toThrow(/内切/);
});
