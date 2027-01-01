import {randomUUID} from "node:crypto";
import {canonicalJson} from "../core/json";
import {directorRunState} from "../story/director-run";
import {activeEntries, writerBasis} from "../story/writer-session";
import {previewQuoteRepair,recoverableText} from "../story/quote-repair";
import type {DesktopRequest, DesktopResponse, SingleCloudReview, Snapshot} from "./contracts";

type Start = Extract<DesktopRequest,{kind:"autoWriter"}>;
type Project = Extract<DesktopResponse,{kind:"project"}>;
type Request = Extract<DesktopRequest,{kind:"cloudWriter"|"confirmCloud"|"cancelCloud"|"edit"|"snapshot"}>;
export type RunOffer = {
  first:SingleCloudReview; maxSteps:number; maxCost:number; oldHeld:number;
  limitAt:number; brief:string; seconds:number;
};
export type LoopHost = {
  dispatch:(r:Request)=>Promise<DesktopResponse>;
  seal:()=>string;
  orders:()=>Map<string,string>;
  approve:(offer:RunOffer)=>Promise<boolean>;
  now?:()=>number;
};

function stamp(r:SingleCloudReview){
  return canonicalJson([r.projectId,r.provider,r.accountId,r.remoteProjectId,r.credentialRevision,r.model,
    r.modelVersion,r.checkedAt,r.priceSource,r.paid,r.billingScope]);
}
function checkOrders(was:Map<string,string>,actual:Map<string,string>,newId?:string){
  if(actual.size!==was.size+(newId?1:0)|| (newId&&(!actual.has(newId)||was.has(newId)))||
    [...was].some(([key,digest])=>actual.get(key)!==digest))
    throw Error("已有订单发生变化，已保留回执并暂停。");
}
function project(result:DesktopResponse,input:Start,revision:number) {
  if(result.kind!=="project"||result.snapshot.project.id!==input.projectId||result.snapshot.revision!==revision||
    result.lastProjectWarning) throw Error("工程或回执已变化，请查看已保存的稿件，勿重复发单。");
  return result;
}
function exactStep(w:Snapshot,input:Start){
  const entries=activeEntries(w);
  const last=entries.at(-1);
  if(last&&(last.brief!==input.brief||last.targetSeconds!==input.targetSeconds))
    throw Error("任务要求或时长与已收稿件不一致。");
  return directorRunState(entries);
}
export function runOffer(first:SingleCloudReview,input:Start,step:1|2|3,passes:number,now:number):RunOffer{
  const maxSteps=7-passes*2-(step-1);
  // Future drafts are unknown. This is a stop limit, never a reservation or a forecast.
  const perStep=Math.max(250000,first.ceilingMicrosUsd);
  const maxCost=first.ceilingMicrosUsd===0?0:first.ceilingMicrosUsd+(maxSteps-1)*perStep;
  const oldHeld=first.independentWork?.heldMicrosUsd??0;
  if(maxSteps<1||maxSteps>7||!Number.isSafeInteger(maxCost+oldHeld)||maxCost<0)
    throw Error("无法核对导演任务总额。");
  return {first,maxSteps,maxCost,oldHeld,limitAt:Math.min(first.checkedAt+1800000,now+900000),
    brief:input.brief,seconds:input.targetSeconds};
}

