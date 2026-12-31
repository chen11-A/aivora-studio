import {isAbsolute,basename} from "node:path";
import {canonicalJson} from "../core/json";
import {DispatchLedger,type ModelCapability,type PreparedRequest} from "../providers";
import {assertOperatorScope,operatorEvidence,OPERATOR_TIMEOUT_MS,verifyOperatorStatement,type OperatorChallenge,type OperatorTrust} from "../providers/operator-promo";
import type {Snapshot,WorkerResponse} from "./contracts";
import type {ExtraWorkerRequest} from "./extra-contracts";
import type {WorkerExtras} from "./worker-extras";
import type {OutlineAuthority} from "../production/outline-session";
import {loadOperatorTrust} from "./operator-trust";
export type OperatorSeed={sessionId:string;projectId:string;revision:number;trust:OperatorTrust;capability:ModelCapability;credential:string;ledgerPath:string};
export type OperatorWorkerRequest=
 | {kind:"operatorSeed";seed:OperatorSeed}
 | {kind:"operatorDispatch";challenge:OperatorChallenge;signed:unknown}
 | {kind:"operatorInvalidate"};

/** Main-only channel; a second independent verification against the fixed
 * administrator trust root. No capability/secret/token from public RPC. */
export class OperatorWorkerAuthority implements OutlineAuthority{
 private seed?:OperatorSeed;
 private attempted=false;
 private begun=false;
 private running?:{ledger:DispatchLedger;controller:AbortController;challenge:OperatorChallenge;signed:unknown;consumed:boolean};
 constructor(private readonly trust=loadOperatorTrust,private readonly transport:typeof fetch=fetch,readonly now=Date.now){}
 install(seed:OperatorSeed){
  if(this.begun||this.attempted)throw Error("独立操作员会话只允许启动一次。");
  this.begun=true;
  const root=this.trust();
  if(canonicalJson(root)!==canonicalJson(seed.trust)||!seed.credential.trim()||seed.capability.task!=="director"||
     seed.capability.status!=="verified"||seed.capability.expiresAt<=this.now()||!isAbsolute(seed.ledgerPath)||
     basename(seed.ledgerPath)!=="provider-dispatch.v1.sqlite")throw Error("独立操作员后台范围未核实。");
  assertOperatorScope(root,seed.capability.scope);
  this.seed=seed;
 }
 currentCapability(){
  const seed=this.seed;
  if(!seed||seed.capability.expiresAt<=this.now()||(this.attempted&&!this.running))return null;
  try{return canonicalJson(this.trust())===canonicalJson(seed.trust)?seed.capability:null;}catch{return null;}
 }
 invalidate(){this.seed=undefined;this.running?.controller.abort();}
 async run<T>(challenge:OperatorChallenge,signed:unknown,dispatch:()=>Promise<T>):Promise<T>{
  const seed=this.seed;
  if(this.attempted||!seed)throw Error("没有当前单次独立操作员会话。");
  this.attempted=true;
  try{
   if(challenge.sessionId!==seed.sessionId||challenge.projectId!==seed.projectId||challenge.revision!==seed.revision||
      canonicalJson(challenge.scope)!==canonicalJson(seed.capability.scope)||canonicalJson(this.trust())!==canonicalJson(seed.trust)||
      seed.capability.expiresAt<=this.now())throw Error("独立操作员会话或账户依据已变化。");
   const verified=verifyOperatorStatement(seed.trust,challenge,signed,this.now());
   const ledger=new DispatchLedger(seed.ledgerPath);
   this.running={ledger,controller:new AbortController(),challenge,signed:verified,consumed:false};
   try{return await dispatch();}finally{ledger.close();}
  }finally{this.invalidate();this.running=undefined;}
 }
 dependencies(request:PreparedRequest,preparationId:string){
  const seed=this.seed,run=this.running;
  if(!seed||!run||run.consumed||run.controller.signal.aborted)return null;
  run.consumed=true;
  const proof=operatorEvidence(seed.trust,run.challenge,run.signed,request,preparationId,this.now());
  return {ledger:run.ledger,currentCapability:()=>this.currentCapability(),
   approval:{requestId:request.id,maxMicrosUsd:proof.boundMicrosUsd,expiresAt:proof.expiresAt},
   verifyOperatorPromoOnly:(r:PreparedRequest)=>this.seed===seed&&r.id===request.id?proof:null,
   resolveCredential:(scope:PreparedRequest["scope"])=>this.seed===seed&&canonicalJson(scope)===canonicalJson(seed.capability.scope)?seed.credential:null,
   transport:(url:string,init:RequestInit)=>this.transport(url,{...init,redirect:"error"}),
   signal:run.controller.signal,timeoutMs:OPERATOR_TIMEOUT_MS,now:this.now};
 }
}

/** This function is reachable only via the main-to-worker private envelope. */
export async function runOperatorRequest(internal:OperatorWorkerRequest,authority:OperatorWorkerAuthority,extras:WorkerExtras,
 snapshotAt:(projectId:string,revision:number)=>Snapshot,runExtra:(request:ExtraWorkerRequest)=>Promise<WorkerResponse>):Promise<WorkerResponse>{
 if(internal.kind==="operatorInvalidate"){authority.invalidate();extras.setDirectorAuthority(undefined);return {kind:"cancelled"};}
 if(internal.kind==="operatorSeed"){snapshotAt(internal.seed.projectId,internal.seed.revision);authority.install(internal.seed);extras.setDirectorAuthority(authority);return {kind:"cancelled"};}
 const c=internal.challenge;snapshotAt(c.projectId,c.revision);
 try{return await authority.run(c,internal.signed,()=>runExtra({kind:"dispatchDirectorCandidate",projectId:c.projectId,revision:c.revision,requestId:c.requestId,preparationId:c.preparationId}));}
 finally{extras.setDirectorAuthority(undefined);}
}
