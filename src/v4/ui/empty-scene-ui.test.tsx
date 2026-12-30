// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {App} from "./App";
import type {DesktopRequest,DesktopResponse,WorkerRequest,WorkerResponse,WorkerEnvelope,WorkerEvent} from "../app/contracts";
it("F01 actual App removes only an empty scene as independent history edit and removes an unconfirmed empty outline row without losing other work",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"aivora-f01-audit-")),project=join(dir,"project");
 let listen!:(event:{data:WorkerEnvelope})=>void;
 const pending=new Map<string,{resolve(r:WorkerResponse):void;reject(e:Error):void}>();
 const savedPort=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_event:string,fn:typeof listen)=>listen=fn,postMessage:(r:WorkerEvent)=>{
  if("ready"in r)return;const x=pending.get(r.id);pending.delete(r.id);if(r.ok)x?.resolve(r.response);else x?.reject(Error(r.error));
 }}});
 try{await import("../app/worker");}finally{if(savedPort)Object.defineProperty(process,"parentPort",savedPort);else Reflect.deleteProperty(process,"parentPort");}
 const send=(request:WorkerRequest)=>new Promise<WorkerResponse>((resolve,reject)=>{const id=randomUUID();pending.set(id,{resolve,reject});listen({data:{id,request}});});
 const seed=await send({kind:"new",directory:project,title:"R2 empty scene",fixture:false,size:"360"});
 if(seed.kind!=="project")throw Error("new project");
 await send({kind:"close"});
 const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const inFlight=new Set<Promise<unknown>>();
 const actual=async(q:DesktopRequest):Promise<DesktopResponse>=>{
  if(q.kind==="reopen"||q.kind==="open"){const r=await send({kind:"open",directory:project});if(r.kind!=="project")throw Error("open");return r;}
  if(q.kind==="edit"||q.kind==="snapshot"||q.kind==="close"){const r=await send(q);if(r.kind!=="project"&&r.kind!=="closed")throw Error("project reply");return r;}
  throw Error("unexpected desktop request:"+q.kind);
 };
 window.aivoraV4={request:q=>{const p=actual(q);inFlight.add(p);void p.then(()=>inFlight.delete(p),()=>inFlight.delete(p));return p;}};
 async function drain(){do{await Promise.allSettled(Array.from(inFlight));await Promise.resolve();}while(inFlight.size);}
 const button=(text:string)=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent===text||b.getAttribute("aria-label")===text)!;
 const click=async(b:HTMLButtonElement)=>{expect(b).toBeTruthy();expect(b.disabled).toBe(false);await React.act(async()=>{b.click();await drain();});};
 function nav(i:number){return host.querySelectorAll<HTMLButtonElement>('nav[aria-label="制作阶段"] button')[i]!;}
 async function type(label:string,value:string){
  const el=host.querySelector<HTMLInputElement|HTMLTextAreaElement>('[aria-label="'+label+'"]')!;
  const proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
  expect(el).toBeTruthy();await React.act(async()=>{Object.getOwnPropertyDescriptor(proto,"value")!.set!.call(el,value);el.dispatchEvent(new Event("input",{bubbles:true}));await drain();});
 }
 async function snapshot(){const r=await send({kind:"snapshot"});if(r.kind!=="project")throw Error("snapshot");return r.snapshot;}
 try{
  await React.act(async()=>root.render(React.createElement(App)));
  await click(button("重新打开"));await click(nav(1));
  await type("新场次名称","误加空场");await click(button("添加场次"));
  await type("新场次名称","保留空场");await click(button("添加场次"));
  await click(nav(0));await type("剧名","保留这次剧名修改");await click(button("保存剧名"));
  const before=await snapshot();expect(before.scenes.map(s=>s.title)).toEqual(["误加空场","保留空场"]);
  expect(before.project.title).toBe("保留这次剧名修改");expect(before.shots).toEqual([]);
  const chooseScene=async(id:string)=>{const input=host.querySelector<HTMLSelectElement>('select[aria-label="新增镜头所在场次"]')!;await React.act(async()=>{input.value=id;input.dispatchEvent(new Event("change",{bubbles:true}));await drain();});};
  await click(nav(2));await chooseScene(before.scenes[1]!.id);await chooseScene(before.scenes[0]!.id);
  await click(nav(1));const scenePanel=Array.from(host.querySelectorAll(".panel")).find(p=>p.querySelector("h2")?.textContent?.startsWith("场次"))!;
  expect(scenePanel.textContent).toContain("误加空场");expect(scenePanel.textContent).toContain("保留空场");
  const confirm=vi.spyOn(window,"confirm");
  confirm.mockReturnValueOnce(false);await click(button("删除空场次 误加空场"));expect(await snapshot()).toEqual(before);
  confirm.mockReturnValueOnce(true);await click(button("删除空场次 误加空场"));
  const removed=await snapshot();expect(removed.revision).toBe(before.revision+1);expect(removed.scenes).toEqual([before.scenes[1]]);
  expect(removed.project).toEqual(before.project);expect(removed.timeline).toEqual(before.timeline);expect(removed.film).toEqual(before.film);
  await click(nav(2));expect((host.querySelector('select[aria-label="新增镜头所在场次"]') as HTMLSelectElement).value).toBe(before.scenes[1]!.id);
  await type("新镜头名称","仍可添加");await click(button("添加镜头"));expect((await snapshot()).shots[0]?.sceneId).toBe(before.scenes[1]!.id);
  await click(button("撤销"));const removedAfterShotUndo=await snapshot();expect(removedAfterShotUndo.scenes).toEqual(removed.scenes);expect(removedAfterShotUndo.shots).toEqual(before.shots);
  await click(button("关闭工程"));await click(button("重新打开"));expect(await snapshot()).toEqual(removedAfterShotUndo);
  await click(button("撤销"));const undone=await snapshot();expect(undone.scenes).toEqual(before.scenes);expect(undone.project.title).toBe(before.project.title);
  await click(button("重做"));expect((await snapshot()).scenes).toEqual(removed.scenes);expect((await snapshot()).project.title).toBe(before.project.title);
  // A real second episode is independent; no renderer or Worker cross-episode empty deletion.
  await type("新分集名称","第二集");await click(button("添加分集"));
  const e2=(await snapshot()).episodes.find(e=>e.title==="第二集")!;
  const chooseEpisode=async(id:string)=>{const el=host.querySelector<HTMLSelectElement>('select[aria-label="当前分集"]')!;await React.act(async()=>{el.value=id;el.dispatchEvent(new Event("change",{bubbles:true}));await drain();});};
  await chooseEpisode(e2.id);await click(nav(1));await type("新场次名称","第二集空场");await click(button("添加场次"));
  const other=(await snapshot()).scenes.find(s=>s.title==="第二集空场")!;
  await chooseEpisode(before.production.activeEpisodeId!);
  const checked=await snapshot();expect(host.textContent).not.toContain("第二集空场");
  await expect(send({kind:"edit",projectId:checked.project.id,revision:checked.revision,operationId:randomUUID(),edit:{type:"removeEmptyScene",sceneId:other.id}})).rejects.toThrow("当前分集");
  expect(await snapshot()).toEqual(checked);
  await expect(send({kind:"edit",projectId:checked.project.id,revision:checked.revision,operationId:randomUUID(),edit:{type:"removeScene",id:checked.scenes[0]!.id}} as unknown as WorkerRequest)).rejects.toThrow("未知编辑操作");
  expect(await snapshot()).toEqual(checked);confirm.mockRestore();

  // Real outline draft: preserve a valid user-edited first scene then accidentally append an empty draft scene.
  await click(nav(0));await type("剧本原文","场次1：书店\n甲：你好。");await click(button("保存剧本"));
  const draftBefore=await snapshot();
  await type("场次 1 名称","人工改过的书店");
  await click(button("添加节拍场次"));
  const outline=host.querySelector(".outline-panel")!;
  expect(outline.querySelectorAll('.outline-scenes input')).toHaveLength(2);
  await click(button("确认故事节拍"));
  expect(host.textContent).toContain("提纲场次没有剧情节拍");expect(await snapshot()).toEqual(draftBefore);
  expect((outline.querySelector('input[aria-label="场次 1 名称"]') as HTMLInputElement).value).toBe("人工改过的书店");
  const emptyName=(outline.querySelector('input[aria-label="场次 2 名称"]') as HTMLInputElement).value;
  expect(outline.querySelector('[aria-label="移除草稿空场次 人工改过的书店"]')).toBeNull();
  await click(button("移除草稿空场次 "+emptyName));
  expect(outline.querySelectorAll('.outline-scenes input')).toHaveLength(1);
  expect((outline.querySelector('input[aria-label="场次 1 名称"]') as HTMLInputElement).value).toBe("人工改过的书店");
  expect(await snapshot()).toEqual(draftBefore);
  await click(button("确认故事节拍"));
  const valid=await snapshot();expect(valid.film.outline?.scenes.map(s=>s.title)).toEqual(["人工改过的书店"]);
  expect(valid.project.scriptText).toBe(draftBefore.project.scriptText);
  expect(valid.film.scriptSources).toEqual(draftBefore.film.scriptSources);
  // Even a confirmed outline with no adopted shot yet is not an empty deletable project scene.
  const confirmedId=valid.film.outline!.scenes[0]!.id;await click(nav(1));
  expect(host.querySelector('[aria-label="删除空场次 人工改过的书店"]')).toBeNull();expect(host.textContent).toContain("场次已被确认的提纲");
  await expect(send({kind:"edit",projectId:valid.project.id,revision:valid.revision,operationId:randomUUID(),edit:{type:"removeEmptyScene",sceneId:confirmedId}})).rejects.toThrow("确认的提纲");
  expect(await snapshot()).toEqual(valid);
  // Confirmed history remains byte-identical when removing a new local empty draft row.
  await click(nav(0));await click(button("添加节拍场次"));const local=host.querySelector('input[aria-label="场次 2 名称"]') as HTMLInputElement;
  await click(button("移除草稿空场次 "+local.value));expect(await snapshot()).toEqual(valid);expect(button("确认故事节拍").disabled).toBe(true);
  console.log(JSON.stringify({audit:"actual App, Worker, SQLite",deletedOnlySelected:true,confirmCancelNoWrite:true,renamePreserved:true,undoOriginalOrder:true,removedSelectionCannotBlockAddShot:true,reopenRedo:true,crossEpisodeRejected:true,privateInverseRejected:true,emptyDraftDeleteRetainedManualName:true,confirmedSourceHistoryUnchanged:true,confirmedSceneReject:true,zeroRemoteCalls:true}));
 }finally{await React.act(async()=>root.unmount());host.remove();await send({kind:"close"});vi.unstubAllGlobals();rmSync(dir,{recursive:true,force:true});}
},30000);
