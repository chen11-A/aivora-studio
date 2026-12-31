// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createProject} from "../core";
import {DispatchLedger,type ModelCapability} from "../providers";
import type {TimelineDocument} from "../timeline";
import type {DesktopRequest,DesktopResponse,Snapshot} from "../app/contracts";
import type {ExtraWorkerRequest} from "../app/extra-contracts";
import {WorkerExtras,isExtraRequest} from "../app/worker-extras";
import {StoryReview} from "./StoryReview";

for(const injected of [false,true])it(`actual StoryReview controls → WorkerExtras / SQLite, ${injected?"explicit fake candidate":"packaged default blocked"}`,async()=>{
 const temp=mkdtempSync(join(tmpdir(),"v4-story-review-")),directory=join(temp,"project");
 const action="甲和乙看见桥🌉。",tail="低声说再见",script=action+"\r\n"+tail;
 const timeline:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},tracks:[]};
 const repo=createProject(directory,{title:"本地测试",scriptText:script,timeline,episodes:[{id:"e",title:"第一集"}]});
 const ledger=new DispatchLedger(join(temp,"global.sqlite")),before=repo.snapshot();
 const cap:ModelCapability={scope:{provider:"google",accountId:"fixture",credentialRevision:"1",billingScope:"grant",remoteProjectId:"fixture",
  model:"fixture",modelVersion:"fixture",apiVersion:"v1beta"},task:"director",sourceUrl:"https://example.test/fixture",checkedAt:0,expiresAt:3000,status:"verified"};
 const transport=vi.fn(async(_url:string,init:RequestInit)=>{
  const prompt=JSON.parse(String(init.body)).contents[0].parts[0].text;
  const p=JSON.parse(prompt.split("\n").at(-1));
  expect(p.sourceText).toBe(script);
  const quote=(text:string)=>({start:script.indexOf(text),end:script.indexOf(text)+text.length,quote:text});
  const value={requestId:p.requestId,scriptRevision:p.scriptRevision,sourceHash:p.sourceHash,chunkId:p.chunkId,
   entities:[{id:"a",name:"甲",kind:"character",evidence:quote("甲")},{id:"b",name:"乙",kind:"character",evidence:quote("乙")}],
   scenes:[{id:"s",title:"桥边",episodeId:"e",locationId:null}],
   beats:[{id:"act",sceneId:"s",kind:"action",text:action,evidence:quote(action),speakerId:null,speakerEvidence:null,characterIds:["a","b"],props:[]},
    {id:"say",sceneId:"s",kind:"dialogue",text:"再见",evidence:quote(tail),speakerId:"a",speakerEvidence:null,characterIds:["a"],props:[]}],
   proposedExpansions:[{beatId:"act",kind:"camera",description:"空间建立建议"}]};
  return Response.json({responseId:"fixture-response",modelVersion:"fixture",candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify(value)}]}}]});
 });
 const resolveCredential=vi.fn(()=> "fixture-secret");
 const extras=new WorkerExtras(injected?{currentCapability:()=>cap,now:()=>1000,dependencies:request=>({
   ledger,currentCapability:()=>cap,approval:{requestId:request.id,maxMicrosUsd:10,expiresAt:2000},
   verifyCreditOnly:()=>({requestId:request.id,billingScope:cap.scope.billingScope,proofId:"fixture-"+request.id,funding:"provider-enforced-credits-only",
    availableMicrosUsd:100,boundMicrosUsd:10,expiresAt:2000}),resolveCredential,transport,now:()=>1000,timeoutMs:1000
 })}:undefined);
 const rpc=vi.fn(async(request:DesktopRequest):Promise<DesktopResponse>=>{
   if(!isExtraRequest(request))throw Error("fixture unexpected desktop command");
   // Route actual control requests to the exact worker handler. No model result,
   // capability or credential returned as renderer input; fake transport is backend-only.
   const response=await extras.execute(request as ExtraWorkerRequest,{repo,directory,snapshot:repo.snapshot(),tools:{ffmpegPath:"ffmpeg",ffprobePath:"ffprobe"}});
   if(response.kind==="storySegments"||response.kind==="storyApproved"||response.kind==="outlineRequestPreview"||response.kind==="outlineProgress"||response.kind==="project")return response;
   throw Error("fixture unexpected Worker response");
 });
 const previous=window.aivoraV4;window.aivoraV4={request:rpc};
 const container=document.createElement("div");document.body.append(container);const root=createRoot(container);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const onProject=vi.fn();
 const show=(snapshot:Snapshot)=>React.act(async()=>root.render(React.createElement(StoryReview,{snapshot,busy:false,onProject})));
 const button=(text:string)=>Array.from(container.querySelectorAll("button")).find(b=>b.textContent===text);
 const click=async(text:string)=>{const b=button(text);expect(b?.disabled).toBe(false);await React.act(async()=>b!.click());};
 try{
  await show(before);
  await click("审查完整原文分块");await click("确认这些原文分块");await click("编译本地纲要请求");
  expect(container.querySelector("[data-testid=compiled-story-request]")).not.toBeNull();
  expect(repo.snapshot()).toEqual(before);
  if(!injected){
   expect(container.textContent).toContain("不可派发");expect(button("核对本次授权并生成分块候选")).toBeUndefined();
   expect(transport).not.toHaveBeenCalled();expect(resolveCredential).not.toHaveBeenCalled();return;
  }
  expect(container.textContent).toContain("尚未派发");expect(transport).not.toHaveBeenCalled();
  await click("核对本次授权并生成分块候选");
  expect(rpc.mock.calls.at(-1)?.[0]?.kind).toBe("dispatchOutlineChunk");
  expect(transport).toHaveBeenCalledTimes(1);expect(resolveCredential).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain("完整模型纲要候选 · 待人工确认");
  expect(container.textContent).toContain("空间建立建议");expect(container.textContent).toContain("不是原文事实");
  expect(repo.snapshot()).toEqual(before);expect(onProject).not.toHaveBeenCalled();
  const adopt=button("确认完整纲要并保存故事节拍")!;
  expect(adopt.disabled).toBe(true);
  const speaker=container.querySelector<HTMLSelectElement>('select[aria-label="确认说话人 say"]')!;
  await React.act(async()=>{speaker.value="b";speaker.dispatchEvent(new Event("change",{bubbles:true}));});
  expect(adopt.disabled).toBe(false);
  await click("确认完整纲要并保存故事节拍");
  expect(onProject).toHaveBeenCalledTimes(1);
  const saved=repo.snapshot();expect(saved.revision).toBe(before.revision+1);expect(saved.film.outline?.beats[1]?.speakerId).toBe("b");
  expect(saved.project.scriptText).toBe(script);expect(saved.timeline).toEqual(before.timeline);
  await show(saved);
  expect(container.querySelector("[data-testid=outline-candidate]")).toBeNull();
 }finally{
  await React.act(async()=>root.unmount());container.remove();window.aivoraV4=previous;
  vi.unstubAllGlobals();repo.close();ledger.close();rmSync(temp,{recursive:true,force:true});
 }
});