// No general-purpose IPC for a batch of arbitrary prompts. Each iteration is compiled from
// the previous project receipt and reuses the single-call checks and the idempotent ledger.
export async function runDirector(input:Start,host:LoopHost,signal:AbortSignal):Promise<Project|{kind:"cancelled"}>{
  const now=host.now??Date.now;
  const started=now(),seal=host.seal();
  let seen=host.orders();
  let current=project(await host.dispatch({kind:"snapshot"}),input,input.revision);
  const basis=writerBasis(current.snapshot);
  let offer:RunOffer|undefined,spent=0,calls=0;
  while(true){
    if(signal.aborted)return {...current,lastProjectWarning:"已停止后续调用，已发送的任务仍可能计费，结果保留。"};
    if(host.seal()!==seal||writerBasis(current.snapshot)!==basis)throw Error("任务依据、账户或设置已变化，已停止。");
    const {next,state,reason,passes}=exactStep(current.snapshot,input);
    if(state!=="run"||!next)return {...current,lastProjectWarning:reason};
    if(offer&&(calls>=offer.maxSteps||now()>=offer.limitAt||now()<started))throw Error("已达到此次任务的次数或时限，进度已保存。");
    const {revision}=current.snapshot, previous=activeEntries(current.snapshot);
    checkOrders(seen,host.orders());
    const prepared=await host.dispatch({kind:"cloudWriter",projectId:input.projectId,revision,
      brief:input.brief,targetSeconds:input.targetSeconds,round:next});
    if(prepared.kind!=="cloudReview")throw Error("没有收到本轮报价，未继续。");
    const q=prepared.review, ticket={projectId:input.projectId,revision,digest:q.digest};
    let submitted=false;
    try{
      if(q.reason)throw Error(q.reason);
      if(q.action!=="cloudWriter"||q.projectId!==input.projectId||q.revision!==revision||q.provider!=="openai"||
        q.media.length||!Number.isSafeInteger(q.ceilingMicrosUsd)||q.ceilingMicrosUsd<0||q.separateReview)
        throw Error("只允许当前作品的 OpenAI 文字编剧任务。");
      if(!offer){
        offer=runOffer(q,input,next,passes,started);
        if(signal.aborted||!await host.approve(offer))return {kind:"cancelled"};
      }
      if(signal.aborted)return {...current,lastProjectWarning:"已停止后续调用。"};
      if(now()>=q.expiresAt||now()>=offer.limitAt||now()<started||host.seal()!==seal||stamp(q)!==stamp(offer.first))
        throw Error("模型、费用来源或核价时限已变化，未继续。");
      if(q.ceilingMicrosUsd>offer.maxCost-spent)throw Error("下一轮将超过本次任务总额，稿件已保存。");
      checkOrders(seen,host.orders());
      submitted=true;
      const result=await host.dispatch({kind:"confirmCloud",consent:true,...ticket,
        ...(q.paid?{paidLimitMicrosUsd:q.ceilingMicrosUsd}:{}),
        ...(q.independentWork?{preserveReviewStamp:q.independentWork.stamp}:{})});
      current=project(result,input,revision+1);
      const chain=activeEntries(current.snapshot), latest=chain.at(-1);
      if(!latest||chain.length!==previous.length+1||latest.requestId!==q.requestId||latest.bodyDigest!==q.bodySha256||
        !latest.responseId||latest.model!==q.model||latest.result.round!==next||
        latest.parentId!==(previous.at(-1)?.requestId??null)||canonicalJson(previous)!==canonicalJson(chain.slice(0,-1)))
        throw Error("回执与本次请求或上轮内容不符。已停止，不自动重发。");
      const after=host.orders();
      checkOrders(seen,after,q.requestId);
      seen=after;
      spent+=q.ceilingMicrosUsd;
      calls++;
      if(!signal.aborted&&"invalid" in latest.result&&recoverableText(latest.result.invalid)){
        // Unique typography or an exact duplicate of the same speaker’s line only. The command keeps the entire original payload.
        const fix=previewQuoteRepair(current.snapshot);
        current=project(await host.dispatch({kind:"edit",projectId:input.projectId,revision:revision+1,operationId:randomUUID(),
          edit:{type:"repairWriterQuotes",requestId:latest.requestId,responseId:latest.responseId,changes:fix.changes}}),
          input,revision+2);
        if(canonicalJson(activeEntries(current.snapshot).at(-1))!==canonicalJson(fix.updated))
          throw Error("原文校正结果与预览不符，已暂停。");
      }
    } finally {
      if(!submitted)await host.dispatch({kind:"cancelCloud",...ticket});
    }
  }
}
