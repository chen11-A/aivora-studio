// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {it,expect,vi} from "vitest";
import {FilmAssets} from "./FilmAssets";
import {ReferenceQCPanel} from "./ReferenceQCPanel";
import {ComfyShotPanel} from "./ComfyShotPanel";
import {referenceLabel,type FilmState} from "../film";
import type {ProjectAsset} from "../core";
import type {Snapshot,RevisionEdit,DesktopRequest} from "../app/contracts";

it("offers only applicable manual reference purposes, keeps per-slot adoption visible and explicitly selects distinguishable references",async()=>{
 const base={entityId:"actor",outlineId:"o",scriptRevision:"r"},a={id:"a",kind:"image",name:"same.png",sha256:"a".repeat(64)},b={id:"b",kind:"image",name:"same.png",sha256:"b".repeat(64)};
 const primary={...base,id:"primary",assetId:"a",role:"primary"},face={...base,id:"face",assetId:"b",role:"face"},body={...base,id:"body",assetId:"a",role:"full-body"},unused={...base,id:"unused",assetId:"b",role:"full-body"},rain={...base,id:"rain",assetId:"a",role:"face",variantId:"rain-ver"};
 const legacy={...base,id:"legacy",assetId:"a",role:"historical-custom"};
 const whiteActor={...base,id:"white-actor-ref",entityId:"white-actor",assetId:"a",role:"primary"},whiteProp={...base,id:"white-prop-ref",entityId:"white-prop",assetId:"a",role:"primary"};
 const candidates=[primary,face,body,unused,rain,legacy,whiteActor,whiteProp],adoptions=[primary,face,body,rain,legacy,whiteActor,whiteProp].map(c=>({entityId:c.entityId,role:c.role,candidateId:c.id,variantId:"variantId" in c?c.variantId:undefined}));
 const film={scriptRevision:"r",outline:{id:"o",scriptRevision:"r",entities:[{id:"actor",kind:"character",name:"甲"},{id:"loc",kind:"location",name:"室内"},{id:"prop",kind:"prop",name:"钥匙"},{id:"white-actor",kind:"character",name:"小白"},{id:"white-prop",kind:"prop",name:"小白"}]},
  adoptedProposalId:"p",proposals:[{id:"p",outlineId:"o",scriptRevision:"r",shots:[{id:"shot",referenceEntityIds:["actor","white-actor","white-prop"]}]}],variants:[{...base,id:"rain-ver",name:"雨夜"}],candidates,adoptions};
 const snapshot={project:{id:"test"},revision:3,film,assets:[a,b]} as unknown as Snapshot;
 const at={projectId:"test",revision:3},bodyLabel="全身 · same.png (aaaaaaaaaaaa)",faceLabel="甲 · 母资产 · 正脸 · same.png (bbbbbbbbbbbb)",rainLabel="甲 · 版本 雨夜 · 正脸 · same.png (aaaaaaaaaaaa)";
 const whiteActorLabel="小白（角色） · 母资产 · 主要参考 · same.png (aaaaaaaaaaaa)",whitePropLabel="小白（道具） · 母资产 · 主要参考 · same.png (aaaaaaaaaaaa)";
 const inspected=[face,rain,whiteActor,whiteProp].map((c,i)=>({...c,candidateId:c.id,entityName:i<2?"甲":"小白",inspectionDigest:`digest${i}`,status:"valid",sha256:i===0?b.sha256:a.sha256,issues:[]}));
 const request=vi.fn(async(req:DesktopRequest)=>{switch(req.kind){
  case "referenceInspect":return {kind:"referenceInspect",...at,inspections:inspected};
  case "referenceSheet":return {kind:"referenceSheet",...at,sheet:{path:"fixture",tiles:[{}],sha256:"a".repeat(64)},url:"data:image/png;base64,"};
  case "comfyChooseWorkflow":return {kind:"comfyWorkflow",workflow:{...at,ticket:"ticket",name:"fixture.json",sha256:"a".repeat(64),referenceNodes:["6"],outputNode:"12"}};
  case "comfyPrepare":return {kind:"comfyPrepared",review:{...at,requestId:"fixture",shotTitle:"shot",durationTick:480000,origin:"http://127.0.0.1:8188",workflowJson:"{}",workflowSha256:"a".repeat(64),bindings:[{nodeId:"6",role:"reference-image",name:whitePropLabel,sha256:a.sha256}]}};
  case "snapshot":return {kind:"project",snapshot};default:throw Error(`unexpected ${req.kind}`);
 }});
 const edit=vi.fn<(command:RevisionEdit,description:string)=>void>(),container=document.createElement("div");document.body.append(container);const root=createRoot(container);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);vi.stubGlobal("aivoraV4",{request});
 const select=(name:string)=>container.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`)!;
 const change=async(name:string,value:string)=>React.act(async()=>{const element=select(name);element.value=value;element.dispatchEvent(new Event("change",{bubbles:true}));});
 const button=(within:Element,label:string)=>Array.from(within.querySelectorAll("button")).find(b=>b.textContent===label)!;
 const row=(within:Element,label:string)=>Array.from(within.querySelectorAll(".candidate-row")).find(r=>r.querySelector("small")?.textContent===label)!;
 try{
  await React.act(async()=>root.render(React.createElement(React.Fragment,{},React.createElement(FilmAssets,{snapshot,busy:false,edit,importImages:()=>{}}),React.createElement(ReferenceQCPanel,{snapshot,busy:false}),React.createElement(ComfyShotPanel,{snapshot,shotId:"shot",busy:false,locked:false,onProject:()=>{}}))));
  const actor=select("甲 参考用途").closest("article")!;
  expect([...select("甲 参考用途").options].map(o=>o.value)).toEqual(["primary","face","full-body","side-view"]);
  expect([...select("室内 参考用途").options].map(o=>o.value)).toEqual(["primary","environment"]);expect([...select("钥匙 参考用途").options].map(o=>o.value)).toEqual(["primary","prop"]);
  expect(select("甲 参考用途").value).toBe("primary");expect([...select("甲 参考素材").options].map(o=>o.value)).toEqual(["","b"]);
  expect(button(row(actor,bodyLabel),"已采用参考").disabled).toBe(true);expect(button(row(actor,"historical-custom · same.png (aaaaaaaaaaaa)"),"已采用参考").disabled).toBe(true);
  expect(button(row(actor,"全身 · same.png (bbbbbbbbbbbb)"),"采用参考").disabled).toBe(false);
  await change("甲 参考用途","face");expect([...select("甲 参考素材").options].map(o=>o.value)).toEqual(["","a"]);
  expect([...select("甲 参考素材").options].at(-1)?.textContent).toContain("aaaaaaaaaaaa");expect(button(row(actor,bodyLabel),"已采用参考").disabled).toBe(true);
  await change("甲 参考版本","rain-ver");expect([...select("甲 参考素材").options].map(o=>o.value)).toEqual(["","b"]);expect(edit).not.toHaveBeenCalled();
  expect(row(actor,bodyLabel)).toBeUndefined();expect(button(row(actor,"正脸 · same.png (aaaaaaaaaaaa)"),"已采用参考").disabled).toBe(true);
  await change("甲 参考用途","side-view");await change("甲 参考素材","b");await React.act(async()=>button(actor,"添加参考候选").click());
  expect(edit).toHaveBeenLastCalledWith({type:"addAssetCandidate",entityId:"actor",assetId:"b",variantId:"rain-ver",role:"side-view"},"添加参考候选");
  await change("甲 参考版本","");await React.act(async()=>button(row(actor,"全身 · same.png (bbbbbbbbbbbb)"),"采用参考").click());expect(edit).toHaveBeenLastCalledWith({type:"adoptAssetCandidate",candidateId:"unused"},"采用参考");
  await React.act(async()=>button(container,"检查当前已采用参考").click());
  const qc=container.querySelector('[data-testid="reference-qc-results"]')!;expect(qc.textContent).toContain(faceLabel);expect(qc.textContent).toContain(rainLabel);
  expect(qc.textContent).toContain(whiteActorLabel);expect(qc.textContent).toContain(whitePropLabel);
  const checkbox=(label:string)=>Array.from(qc.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).find(e=>e.getAttribute("aria-label")===`选择 ${label} 参考检查`)!;
  for(const label of [faceLabel,rainLabel,whiteActorLabel])await React.act(async()=>checkbox(label).click());expect(checkbox(whitePropLabel).checked).toBe(true);
  await React.act(async()=>button(qc,"导出所选有效参考接触表").click());
  expect(request).toHaveBeenLastCalledWith({kind:"referenceSheet",...at,inspectionDigests:["digest3"],requireTransparency:false});
  await React.act(async()=>button(container,"选择 API 工作流 JSON").click());const slot=select("参考图节点 6");expect([...slot.options].map(o=>o.textContent)).toEqual(expect.arrayContaining([faceLabel,rainLabel,whiteActorLabel,whitePropLabel]));expect([...slot.options].some(o=>o.value==="unused")).toBe(false);
  expect([...slot.options].find(o=>o.textContent===whitePropLabel)?.value).toBe("white-prop-ref");
  expect([...slot.options].find(o=>o.textContent===whiteActorLabel)?.value).toBe("white-actor-ref");
  expect(button(container,"审查请求及本机节点").disabled).toBe(true);await change("参考图节点 6","white-prop-ref");await React.act(async()=>button(container,"审查请求及本机节点").click());
  expect(request).toHaveBeenCalledWith({kind:"comfyPrepare",...at,ticket:"ticket",origin:"http://127.0.0.1:8188",shotId:"shot",referenceSlots:[{nodeId:"6",candidateId:"white-prop-ref"}]});
  expect(container.textContent).toContain(whitePropLabel);expect(request.mock.calls.some(([req])=>req.kind==="comfyDispatch")).toBe(false);
 }finally{await React.act(async()=>root.unmount());container.remove();vi.unstubAllGlobals();}
});

it("disambiguates historical same-kind entity names by stable ID, including colliding short prefixes; unique names stay short",()=>{
 const entities=[{id:"abcdefgh-one",kind:"character",name:"同名"},{id:"abcdefgh-two",kind:"character",name:"同名"},{id:"xyz12345-long",kind:"character",name:"同名"},{id:"prop",kind:"prop",name:"同名"},{id:"solo",kind:"character",name:"唯一"}];
 const film={outline:{entities},variants:[]} as unknown as FilmState,assets=[{id:"a",kind:"image",name:"one.png",sha256:"a".repeat(64)}] as ProjectAsset[];
 expect(entities.map(e=>referenceLabel(film,assets,{entityId:e.id,assetId:"a",role:"primary"}))).toEqual([
  "同名（角色 abcdefgh-one） · 母资产 · 主要参考 · one.png","同名（角色 abcdefgh-two） · 母资产 · 主要参考 · one.png",
  "同名（角色 xyz12345） · 母资产 · 主要参考 · one.png","同名（道具） · 母资产 · 主要参考 · one.png","唯一 · 母资产 · 主要参考 · one.png",
 ]);
});
