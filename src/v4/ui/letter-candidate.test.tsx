// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import type {DesktopRequest,DesktopResponse,Snapshot} from "../app/contracts";
import {LetterMotion} from "./LetterMotion";
import {compileTimeline} from "../timeline";
import {overlayTimelineBasis} from "../overlay/domain";

it.each(["none","page","partial","stale","adjacent"])("trial retains selection, checks touch and motion, binds shadows only to valid overlays (%s)",async(mode)=>{
  const host=document.createElement("div");
  document.body.append(host);
  const root=createRoot(host);
  const span={id:"clip",takeId:"current",shotId:"s",assetId:"a",sourceInTick:0,sourceOutTick:1200000,timelineStartTick:0};
  const prior={id:"current",assetId:"a",shotId:"s",proposalId:"p",scriptRevision:"r",outlineId:"o",
    sourceInTick:0,sourceOutTick:1200000,referenceCandidateIds:[]};
  const initial={project:{id:"project"},revision:8,assets:["a","b","c"].map(id=>({
    id,name:id,sha256:id.repeat(64),durationTick:1200000,kind:"video"})),
    timeline:{version:1,width:640,height:360,frameRate:{num:30,den:1},audioMode:"native",
      tracks:[{id:"video",kind:"video",clips:[span,{...span,id:"after",assetId:"c",takeId:"later",shotId:"next",timelineStartTick:1200000}]}]},
    film:{scriptRevision:"r",outline:{id:"o",scriptRevision:"r"},adoptedProposalId:"p",adoptions:[],candidates:[],
      proposals:[{id:"p",outlineId:"o",scriptRevision:"r",shots:[{id:"s",referenceEntityIds:[]}]}]},
    production:{takeSelections:[{shotId:"s",takeId:"current"}],takes:[prior,{...prior,id:"duplicate"},
      {...prior,id:"expired",assetId:"c",proposalId:"old"},{...prior,id:"candidate",assetId:"b"}]}} as unknown as Snapshot;
  const sha256="d".repeat(64);
  const layer={episodeId:"episode",timelineBasis:mode==="stale"?"old":overlayTimelineBasis(compileTimeline(initial.timeline)),
    document:{version:1,clips:[{id:"lettering",assetId:"ink",sha256,kind:"still",sourceInTick:0,sourceOutTick:0,
      timelineStartTick:mode==="adjacent"?1200000:800000,timelineEndTick:1600000,width:mode==="partial"?0.5:1,height:1,
      keyframes:[{frameOffset:0,x:0,y:0,opacity:1}]}]}};
  const snapshot={...initial,assets:[...initial.assets,{id:"ink",name:"page",kind:"image",sha256}],
    production:{...initial.production,activeEpisodeId:"episode",episodeOverlays:mode==="none"?[]:[layer]}} as unknown as Snapshot;
  const request=vi.fn(async(q:DesktopRequest):Promise<DesktopResponse>=>{
    if(q.kind==="export")return {kind:"cancelled"};
    if(q.kind!=="letterMotion")throw Error("unexpected request");
    return {...q,session:"session",assetId:"b",takeId:"candidate",shotId:"s",sha256:"b".repeat(64),
      sourceInTick:0,sourceOutTick:1200000,first:0,last:119,width:1280,height:720,fps:24,
      comparisonNote:"",observeSec:[],motion:{status:"unknown",reason:"微移"},
      rehearsal:{touchSec:0.36,startSec:3.28,stopSec:4},
      mainPull:{status:"measured",start:79,stable:96,from:221,to:101,startRange:[78,80],
        stableRange:[95,97],earlyFrame:22,driftPx:6,holdFrames:24}};
  });
  vi.stubGlobal("React",React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  vi.stubGlobal("aivoraV4",{request});
  const button=(part:string)=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent?.includes(part));
  const check=(part:string)=>Array.from(host.querySelectorAll("label")).find(l=>l.textContent?.includes(part))!.querySelector("input")!;
  const select=async(value:string)=>React.act(async()=>{
    const el=host.querySelector("select")!;
    el.value=value;
    el.dispatchEvent(new Event("change",{bubbles:true}));
  });
  try{
    await React.act(async()=>root.render(React.createElement(LetterMotion,{snapshot,clipId:"clip",disabled:false})));
    expect(Array.from(host.querySelectorAll("option")).map(o=>o.value)).toEqual(["","candidate"]);
    expect(host.querySelector("select")!.value).toBe("");
    await select("candidate");
    await React.act(async()=>button("测量所选候选")!.click());
    expect(request.mock.calls[0]![0]).toMatchObject({kind:"letterMotion",candidateTakeId:"candidate"});
    expect(host.textContent).toContain("真实首动仍未知");
    await React.act(async()=>check("核对先前微移").click());
    expect(button("另存节拍")).toBeUndefined();
    await React.act(async()=>{
      const field=check("原片首次触纸");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(field,"10");
      field.dispatchEvent(new Event("input",{bubbles:true}));
    });
    expect(button("另存节拍")!.disabled).toBe(true);
    const shadow=host.querySelectorAll("label");
    expect(Array.from(shadow).some(l=>l.textContent?.includes("让纸面校字层跟随原片手影"))).toBe(mode==="page");
    await React.act(async()=>check("保留当前静态叠图").click());
    await React.act(async()=>button("另存节拍")!.click());
    expect(request.mock.calls[1]![0]).toMatchObject({kind:"export",letterTrial:{useMainPull:true,
      touchFrame:10,waitForStable:true,candidateTakeId:"candidate",confirmCandidate:true}});
    const first=request.mock.calls[1]![0];
    if(first.kind!=="export"||!first.letterTrial)throw Error("missing trial");
    expect(first.letterTrial).not.toHaveProperty("shadowOverlaySha");
    if(mode==="page"){
      expect(host.textContent).toContain("主帧 [100, 200)");
      expect(check("让纸面校字层").checked).toBe(false);
      await React.act(async()=>check("保留当前静态叠图").click());
      expect(button("另存节拍")!.disabled).toBe(false);
      await React.act(async()=>check("让纸面校字层").click());
      expect(button("另存节拍")!.disabled).toBe(true);
      expect(host.textContent).not.toContain("已取消，原片不变");
      await React.act(async()=>check("保留当前静态叠图").click());
      await React.act(async()=>button("另存节拍")!.click());
      expect(request.mock.calls[2]![0]).toMatchObject({kind:"export",letterTrial:{...first.letterTrial,shadowOverlaySha:sha256}});
    }
    await select("");
    expect(button("另存节拍")).toBeUndefined();
    expect(host.textContent).not.toContain("真实首动仍未知");
    expect(request).toHaveBeenCalledTimes(mode==="page"?3:2);
  }finally{
    await React.act(async()=>root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
