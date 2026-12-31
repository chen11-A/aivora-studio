import {createHash,randomUUID} from "node:crypto";
import {createReadStream} from "node:fs";
import {join} from "node:path";
import {canonicalJson} from "../core/json";
import type {Snapshot,BatchReview} from "./contracts";
import {currentDirectorProposal} from "../film";
import type {MediaTools, ResolveMedia} from "../media";
import {quoteMaxCostCeiling,OMNI_MODEL_ID} from "../providers";
import {compileShotContinuationPlan,type ContinuationPlan} from "../production/continuation";
import {displayEndpoint} from "./continuity-basis";
import {routeSeal,resolveActiveCapability,type CloudGatewayContext} from "./cloud-gateway";

const digest=(x:unknown)=>createHash("sha256").update(canonicalJson(x)).digest("hex");
export function planHash(plan:ContinuationPlan, seal:string) {
  const {references,...rest}=plan;
  return digest([seal,rest,references.map(r=>r.sha256)]);
}
async function sampleScope(snapshot:Snapshot,ids:string[],resolve:ResolveMedia){
  const shots=currentDirectorProposal(snapshot.film)!.shots;
  const required=new Set<string>();
  for(const [i,s] of shots.entries()){
    const beats=snapshot.film.outline!.beats.filter(b=>s.beatIds.includes(b.id));
    const text=[s.title,s.cameraIntent,...beats.map(b=>b.mustShowAction??b.text)].join(" ");
    if(!/夹页|指腹|抽信|捏住|手指|抽出|推门|进门|过门|开门|留读|可读|原文|落款|写着|车次号|口型/.test(text))continue;
    const group=shots.slice(Math.max(0,i-1),i+2).filter(t=>t.sceneId===s.sceneId);
    if(ids.includes(s.id)) for(const t of group)required.add(t.id);
  }
  const samples:string[]=[];
  for(const id of required){
    const point=displayEndpoint(snapshot,id,"first");
    const last=displayEndpoint(snapshot,id,"last");
    const take=snapshot.production.takes.find(t=>t.id===point.takeId);
    if(!take || take.staleReason || last.takeId!==point.takeId || point.outputFrames<2 ||
       !snapshot.assets.some(a=>a.id===point.assetId && a.kind==="video"))
      throw Error("同段缺有效动态样片，请先逐镜试制并采用、连看。");
    const hash=createHash("sha256");
    for await(const chunk of createReadStream(await resolve(point.assetId))) hash.update(chunk);
    if(hash.digest("hex")!==point.sha256) throw Error("样片内容已变化，请重核。");
    samples.push(id+" · "+point.takeId+" · "+point.outputFrames+"帧 · "+point.sha256);
  }
  return samples;
}

export async function reviewCloud(ctx:CloudGatewayContext,snapshot:Snapshot,base:BatchReview,
  resolve:ResolveMedia,tools:MediaTools,nonce=randomUUID() as string,expiresAt=Date.now()+300000):Promise<BatchReview>{
  const seal=routeSeal(ctx,"video");
  const {scope,capability}=resolveActiveCapability(ctx,"video");
  const account=ctx.runtimeStore.findAccount(scope.accountId)!;
  const provider=account.scope.provider;
  if(provider!=="volcengine" && !(provider==="google"&&scope.model===OMNI_MODEL_ID))throw Error("视频协议未核实。");
  const entries:NonNullable<BatchReview["entries"]>=[];
  let total=0;
  const ids=base.jobs.map(j=>j.shotId);
  for(const job of base.jobs){
    const p=await compileShotContinuationPlan(snapshot,job.shotId,capability,resolve,join(ctx.stagingRoot,randomUUID()),tools);
    if(p.dependsOnShotId && ids.includes(p.dependsOnShotId))
      throw Error("上游新回片尚未确认，先单独完成上游，再审下游。");
    const params={durationSec:p.durationSeconds,resolution:"720p" as const};
    const quote=quoteMaxCostCeiling(provider,scope.model,"video",{...params,referenceImageCount:p.references.length});
    const output=quoteMaxCostCeiling(provider,scope.model,"video",params);
    if(!quote||!output)throw Error("无法核实输入及输出报价。");
    total+=quote.maxMicrosUsd;
    entries.push({shotId:p.shotId,prompt:p.prompt,seconds:p.durationSeconds,mode:p.mode+" · "+p.aspectRatio+" · 720p",
      inputs:p.references.map(r=>r.sha256),inputCost:quote.maxMicrosUsd-output.maxMicrosUsd,
      ceiling:quote.maxMicrosUsd,hash:planHash(p,seal)});
  }
  const samples=await sampleScope(snapshot,ids,resolve);
  const paid=account.fundingTier==="tier3_unverified";
  const proof=ctx.runtimeStore.verifiedFunding(account,Date.now());
  const usage=ctx.runtimeStore.ledger.scopeUsage(scope.billingScope);
  const reason=paid ? ctx.runtimeStore.getPolicy().grantOnlyMode || ids.length!==1 ? "实付须关闭仅赠金并逐镜核价。" : undefined :
    !proof ? "未取得独立有效资金证明。" : account.fundingTier==="tier2_isolated_grant" &&
    total+usage.heldMicrosUsd+usage.settledMicrosUsd>account.grantCeilingMicrosUsd ? "剩余额度不足。" : undefined;
  if(routeSeal(ctx,"video")!==seal || Date.now()>=expiresAt)throw Error("审核已失效，请重新核对。");
  const digestValue=digest([base.digest,nonce,expiresAt,entries,samples,usage,seal]);
  return {...base,funding:account.fundingTier==="tier3_unverified"||!proof?"unverified":account.fundingTier,
    entries,samples,nonce,expiresAt,paid,routeLabel:account.label+" · "+scope.model+" · "+scope.billingScope,
    digest:digestValue,estimatedCeilingMicrosUsd:total,canDispatch:!reason,reason,
    ...(samples.length?{sampleDigest:digest([digestValue,samples])}:{})};
}
