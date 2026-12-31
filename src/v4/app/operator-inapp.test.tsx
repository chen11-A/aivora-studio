// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {generateKeyPairSync,randomUUID,sign,createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync,readFileSync,existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it,vi} from "vitest";
import {canonicalJson} from "../core/json";
import {DispatchLedger} from "../providers";
import {OperatorMain} from "./operator-main";
import type {OperatorTrust,OperatorChallenge,SignedOperatorStatement} from "../providers/operator-promo";
import type {OperatorWorkerRequest} from "./operator-worker";
import type {WorkerRequest,WorkerResponse,WorkerEnvelope,WorkerEvent,Snapshot,DesktopRequest,DesktopResponse,RevisionEdit} from "./contracts";
import {DirectorRequestPreview} from "../ui/StoryReview";
import {renderPcm} from "../media";
import {compileTimeline} from "../timeline";

const mocked=vi.hoisted(()=>({trust:undefined as OperatorTrust|undefined}));
vi.mock("./operator-trust",async importOriginal=>({...await importOriginal<typeof import("./operator-trust")>(),loadOperatorTrust:()=>{
 if(!mocked.trust)throw Error("no trusted operator");return mocked.trust;
}}));
type Envelope=WorkerEnvelope|{id:string;operator:OperatorWorkerRequest};
type Scenario="group-cuts"|"ok"|"wrong-response-tier"|"cancel-inflight"|"cancel-comm-loss"|"unsigned"|"bad-signature"|"wrong-org"|"expired"|"paid"|"low-balance"|"changed-key"|"stale"|"cancel"|"wrong-receipt"|"wrong-body"|"private-wrong-body"|"no-trust"|"default";
const secret="synthetic-test-not-a-real-credential";
const cutTools={ffmpegPath:process.env.AIVORA_V4_FFMPEG||"ffmpeg",ffprobePath:process.env.AIVORA_V4_FFPROBE||"ffprobe"};
const localFfmpeg=(args:string[])=>{
 const result=spawnSync(cutTools.ffmpegPath,["-nostdin","-v","error","-threads","1","-filter_threads","1",...args],{windowsHide:true,maxBuffer:8*1024*1024,timeout:60000});
 if(result.status!==0)throw result.error??Error(result.stderr.toString());return result.stdout;
};
async function fixture(scenario:Scenario){
 vi.resetModules();
 const dir=mkdtempSync(join(tmpdir(),"aivora-operator-")),ledgerPath=join(dir,"provider-dispatch.v1.sqlite");
 const pair=generateKeyPairSync("ed25519"),now=Date.now();
 const trust:OperatorTrust={version:1,operatorId:"synthetic-independent-operator",publicKeyPem:pair.publicKey.export({format:"pem",type:"spki"}).toString(),
  organizationId:"org-fixture",projectId:"proj_fixture",applicationSha256:"1".repeat(64),model:{id:"gpt-fixture-2026-04-01",version:"gpt-fixture-2026-04-01",fixedSnapshot:true,sourceUrl:"https://developers.openai.com/api/docs/models/gpt-fixture",
   checkedAt:now-100,expiresAt:now+3600000,contextTokens:100000,maximumOutputTokens:30000,inputMicrosPerMillion:1000000,outputMicrosPerMillion:5000000}};
 mocked.trust=scenario==="no-trust"?undefined:trust;
 let gets=0,posts=0;const seenHeaders:Headers[]=[];
 let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(yes=>{enter=yes;}),gate=new Promise<void>(yes=>{release=yes;});
 const transport=vi.fn(async(url:string|URL|Request,init?:RequestInit)=>{
  const path=String(url),headers=new Headers(init?.headers);seenHeaders.push(headers);
  expect(headers.get("authorization")).toBe("Bearer "+secret);expect(headers.get("openai-organization")).toBe(trust.organizationId);expect(headers.get("openai-project")).toBe(trust.projectId);
  expect(init?.redirect).toBe("error");
  if(path==="https://api.openai.com/v1/models"&&init?.method==="GET"){
   gets++;return Response.json({object:"list",data:[{id:trust.model.id,object:"model"}]},
    {headers:{"openai-organization":scenario==="wrong-org"?"org-different":trust.organizationId}});
  }
  if(path==="https://api.openai.com/v1/responses"&&init?.method==="POST"){
   posts++;enter();
   if(scenario==="cancel-inflight"||scenario==="cancel-comm-loss")await gate;
   const body=JSON.parse(String(init.body)),p=JSON.parse(body.input[0].content[0].text.split("\n").at(-1));
   expect(body.store).toBe(false);expect(body.service_tier).toBe("default");expect(body.input[0].content).toHaveLength(1);expect(body.model).toBe(trust.model.id);
   const value={requestId:p.requestId,scriptRevision:p.scriptRevision,outlineId:p.outlineId,planId:p.planId,
    shots:[{id:"candidate",sceneId:p.outline.scenes[0].id,title:"实际结构化候选",beatIds:p.outline.beats.map((b:{id:string})=>b.id),
      durationTick:1440000,lines:[],referenceEntityIds:[],referenceCandidateIds:[]}],proposedExpansions:[]};
   return Response.json({id:"synthetic-exact-response",model:trust.model.version,service_tier:scenario==="wrong-response-tier"?"priority":"default",status:"completed",output:[{type:"message",role:"assistant",status:"completed",content:[{type:"output_text",text:JSON.stringify(value)}]}]},
    {headers:{"openai-organization":trust.organizationId,"x-request-id":"synthetic-http-receipt"}});
  }
  throw Error("unexpected synthetic endpoint");
 }) as typeof fetch;
 vi.stubGlobal("fetch",transport);
 let listener!:(event:{data:Envelope})=>void;
 const pending=new Map<string,{resolve(value:WorkerResponse):void;reject(e:Error):void}>();
 const saved=Object.getOwnPropertyDescriptor(process,"parentPort");
 Object.defineProperty(process,"parentPort",{configurable:true,value:{on:(_e:string,fn:typeof listener)=>listener=fn,postMessage:(r:WorkerEvent)=>{
  if("ready"in r)return;const p=pending.get(r.id);pending.delete(r.id);if(r.ok)p?.resolve(r.response);else p?.reject(Error(r.error));
 }}});
 try{await import("./worker");}finally{if(saved)Object.defineProperty(process,"parentPort",saved);else Reflect.deleteProperty(process,"parentPort");}
 let latest!:Snapshot;
 const message=(data:Omit<WorkerEnvelope,"id">|{operator:OperatorWorkerRequest})=>new Promise<WorkerResponse>((resolve,reject)=>{
  const id=randomUUID();pending.set(id,{resolve:r=>{if(r.kind==="project")latest=r.snapshot;resolve(r);},reject});listener({data:{id,...data} as Envelope});
 });
 const send=(request:WorkerRequest)=>message({request}),internal=(operator:OperatorWorkerRequest)=>message({operator});
 const init=await send({kind:"new",directory:join(dir,"project"),title:"operator fixture",fixture:false,size:"360"});
 if(init.kind!=="project")throw Error("unexpected project");
 const at=()=>({projectId:latest.project.id,revision:latest.revision});
 const edit=(edit:RevisionEdit)=>send({kind:"edit",...at(),edit,operationId:randomUUID()});
 await edit({type:"editScript",scriptText:"她走。她停。"});
 const episodeId=latest.production.activeEpisodeId!,scriptRevision=latest.film.scriptRevision;
 await edit({type:"setFilmOutline",outline:{id:"outline",scriptRevision,scenes:[{id:"scene",episodeId,title:"房间"}],entities:scenario==="group-cuts"?[{id:"actor",kind:"character",name:"她"}]:[],
  beats:[{id:"b1",sceneId:"scene",kind:"action",text:"她走。",sourceStart:0,sourceEnd:3,...(scenario==="group-cuts"?{characterIds:["actor"]}:{})},{id:"b2",sceneId:"scene",kind:"action",text:"她停。",sourceStart:3,sourceEnd:6}]}});
 await edit({type:"proposeDirector"});
 await edit({type:"adoptDirectorProposal",proposalId:latest.film.proposals[0]!.id});
 if(scenario==="group-cuts"){
  const shots=latest.film.proposals[0]!.shots;expect(shots).toHaveLength(2);
  const source=join(dir,"group-motion.mp4"),audio=join(dir,"marker.wav");
  // Diagnostic motion and non-musical PCM only. No provider-created media.
  localFfmpeg(["-f","lavfi","-i","testsrc2=s=160x90:r=30:d=1","-f","lavfi","-i","testsrc=s=160x90:r=30:d=1","-filter_complex_threads","1","-filter_complex","[0:v]format=yuv420p[a];[1:v]format=yuv420p[b];[a][b]concat=n=2:v=1:a=0","-c:v","libx264","-threads","1","-pix_fmt","yuv420p",source]);
  localFfmpeg(["-f","lavfi","-i","aevalsrc=if(lt(n\\,24000)\\,0.125\\,-0.125):s=48000:d=2","-c:a","pcm_s16le",audio]);
  await send({kind:"import",...at(),paths:[source]});
  const video=latest.assets.find(a=>a.kind==="video")!;
  await edit({type:"addShotTake",shotId:shots[0]!.id,assetId:video.id});
  await edit({type:"adoptShotTake",takeId:latest.production.takes.at(-1)!.id});
  // This synthetic picture has no native audio: explicitly mute it before independent mixing.
  await edit({type:"setVideoAudio",clipId:latest.timeline.tracks.find(t=>t.kind==="video")!.clips[0]!.id,audio:{participation:"mute"}});
  await edit({type:"setShotLock",shotId:shots[0]!.id,locked:true});
  await send({kind:"import",...at(),paths:[audio],mediaKind:"audio"});
  await edit({type:"addAudio",assetId:latest.assets.find(a=>a.kind==="audio")!.id,timelineStartTick:0,audioRole:"ambience",gain:1});
 }
 let localCredential={accountId:"fixture-account",credentialRevision:"fixture-revision",secret};
 let issued:SignedOperatorStatement|undefined,challenge:OperatorChallenge|undefined;
 function signFor(c:OperatorChallenge){
  const t=Date.now();
  const statement={challenge:c,operatorId:trust.operatorId,checkedAt:t,expiresAt:t+60000,source:"official-openai-platform-human-review",billingOverviewUrl:"https://platform.openai.com/settings/organization/billing/overview",creditGrantsUrl:"https://platform.openai.com/settings/organization/billing/credit-grants",projectKeysUrl:"https://platform.openai.com/api-keys",
   grantBalanceMicrosUsd:25000000,grantExpiresAt:t+86400000,keyExpiresAt:t+86400000,keyTrackingId:"key_fixture",projectCredentialVerified:true,
   purchasedCreditsMicrosUsd:0,walletMicrosUsd:0,paidPlan:false,paymentMethod:false,autoRecharge:false,outstandingDebt:false,
   otherConcurrentRequests:false,exclusiveBillingWindow:true};
  if(scenario==="expired")statement.expiresAt=t-1;
  if(scenario==="paid")statement.purchasedCreditsMicrosUsd=100;
  if(scenario==="low-balance")statement.grantBalanceMicrosUsd=1;
  return {statement,signature:sign(null,Buffer.from(canonicalJson(statement)),pair.privateKey).toString("base64")} as SignedOperatorStatement;
 }
 const main=new OperatorMain({enabled:scenario!=="default",trust:()=>{if(!mocked.trust)throw Error("no trusted operator");return trust;},
  credential:async()=>localCredential,current:at,ledgerPath,send,internal:req=>scenario==="cancel-comm-loss"&&req.kind==="operatorInvalidate"&&posts>0?Promise.reject(Error("synthetic control channel failure")):internal(req),
  confirmRead:async()=>true,confirmDispatch:async()=>true,transport,
  readSigned:async c=>{challenge=c;
   if(scenario==="unsigned")return;
   if(scenario==="changed-key")localCredential={...localCredential,credentialRevision:"changed"};
   if(scenario==="stale")await edit({type:"renameProject",title:"changed"});
   if(scenario==="cancel"){
    const cancel={kind:"cancelDirectorCandidate" as const,projectId:c.projectId,revision:c.revision,requestId:c.requestId,preparationId:c.preparationId};
    await expect(main.cancel({...cancel,preparationId:randomUUID()})).rejects.toThrow();
    expect(await main.cancel(cancel)).toEqual({kind:"cancelled"});
   }
   const signed=signFor(c);if(scenario==="bad-signature")signed.signature=Buffer.alloc(64).toString("base64");
   if(scenario==="wrong-body"){
    // Independent malicious substitution even signed by this fixture key:
    // main must reject because it is not its genuine Worker challenge.
    return signFor({...c,bodySha256:"0".repeat(64)});
   }
   if(scenario==="private-wrong-body"){
    const wrong={...c,bodySha256:"0".repeat(64)};
    await expect(internal({kind:"operatorDispatch",challenge:wrong,signed:signFor(wrong)})).rejects.toThrow();
   }
   issued=signed;return issued;
  }});
 return {dir,ledgerPath,trust,main,send,internal,at,get snap(){return latest;},get gets(){return gets;},get posts(){return posts;},
  get signed(){return issued;},get challenge(){return challenge;},entered,release,
  async cleanup(){release();main.invalidate();await send({kind:"close"}).catch(()=>{});vi.unstubAllGlobals();mocked.trust=undefined;rmSync(dir,{force:true,recursive:true});}};
}

