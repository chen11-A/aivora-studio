import type { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../core/json";
import { digest, isUntrustedPayment, requestId, validMoney, type FundingEvidence, type PreparedRequest } from "./contracts";

export type Work = {kind:"writer";round:1|2|3} | {kind:"video";shotId:string};
export type WorkContext = {
  work:Work;
  owns:(id:string)=>boolean;
  written:(id:string,response:string,round:number)=>boolean;
  // Only superseded second drafts and their linked, rejected reviews can
  // repeat a round number. They remain part of the full approved amount.
  retired?:(id:string,response:string,round:number,bodyHash:string)=>boolean;
  grantOnly:()=>boolean;
};
type Hold={stamp:string;heldMicrosUsd:number;count:number};
type Ticket={ctx:WorkContext;hold:Hold;request:PreparedRequest;expiresAt:number;amount:number};
const tickets=new WeakMap<FundingEvidence,Ticket>();
const sha=/^[a-f0-9]{64}$/;
function reject():never{throw Error("旧单归属、目标、写回记录或预占无法核实，禁止重复提交。");}

// Sign the entire unresolved set, including acknowledged but not settled charges.
// Never treat an acknowledgement as a refund or read old prompt/media payloads.
export function inspectIndependent(db:DatabaseSync,request:PreparedRequest,ctx:WorkContext,afterReserve=false):Hold {
  const {id,...prepared}=request;
  const {work}=ctx;
  const project=request.target.projectId;
  if(!project.trim()||requestId(prepared)!==id||!request.attemptId||ctx.grantOnly())reject();
  if(work.kind==="writer"){
    if(request.scope.provider!=="openai"||request.task!=="director"||![1,2,3].includes(work.round)||
      request.target.targetId!=="writer:"+work.round)reject();
  }else if(request.scope.provider!=="google"||request.task!=="video"||!work.shotId.trim()||
    request.target.targetId!==work.shotId+":"+request.attemptId)reject();
  const rows=openOrders(db,afterReserve?id:"");
  return inspectRows(request,ctx,rows);
}

export function openOrders(db:DatabaseSync,except=""){
  return db.prepare(`
    SELECT d.request_id,d.account_id,d.billing_scope,d.model,d.model_version,d.target_revision,
      d.bound_micros_usd,d.funding_kind,d.proof_id,d.paid_provider,d.state,d.response_id,d.validated_payload_sha256,
      o.project_id,o.task,o.scope_json,o.target_json,o.created_at,
      a.reviewed_at,c.context_json,w.body_sha,w.work_json,w.approved_stamp,
      v.interaction_id,v.stopped,v.remote_status,u.media_sha256,u.project_id AS received_project,u.task AS received_task,u.target_id,u.claimed_at
    FROM provider_dispatch d LEFT JOIN provider_order_origin o USING(request_id)
    LEFT JOIN provider_settlement s USING(request_id)
    LEFT JOIN provider_paid_review a USING(request_id)
    LEFT JOIN provider_video_context c USING(request_id)
    LEFT JOIN provider_independent_work w USING(request_id)
    LEFT JOIN provider_video_receipt v USING(request_id)
    LEFT JOIN unclaimed_receipts u USING(request_id)
    WHERE s.request_id IS NULL AND d.request_id<>?
    ORDER BY d.request_id`).all(except);
}
function inspectRows(request:PreparedRequest,ctx:WorkContext,rows:ReturnType<typeof openOrders>){
  const {work}=ctx;const {id}=request,project=request.target.projectId;
  let heldMicrosUsd=0;
  const rounds=new Set<number>();
  const bodyHash=digest(request.body);
  for(const r of rows){
    const amount=Number(r.bound_micros_usd);
    heldMicrosUsd+=amount;
    if(!validMoney(amount)||!validMoney(heldMicrosUsd))reject();
    const old=r.request_id;
    if(typeof old!=="string"||!sha.test(old)||typeof r.project_id!=="string"||!r.project_id.trim()||
      r.funding_kind!=="explicit-paid-once"||!amount||
      r.proof_id!=="tier3-single-override:"+r.account_id+":"+old)reject();
    const scope=JSON.parse(String(r.scope_json)),target=JSON.parse(String(r.target_json));
    if(typeof target?.targetId!=="string"||!target.targetId.trim()||!target.revision||!r.task||target.projectId!==r.project_id||target.revision!==r.target_revision||
      !scope?.credentialRevision||!scope?.accountId||scope.accountId!==r.account_id||scope.billingScope!==r.billing_scope||
      scope.provider!==r.paid_provider||scope.model!==r.model||scope.modelVersion!==r.model_version||
      !["openai","google","volcengine"].includes(scope.provider)||
      (r.received_project!==null && r.received_project!==r.project_id))reject();
    const same=r.project_id===project;
    if(ctx.owns(old)!==same)reject();
    const video=r.context_json?JSON.parse(String(r.context_json)):undefined;
    const hash=r.body_sha??video?.requestHash;
    if(hash===bodyHash)throw Error("相同请求内容已有原单，禁止重发。");
    if(r.task===request.task && (typeof hash!=="string"||!sha.test(hash)))reject();
    if(!same)continue;
    if(r.state!=="candidate"||typeof r.response_id!=="string"||!r.response_id.trim())reject();
    const prior=r.work_json?JSON.parse(String(r.work_json)):undefined;
    if(r.task==="director" && prior?.kind==="writer"){
      const round=prior.round;
      if(![1,2,3].includes(round)||target.targetId!=="writer:"+round||
        r.paid_provider!=="openai"||!sha.test(String(r.validated_payload_sha256))||!ctx.written(old,r.response_id,round))reject();
      if (round!==1 && typeof hash==="string" && ctx.retired?.(old,r.response_id,round,hash)) continue;
      if (rounds.has(round)||(work.kind==="writer"&&round>=work.round))reject();
      rounds.add(round);
    }else if(r.task==="video"&&work.kind==="video"&&prior?.kind==="video"){
      if(r.interaction_id!==r.response_id||!sha.test(String(r.media_sha256))||!prior.shotId||prior.shotId===work.shotId||video?.projectId!==project||
        video.basis?.shotId!==prior.shotId||video.requestHash!==hash||
        target.targetId!==prior.shotId+":"+video.jobId||r.target_id!==prior.shotId||
        r.received_project!==project||r.received_task!=="video"||!r.claimed_at)reject();
    }else reject();
  }
  const needed=work.kind==="writer"?work.round-1:rounds.size;
  for(let i=1;i<=needed;i++)if(!rounds.has(i))reject();
  return {stamp:digest(canonicalJson([id,work,rows])),heldMicrosUsd,count:rows.length};
}

export function bindIndependent(proof:FundingEvidence,t:Ticket){
  if(proof.funding!=="explicit-paid-once"||isUntrustedPayment(proof)||proof.requestId!==t.request.id||
    proof.proofId!=="tier3-single-override:"+t.request.scope.accountId+":"+t.request.id||
    proof.boundMicrosUsd!==t.amount||proof.availableMicrosUsd!==t.amount||proof.paidProvider!==t.request.scope.provider||
    !validMoney(t.amount)||!t.amount||!validMoney(t.amount+t.hold.heldMicrosUsd))reject();
  tickets.set(proof,t);
}

function verify(db:DatabaseSync,t:Ticket,after=false){
  if(!Number.isSafeInteger(t.expiresAt)||Date.now()>=t.expiresAt||!t.ctx.owns(t.request.id)||
    canonicalJson(inspectIndependent(db,t.request,t.ctx,after))!==canonicalJson(t.hold))
    throw Error("原单、归属或批准条件变化，请重新核价。");
}
export function consumeIndependent(db:DatabaseSync,request:PreparedRequest,proof:FundingEvidence){
  const t=tickets.get(proof);
  if(!t)return;
  tickets.delete(proof);
  if(Date.now()>=proof.expiresAt||canonicalJson(request)!==canonicalJson(t.request))reject();
  verify(db,t);
  return t;
}
export function recordIndependent(db:DatabaseSync,request:PreparedRequest,t?:Ticket){
  db.prepare("INSERT INTO provider_independent_work(request_id,body_sha,work_json,approved_stamp) VALUES(?,?,?,?)")
    .run(request.id,digest(request.body),t?canonicalJson(t.ctx.work):null,t?.hold.stamp??null);
}
export function assertIndependentSubmission(db:DatabaseSync,t:Ticket){
  const row=db.prepare(`SELECT d.state,d.bound_micros_usd,w.body_sha,w.approved_stamp FROM provider_dispatch d
    JOIN provider_independent_work w USING(request_id) WHERE d.request_id=?`).get(t.request.id);
  if(row?.state!=="submitting"||row.approved_stamp!==t.hold.stamp||row.bound_micros_usd!==t.amount||
      row.body_sha!==digest(t.request.body))reject();
  verify(db,t,true);
}
