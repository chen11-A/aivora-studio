// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {execFileSync} from "node:child_process";
import {mkdirSync,mkdtempSync,rmSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {randomUUID} from "node:crypto";
import {createProject,type ProjectCommand} from "../core";
import {importMedia} from "../media";
import {proposeDirector} from "../director";
import {DispatchLedger,type ModelCapability} from "../providers";
import type {TimelineDocument} from "../timeline";
import type {DesktopRequest,DesktopResponse,Snapshot,RevisionEdit} from "../app/contracts";
import {WorkerExtras,isExtraRequest} from "../app/worker-extras";
import {DirectorPanel} from "./DirectorPanel";

for(const mode of ["offline","single","bounded"])it(`existing DirectorPanel → actual WorkerExtras/SQLite (${mode})`,async()=>{
 const injected=mode!=="offline",bounded=mode==="bounded";
 const root=mkdtempSync(join(tmpdir(),"v4-rich-director-ui-")),directory=join(root,"project");
 const script="甲转身。\r\n走吧。",timeline:TimelineDocument={version:1,width:320,height:180,frameRate:{num:30,den:1},tracks:[]};
 const repo=createProject(directory,{title:"fixture",scriptText:script,timeline,episodes:[{id:"ep",title:"第一集"}]});
 const ledger=new DispatchLedger(join(root,"global.sqlite"));
 const tools={ffmpegPath:process.env.AIVORA_V4_FFMPEG??"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE??"ffprobe"};
 const edit=(command:ProjectCommand<TimelineDocument>)=>repo.execute({command,expectedRevision:repo.snapshot().revision,operationId:randomUUID()});
 const revision=repo.snapshot().film.scriptRevision;
 edit({type:"setFilmOutline",outline:{id:"o",scriptRevision:revision,entities:[{id:"a",kind:"character",name:"甲"}],scenes:[{id:"s",episodeId:"ep",title:"门边"}],
  beats:[{id:"action",sceneId:"s",kind:"action",text:"甲转身。",sourceStart:0,sourceEnd:4,characterIds:["a"]},
   {id:"line",sceneId:"s",kind:"dialogue",text:"走吧。",sourceStart:6,sourceEnd:script.length,speakerId:"a"}]}});
 const local=proposeDirector(repo.snapshot().film.outline!,{id:"local-plan",frameRate:timeline.frameRate});
 edit({type:"addDirectorProposal",proposal:local});edit({type:"adoptDirectorProposal",proposalId:local.id});
 edit({type:"addFilmVariant",variant:{id:"night",entityId:"a",name:"雨夜服装",scriptRevision:revision,outlineId:"o"}});
 const refs=[{id:"mother",color:"red"},{id:"night-side",color:"blue",variantId:"night"},{id:"later-side",color:"green",variantId:"night"}];
 for(const ref of refs){
  const dir=join(root,ref.id);mkdirSync(dir);const picture=join(dir,"reference.png");
  execFileSync(tools.ffmpegPath,["-v","error","-f","lavfi","-i","color="+ref.color+":s=100x100","-frames:v","1","-threads","1",picture]);
  const {id,kind,name,relativePath,sha256,byteLength,durationTick}=await importMedia(picture,directory,tools);
  edit({type:"addAsset",asset:{id,kind,name,relativePath,sha256,byteLength,durationTick}});
  edit({type:"addAssetCandidate",candidate:{id:ref.id,entityId:"a",assetId:id,role:ref.variantId?"side":"primary",variantId:ref.variantId,scriptRevision:revision,outlineId:"o"}});
  if(ref.id!=="later-side")edit({type:"adoptAssetCandidate",candidateId:ref.id});
 }
 const before=repo.snapshot();
 const cap:ModelCapability={scope:{provider:"google",accountId:"fixture",credentialRevision:"1",billingScope:"fixture-grant",remoteProjectId:"fixture",
  model:"fixture",modelVersion:"fixture",apiVersion:"v1beta"},task:"director",sourceUrl:"https://example.test/fixture",checkedAt:0,expiresAt:3000,status:"verified"};
 const transport=vi.fn(async(_url:string,init:RequestInit)=>{
  const prompt=JSON.parse(String(init.body)).contents[0].parts[0].text;
  const p=JSON.parse(prompt.split("\n").at(-1));
  const value={requestId:p.requestId,scriptRevision:p.scriptRevision,outlineId:p.outlineId,planId:p.planId,
   shots:[{id:"one",sceneId:"s",title:"门边视角",beatIds:["action","line"],durationTick:960000,lines:[{beatId:"line",speakerId:"a",text:"走吧。"}],
    referenceEntityIds:["a"],referenceCandidateIds:["night-side"]}],
   proposedExpansions:[{beatId:"action",kind:"camera",description:"机位建议，保留原事件"}]};
  if(bounded){
   const beat=p.outline.beats[0];value.shots[0]!.beatIds=[beat.id];
   value.shots[0]!.lines=beat.kind==="dialogue"?[{beatId:beat.id,speakerId:beat.speakerId,text:beat.text}]:[];
   value.proposedExpansions[0]!.beatId=beat.id;
  }
  return Response.json({responseId:"fixture-response",modelVersion:"fixture",candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify(value)}]}}]});
 });
 const secret=vi.fn(()=> "fixture-secret");
 let approvedLease:string|undefined;
 const extras=new WorkerExtras(injected?{currentCapability:()=>cap,now:()=>1000,
  ...(bounded?{directorRecovery:{localBounds:{maxBeats:1,maxInputBytes:65536,maxReplyBytes:32768},
   ledger:()=>ledger,verifyBounds:()=>true,confirmNotAccepted:()=>false}}:{}),dependencies:(request,lease)=>({
  ledger,currentCapability:()=>cap,approval:lease===approvedLease?{requestId:request.id,maxMicrosUsd:10,expiresAt:2000}:null,
  verifyCreditOnly:()=>({requestId:request.id,billingScope:cap.scope.billingScope,proofId:"fixture-"+request.id,funding:"provider-enforced-credits-only",
   availableMicrosUsd:100,boundMicrosUsd:10,expiresAt:2000}),resolveCredential:secret,transport,timeoutMs:1000,now:()=>1000,
 })}:undefined);
 const rpc=vi.fn(async(request:DesktopRequest):Promise<DesktopResponse>=>{
  if(!isExtraRequest(request))throw Error("fixture unexpected command");
  const result=await extras.execute(request,{repo,directory,snapshot:repo.snapshot(),tools});
  if(result.kind==="directorRequestPreview"){approvedLease=result.prepared?.preparationId;return result;}
  if(result.kind==="project")return result;
  throw Error("fixture unexpected result");
 });
 const previous=window.aivoraV4;window.aivoraV4={request:rpc};
 const host=document.createElement("div");document.body.append(host);const render=createRoot(host);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const onProject=vi.fn(),confirm=vi.fn((command:RevisionEdit)=>{
  if(command.type!=="adoptDirectorProposal")throw Error("fixture only actual existing adoption command");
  edit(command);
 });
 const show=(snapshot:Snapshot)=>React.act(async()=>render.render(React.createElement(DirectorPanel,{snapshot,busy:false,onProject,
  edit:confirm,rendering:"",renderAnimatic:vi.fn(),importGuideAudio:vi.fn(),cancel:vi.fn(),onEditing:vi.fn()})));
 const button=(name:string)=>Array.from(host.querySelectorAll("button")).find(b=>b.textContent===name);
 const click=async(name:string)=>{const b=button(name);expect(b?.disabled).toBe(false);await React.act(async()=>{b!.click();await rpc.mock.results.at(-1)?.value;});};
 try{
  await show(before);await click("编译当前导演请求");
  expect(repo.snapshot()).toEqual(before);expect(transport).not.toHaveBeenCalled();expect(secret).not.toHaveBeenCalled();
  if(!injected){
   expect(host.textContent).toContain("不可派发");expect(button("核对本次授权并生成导演候选")).toBeUndefined();return;
  }
  if(bounded)expect(host.querySelector("[data-testid=director-unit-progress]")?.textContent).toContain("0/2");
  await click("核对本次授权并生成导演候选");
  if(bounded){
   expect(host.querySelector("[data-testid=director-unit-progress]")?.textContent).toContain("1/2");expect(repo.snapshot()).toEqual(before);
   expect(onProject).not.toHaveBeenCalled();expect(button("核对本次授权并生成导演候选")).toBeUndefined();
   await click("编译当前导演请求");await click("核对本次授权并生成导演候选");
  }
  expect(rpc.mock.calls.at(-1)?.[0]).toMatchObject({kind:"dispatchDirectorCandidate",preparationId:approvedLease});
  expect(transport).toHaveBeenCalledTimes(bounded?2:1);expect(onProject).toHaveBeenCalledTimes(1);expect(confirm).not.toHaveBeenCalled();
  const planned=repo.snapshot(),candidate=planned.film.proposals.at(-1)!;
  expect(planned.film.adoptedProposalId).toBe(local.id);expect(planned.timeline).toEqual(before.timeline);
  await show(planned);
  const chosen=host.querySelector("[data-testid=director-shot-planned-references]")!;
  expect(chosen.textContent).toContain("雨夜服装 · side · reference.png");expect(chosen.textContent).not.toContain("母资产");
  expect(host.textContent).toContain("机位建议，保留原事件");expect(host.textContent).toContain("不证明参考图上传");
  expect(button("采用导演计划")?.disabled).toBe(false);
  edit({type:"adoptAssetCandidate",candidateId:"later-side"});await show(repo.snapshot());
  expect(host.textContent).toContain("计划选中的参考版本已变化");expect(button("采用导演计划")?.disabled).toBe(true);
  expect(repo.snapshot().film.adoptedProposalId).toBe(local.id);
  repo.undo(repo.snapshot().revision,"restore-ref");await show(repo.snapshot());
  await click("采用导演计划");
  expect(confirm).toHaveBeenCalledExactlyOnceWith({type:"adoptDirectorProposal",proposalId:candidate.id},"采用导演计划");
  expect(repo.snapshot().film.adoptedProposalId).toBe(candidate.id);
  await show(repo.snapshot());expect(button("当前计划已采用")?.disabled).toBe(true);
  expect(repo.snapshot().timeline).toEqual(before.timeline);
 }finally{
  await React.act(async()=>render.unmount());host.remove();window.aivoraV4=previous;vi.unstubAllGlobals();
  extras.reset();repo.close();ledger.close();rmSync(root,{recursive:true,force:true});
 }
},30000);