it("actual main operator policy + private Worker + SQLite + React director UI: one synthetic exact POST, never adopt",async()=>{
 const f=await fixture("ok"),before=f.snap,host=document.createElement("div");document.body.append(host);const root=createRoot(host);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const inFlight=new Set<Promise<unknown>>();let changed:Snapshot|undefined;
 window.aivoraV4={request:(q:DesktopRequest)=>{
  const p=(q.kind==="previewDirectorRequest"?f.main.preview(q):q.kind==="dispatchDirectorCandidate"?f.main.dispatch(q):Promise.reject(Error("unexpected public request"))) as Promise<DesktopResponse>;
  inFlight.add(p);void p.then(()=>inFlight.delete(p),()=>inFlight.delete(p));return p;
 }};
 async function click(name:string){
  const button=Array.from(host.querySelectorAll("button")).find(b=>b.textContent===name)!;expect(button?.disabled).toBe(false);
  await React.act(async()=>{button.click();do{await Promise.allSettled([...inFlight]);await Promise.resolve();}while(inFlight.size);});
 }
 try{
  await React.act(async()=>root.render(<DirectorRequestPreview snapshot={before} busy={false} onProject={r=>{changed=r.snapshot;}}/>));
  await click("编译当前导演请求");expect(f.gets).toBe(1);expect(f.posts).toBe(0);
  await click("核对本次授权并生成导演候选");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(f.posts).toBe(1);expect(changed?.film.adoptedProposalId).toBe(before.film.adoptedProposalId);expect(changed?.film.proposals).toHaveLength(2);
  expect(changed?.timeline).toEqual(before.timeline);expect(changed?.film.proposals.at(-1)?.review?.preparedRequestId).toBe(f.challenge?.requestId);
  const ledger=new DispatchLedger(f.ledgerPath);try{const row=ledger.find(f.challenge!.requestId)!;
   expect(row).toMatchObject({state:"candidate",funding_kind:"operator-verified-openai-promo-only",response_id:"synthetic-exact-response"});
   expect(JSON.parse(row.operator_attestation_json!)).toEqual(f.signed);expect(row.operator_attestation_json).not.toContain(secret);
  }finally{ledger.close();}
  const c=f.challenge!;await expect(f.main.dispatch({kind:"dispatchDirectorCandidate",projectId:c.projectId,revision:c.revision,requestId:c.requestId,preparationId:c.preparationId})).rejects.toThrow();
  await expect(f.internal({kind:"operatorDispatch",challenge:c,signed:f.signed})).rejects.toThrow();expect(f.posts).toBe(1);
  console.log(JSON.stringify({actualMainController:true,actualPrivateWorker:true,actualReact:true,actualSqlite:true,syntheticPost:1,operatorHumanNotProvider:true,oldAdoptionAndTimelinePreserved:true,replayDenied:true,realProviderCalls:0}));
 }finally{await React.act(async()=>root.unmount());host.remove();await f.cleanup();}
},30000);
it.each(["unsigned","bad-signature","wrong-org","expired","paid","low-balance","changed-key","stale","cancel","wrong-body","private-wrong-body","no-trust","default"] as Scenario[])("operator negative %s: zero model POST",async scenario=>{
 const f=await fixture(scenario);try{
  const start=f.snap;
  if(scenario==="default")await expect(f.send({kind:"operatorSeed",seed:{}} as unknown as WorkerRequest)).rejects.toThrow();
  if(scenario==="wrong-org"||scenario==="no-trust")await expect(f.main.preview({kind:"previewDirectorRequest",...f.at()})).rejects.toThrow();
  else{
   const r=await f.main.preview({kind:"previewDirectorRequest",...f.at()});if(r.kind!=="directorRequestPreview")throw Error("preview");
   if(scenario==="default"){expect(r.prepared).toBeUndefined();await expect(f.main.dispatch({kind:"dispatchDirectorCandidate",...f.at(),requestId:r.request.requestId,preparationId:"fake"})).rejects.toThrow();}
   else{expect(r.prepared).toBeTruthy();const input={kind:"dispatchDirectorCandidate" as const,...f.at(),requestId:r.prepared!.requestId,preparationId:r.prepared!.preparationId};
    if(scenario==="unsigned")expect(await f.main.dispatch(input)).toMatchObject({kind:"cancelled"});else await expect(f.main.dispatch(input)).rejects.toThrow();}
  }
  expect(f.posts).toBe(0);expect(f.snap.film.proposals).toEqual(start.film.proposals);expect(f.snap.timeline).toEqual(start.timeline);
  if(scenario==="default"||scenario==="no-trust")expect(f.gets).toBe(0);
 }finally{await f.cleanup();}
},30000);

