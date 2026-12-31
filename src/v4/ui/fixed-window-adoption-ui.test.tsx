// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {TakePanel} from "./TakePanel";
import type {RevisionEdit,Snapshot} from "../app/contracts";
const T=240000;
it("actual candidate button keeps ordinary adoption separate and requires subtitle confirmation for fixed window",async()=>{
 const shot={id:"shot",durationTick:T,sceneId:"s",referenceEntityIds:[]};
 const common={shotId:"shot",proposalId:"p",scriptRevision:"r",outlineId:"o",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:T};
 const prior={...common,id:"old",assetId:"old-asset"},replacement={...common,id:"new",assetId:"new-asset"},long={...common,id:"long",assetId:"long-asset",sourceOutTick:T*2};
 const clip={id:"clip",shotId:"shot",takeId:"old",assetId:"old-asset",sourceInTick:0,sourceOutTick:T,timelineStartTick:0,audio:{participation:"mute" as const}};
 const snapshot={project:{id:"fixture"},revision:4,shots:[shot],scenes:[{id:"s",episodeId:"e"}],assets:[{id:"old-asset",kind:"video",name:"old"},{id:"new-asset",kind:"video",name:"new"},{id:"long-asset",kind:"video",name:"long"}],
  film:{scriptRevision:"r",outline:{id:"o",scriptRevision:"r"},proposals:[{id:"p",outlineId:"o",scriptRevision:"r",shots:[shot]}],adoptedProposalId:"p",candidates:[],adoptions:[]},
  production:{activeEpisodeId:"e",takes:[prior,replacement,long],takeSelections:[{shotId:"shot",takeId:"old",locked:false}],episodeOverlays:[],
   subtitleDocuments:[{episodeId:"e",document:{version:1,language:"zh",lines:[{id:"l",originClipId:"clip",videoAssetId:"old-asset",takeId:"old",shotId:"shot"}]}}]},
  timeline:{version:1,width:64,height:64,frameRate:{num:30,den:1},audioMode:"mixed",tracks:[{id:"v",kind:"video",clips:[clip]}]}} as unknown as Snapshot;
 const edit=vi.fn<(command:RevisionEdit,description:string)=>void>(),confirm=vi.spyOn(window,"confirm");
 const container=document.createElement("div");document.body.append(container);const root=createRoot(container);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const render=async(s:Snapshot)=>React.act(async()=>root.render(React.createElement(TakePanel,{snapshot:s,shotId:"shot",busy:false,edit,onProject:()=>{}})));
 const row=(name:string)=>Array.from(container.querySelectorAll(".candidate-row")).find(r=>r.querySelector("small")?.textContent?.startsWith(name+" ·"))!;
 const button=(name:string,label:string)=>Array.from(row(name).querySelectorAll("button")).find(b=>b.textContent===label)!;
 const fixed=(name:string)=>button(name,"固定窗口换用（保留声音与剪点）");
 try{
  await render(snapshot);
  const unverified = container.querySelector<HTMLSelectElement>('select[aria-label="网页回片"]')!;
  expect(Array.from(unverified.options).filter(o=>o.value && o.disabled)).toHaveLength(3);
  expect(unverified.textContent).toContain("缺少有效摘要，无法认领");
  expect(fixed("new").disabled).toBe(false);expect(fixed("long").disabled).toBe(true);expect(row("long").textContent).toContain("不等长");
  confirm.mockReturnValueOnce(false);await React.act(async()=>fixed("new").click());expect(edit).not.toHaveBeenCalled();
  confirm.mockReturnValueOnce(true);await React.act(async()=>fixed("new").click());
  expect(edit).toHaveBeenLastCalledWith({type:"adoptShotTake",takeId:"new",fixedWindow:true,subtitleReanchorReviewed:true},"固定窗口换用候选");
  await React.act(async()=>button("new","采用候选视频").click());expect(edit).toHaveBeenLastCalledWith({type:"adoptShotTake",takeId:"new"},"采用候选视频");
  const activeNative={...snapshot,timeline:{...snapshot.timeline,tracks:[{id:"v",kind:"video" as const,clips:[{...clip,audio:{participation:"native-mix" as const,gain:1}}]}]}};
  await render(activeNative);expect(fixed("new").disabled).toBe(true);expect(row("new").textContent).toContain("改变原声音");
  edit.mockClear();confirm.mockClear();
  confirm.mockReturnValueOnce(false);await React.act(async()=>button("new","采用候选视频").click());
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("素材原声"));expect(edit).not.toHaveBeenCalled();
  confirm.mockReturnValueOnce(true);await React.act(async()=>button("new","采用候选视频").click());
  expect(edit).toHaveBeenCalledExactlyOnceWith({type:"adoptShotTake",takeId:"new"},"采用候选视频");
  await render({...snapshot,production:{...snapshot.production,takeSelections:[{shotId:"shot",takeId:"old",locked:true}]}});expect(fixed("new").disabled).toBe(true);
 }finally{await React.act(async()=>root.unmount());container.remove();confirm.mockRestore();vi.unstubAllGlobals();}
});
