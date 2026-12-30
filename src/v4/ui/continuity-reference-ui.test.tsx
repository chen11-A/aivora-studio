// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {ContinuityReference} from "./ContinuityReference";
import {continuityBasis,type ContinuityReceipt} from "../app/continuity-basis";
import type {DesktopRequest,Snapshot} from "../app/contracts";
const T=240000;
it("saves only the explicit target's real adopted predecessor and shows stale or damaged evidence as such",async()=>{
 const shots=["prev","next"].map(id=>({id,sceneId:"s"}));
 const takes=shots.map(shot=>({id:shot.id+"-take",shotId:shot.id,assetId:shot.id+"-asset",scriptRevision:"r",outlineId:"o",proposalId:"p",referenceCandidateIds:[],sourceInTick:0,sourceOutTick:T}));
 const clips=takes.map((take,i)=>({id:"clip-"+i,shotId:take.shotId,takeId:take.id,assetId:take.assetId,sourceInTick:0,sourceOutTick:T,timelineStartTick:i*T}));
 const s={project:{id:"fixture"},revision:1,shots,scenes:[{id:"s",episodeId:"e"}],assets:takes.map(take=>({id:take.assetId,kind:"video",name:take.assetId,sha256:"a".repeat(64),byteLength:100})),
  film:{scriptRevision:"r",outline:{id:"o",scriptRevision:"r"},adoptedProposalId:"p",proposals:[{id:"p",outlineId:"o",scriptRevision:"r",shots}]},
  production:{activeEpisodeId:"e",takes,takeSelections:takes.map(t=>({shotId:t.shotId,takeId:t.id,locked:true}))},
  timeline:{version:1,width:64,height:64,frameRate:{num:30,den:1},audioMode:"native",tracks:[{id:"v",kind:"video",clips}]}} as unknown as Snapshot;
 const receipt:ContinuityReceipt={version:1,kind:"adopted-v1-tail-reference",revision:1,basis:continuityBasis(s,"next"),source:{index:58,pts:"58",firstPts:"0",timeBase:"1/60"},png:{fileName:"tail.png",sha256:"b".repeat(64),byteLength:10}};
 const response={kind:"continuityReference",projectId:"fixture",revision:1,referenceId:"id",directory:"saved",receipt,url:"data:image/png;base64,"};
 let review:"cancel"|"current"|"damaged"="cancel";
 const request=vi.fn(async(req:DesktopRequest)=>{
  if(req.kind==="continuityReference")return response;
  if(review==="cancel")throw Error("媒体操作已取消");
  return {kind:"continuityCheck",projectId:"fixture",revision:req.kind==="continuityCheck"?req.revision:1,referenceId:"id",status:review,...(review==="current"?{url:"data:image/png;base64,new-preview"}:{})};
 });
 const container=document.createElement("div");document.body.append(container);const root=createRoot(container);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);vi.stubGlobal("aivoraV4",{request});
 const render=async(snapshot:Snapshot)=>React.act(async()=>root.render(React.createElement(ContinuityReference,{snapshot,shotId:"next",busy:false})));
 const click=async(label:string)=>React.act(async()=>Array.from(container.querySelectorAll("button")).find(b=>b.textContent===label)!.click());
 try{
  await render(s);await click("保存已采用前镜的实际末帧参照");
  expect(request).toHaveBeenLastCalledWith({kind:"continuityReference",projectId:"fixture",revision:1,shotId:"next"});
  expect(container.textContent).toContain("当前参照 · 已核对文件");expect(container.querySelector("img")?.alt).toBe("实际采用前镜末帧参照");
  await click("重新核对已保存参照");expect(container.textContent).toContain("媒体操作已取消");expect(container.textContent).toContain("当前参照 · 已核对文件");expect(container.querySelector("img")?.src).toBe(response.url);
  review="current";await click("重新核对已保存参照");expect(container.querySelector("img")?.src).toBe("data:image/png;base64,new-preview");
  await render({...s,revision:2});expect(container.textContent).toContain("关联仍相同");
  const reordered={...s,revision:3,timeline:{...s.timeline,tracks:[{id:"v",kind:"video" as const,clips:[clips[1]!,clips[0]!].map((clip,i)=>({...clip,timelineStartTick:i*T}))}]}};
  await render(reordered);expect(container.textContent).toContain("历史参照");expect(Array.from(container.querySelectorAll("button")).find(b=>b.textContent==="保存已采用前镜的实际末帧参照")?.disabled).toBe(true);
  review="damaged";await click("重新核对已保存参照");expect(request).toHaveBeenLastCalledWith({kind:"continuityCheck",projectId:"fixture",revision:3,referenceId:"id"});
  expect(container.textContent).toContain("文件或原片校验失败");expect(container.querySelector("img")).toBeNull();
  expect(request.mock.calls.every(([action])=>["continuityReference","continuityCheck"].includes(action.kind))).toBe(true);
 }finally{await React.act(async()=>root.unmount());container.remove();vi.unstubAllGlobals();}
});