it("operator actual response serving tier mismatch remains uncertain, never writes or retries",async()=>{
 const f=await fixture("wrong-response-tier");
 try{
  const before=f.snap,r=await f.main.preview({kind:"previewDirectorRequest",...f.at()});
  if(r.kind!=="directorRequestPreview"||!r.prepared)throw Error("no exact prepared request");
  await expect(f.main.dispatch({kind:"dispatchDirectorCandidate",...f.at(),requestId:r.prepared.requestId,preparationId:r.prepared.preparationId})).rejects.toThrow("标准服务档位");
  expect(f.posts).toBe(1);expect(f.snap).toEqual(before);
  const ledger=new DispatchLedger(f.ledgerPath);try{expect(ledger.find(r.prepared.requestId)?.state).toBe("uncertain");}finally{ledger.close();}
 }finally{await f.cleanup();}
},30000);

it.each(["cancel-inflight","cancel-comm-loss"] as Scenario[])("actual started synthetic POST %s: distinguish local confirmed stop from unknown communication, no retry",async scenario=>{
 const f=await fixture(scenario);
 try{
  const before=f.snap,r=await f.main.preview({kind:"previewDirectorRequest",...f.at()});
  if(r.kind!=="directorRequestPreview"||!r.prepared)throw Error("no prepared director");
  const input={kind:"dispatchDirectorCandidate" as const,...f.at(),requestId:r.prepared.requestId,preparationId:r.prepared.preparationId};
  const running=f.main.dispatch(input);void running.catch(()=>{});
  await f.entered;expect(f.posts).toBe(1);
  const cancel={...input,kind:"cancelDirectorCandidate" as const};
  if(scenario==="cancel-inflight"){
   expect(await f.main.cancel(cancel)).toEqual({kind:"cancelled"});
   f.release();await expect(running).rejects.toThrow();
   expect(f.snap).toEqual(before);
  }else{
   await expect(f.main.cancel(cancel)).rejects.toThrow(/停止确认失败.*实际任务状态未知/);
   f.release();expect(await running).toMatchObject({kind:"project"});
   expect(f.snap.film.adoptedProposalId).toBe(before.film.adoptedProposalId);
   expect(f.snap.timeline).toEqual(before.timeline);
  }
  await expect(f.main.dispatch(input)).rejects.toThrow();expect(f.posts).toBe(1);
  const ledger=new DispatchLedger(f.ledgerPath);
  try{expect(ledger.find(input.requestId)?.state).toBe(scenario==="cancel-inflight"?"uncertain":"candidate");}finally{ledger.close();}
 }finally{await f.cleanup();}
},30000);


it("actual private operator lease and local read-only group cut jobs have independent cancellation domains",async()=>{
 const f=await fixture("group-cuts");
 try{
  const before=f.snap,asset=before.assets.find(a=>a.kind==="video")!,episodeId=before.production.activeEpisodeId!;
  const resolveMedia=(id:string)=>join(f.dir,"project",before.assets.find(a=>a.id===id)!.relativePath);
  const hash=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
  const sourceHashes=before.assets.map(a=>hash(readFileSync(resolveMedia(a.id))));
  const pcm=async(name:string)=>{
   const path=join(f.dir,name+".wav");
   await renderPcm(compileTimeline(before.timeline),resolveMedia,path,cutTools);
   return localFfmpeg(["-i",path,"-map","0:a:0","-c:a","pcm_f32le","-f","hash","-hash","sha256","-"]).toString().trim();
  };
  const oldPcm=await pcm("baseline");
  const preview=await f.main.preview({kind:"previewDirectorRequest",...f.at()});
  if(preview.kind!=="directorRequestPreview"||!preview.prepared)throw Error("missing synthetic operator lease");
  const dispatch={kind:"dispatchDirectorCandidate" as const,...f.at(),requestId:preview.prepared.requestId,preparationId:preview.prepared.preparationId};
  expect(f.gets).toBe(1);expect(f.posts).toBe(0);
  const cut=(requestId:string)=>({kind:"groupCuts" as const,...f.at(),episodeId,assetId:asset.id,requestId,outputPath:join(f.dir,requestId+".png")});
  const first=cut("cancelled-cut"),flight=f.send(first);void flight.catch(()=>{});
  expect(await f.send({kind:"releaseGroupCuts",...f.at(),requestId:first.requestId})).toEqual({kind:"cancelled"});
  await expect(flight).rejects.toThrow();expect(existsSync(first.outputPath)).toBe(false);
  // An ordinary public preview still returns the exact Worker-prepared lease:
  // cancelling local cut evidence must not revoke or rebuild operator authority.
  const unchanged=await f.send({kind:"previewDirectorRequest",...f.at()});
  if(unchanged.kind!=="directorRequestPreview")throw Error("operator preview lost");
  expect(unchanged.prepared).toEqual(preview.prepared);
  // A public worker dispatch without private attested execution still cannot spend.
  await expect(f.send(dispatch)).rejects.toThrow("缺少本次");
  expect(f.posts).toBe(0);
  // Reverse direction: actual private operator cancellation must not abort a new local decode.
  const second=cut("surviving-cut"),running=f.send(second);
  expect(await f.main.cancel({...dispatch,kind:"cancelDirectorCandidate"})).toEqual({kind:"cancelled"});
  const result=await running;
  if(result.kind!=="groupCuts")throw Error("cut work aborted by unrelated authority");
  expect(result.review.nativeFrameCount).toBe(60);expect(result.review.sourceSha256).toBe(asset.sha256);
  const closed=await f.send({kind:"previewDirectorRequest",...f.at()});
  if(closed.kind!=="directorRequestPreview")throw Error("ordinary preview");
  expect(closed.prepared).toBeUndefined();
  await expect(f.main.dispatch(dispatch)).rejects.toThrow();
  expect(f.gets).toBe(1);expect(f.posts).toBe(0);expect(f.snap).toEqual(before);
  expect(f.snap.production.takeSelections.some(s=>s.locked)).toBe(true);
  expect(await pcm("after")).toBe(oldPcm);
  expect(before.assets.map(a=>hash(readFileSync(resolveMedia(a.id))))).toEqual(sourceHashes);
  if(existsSync(f.ledgerPath)){const ledger=new DispatchLedger(f.ledgerPath);try{expect(ledger.find(dispatch.requestId)).toBeUndefined();}finally{ledger.close();}}
  console.log(JSON.stringify({operatorPrivateEnvelope:true,localCutCancelNoOperatorRevoke:true,exactPreparedLeaseRetained:true,publicUnauthorizedPost:0,privateOperatorCancelNoCutAbort:true,actualDecodedFrames:result.review.nativeFrameCount,projectLockPcmSourceUnchanged:true,syntheticGet:1,syntheticPost:0,realProviderCalls:0}));
 }finally{await f.cleanup();}
},60000);
