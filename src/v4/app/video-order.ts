import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { canonicalJson } from "../core/json";
import { currentDirectorProposal } from "../film";
import { probeMedia, type MediaTools } from "../media";
import { digest, sameScope, validMoney, type PreparedRequest } from "../providers/contracts";
import { resumeOmniVideo, resumeSeedanceVideo, type RuntimeStore, type VideoCandidate } from "../providers";
import type { Snapshot } from "./contracts";
import { resolveActiveCapability, type CloudGatewayContext } from "./cloud-gateway";
import type { StagedReceiptPayload } from "./receipt-ingestor";

const id = z.string().min(1);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const schema = z.object({
  revision: z.number().int().nonnegative(),
  projectId: id, jobId: id, mode: id, continuityMode: id, requestHash: sha,
  sent: z.array(sha), selected: z.array(id),
  basis: z.object({shotId:id, scriptRevision:id, outlineId:id, proposalId:id, referenceCandidateIds:z.array(id)}),
  reservation: sha,
});
export type ReturnPlan = z.infer<typeof schema>;
type VideoReturn = { requestId: string; responseId: string; candidate: VideoCandidate };
const active = new Set<string>();

export async function withVideoOrder<T>(requestId:string, execute:()=>Promise<T>) {
  if (active.has(requestId)) throw Error("原单正在处理，请稍后刷新。");
  active.add(requestId);
  try { return await execute(); } finally { active.delete(requestId); }
}

// The envelope contains identifiers and digests only. Reopening it never reconstructs a POST body.
function reservation(store:RuntimeStore, requestId:string, plan:Omit<ReturnPlan,"reservation">) {
  const d = store.ledger.find(requestId), v = store.ledger.video(requestId);
  if (!d || !v || d.state!=="submitting" || d.response_id || v.stopped || !d.proof_id ||
      !validMoney(d.bound_micros_usd) || !d.funding_kind)
    throw Error("视频原单无有效受理与预占依据，未重发。");
  return digest(canonicalJson([store.ledger.identity(),requestId,d.account_id,d.model,d.model_version,d.billing_scope,
    d.target_revision,d.proof_id,d.bound_micros_usd,d.funding_kind,d.paid_provider??null,
    store.findAccount(d.account_id)?.baseUrl??null,v.scope_json,v.target_json,v.expected_json,plan]));
}

export function bindVideoReturn(store:RuntimeStore, prepared:PreparedRequest, input:Omit<ReturnPlan,"reservation">) {
  const row=store.ledger.video(prepared.id);
  if(prepared.task!=="video" || row?.scope_json!==canonicalJson(prepared.scope) ||
     row.target_json!==canonicalJson(prepared.target) || prepared.target.projectId!==input.projectId ||
     prepared.target.targetId!==input.basis.shotId+":"+input.jobId || input.requestHash!==digest(prepared.body))
    throw Error("原单与登记镜头或视频输入不一致。");
  const plan=schema.parse({...input,reservation:reservation(store,prepared.id,input)});
  store.ledger.database.prepare("INSERT INTO provider_video_context VALUES (?,?)").run(prepared.id,canonicalJson(plan));
  return plan;
}

function checkReservation(store:RuntimeStore, requestId:string, responseId:string, plan:ReturnPlan) {
  const {reservation:saved,...rest}=plan;
  const receipt=store.ledger.video(requestId);
  if(!responseId || !/^[a-zA-Z0-9_-]+$/.test(responseId) || receipt?.interaction_id!==responseId ||
      reservation(store,requestId,rest)!==saved)
    throw Error("原单回执、账户或预占依据已变化，未重新派发。");
  const repeats=store.ledger.database.prepare(`SELECT count(*) AS n FROM provider_video_receipt v
    JOIN provider_dispatch d USING(request_id) WHERE v.interaction_id=? AND d.account_id=
    (SELECT account_id FROM provider_dispatch WHERE request_id=?)`).get(responseId,requestId);
  if(repeats?.n!==1) throw Error("同一账户出现重复受理号，回片归属待核。");
}

export async function stageVideoReturn(ctx:CloudGatewayContext, tools:MediaTools, plan:ReturnPlan,
  value:VideoReturn, check:()=>Promise<void>, signal?:AbortSignal) {
  const {requestId,responseId,candidate}=value;
  checkReservation(ctx.runtimeStore,requestId,responseId,plan);
  if(candidate.digest!==digest(candidate.bytes))throw Error("视频字节与回执摘要不符。");
  await mkdir(ctx.stagingRoot,{recursive:true});
  const path=join(ctx.stagingRoot,`vid-${requestId}-${randomUUID()}.mp4`);
  await writeFile(path,candidate.bytes,{flag:"wx",flush:true});
  try {
    const probe=await probeMedia(path,tools,signal);
    if(probe.kind!=="video" || !probe.video || !probe.durationTick) throw Error("视频回片未通过本机检验。");
    await check();
    signal?.throwIfAborted();
    checkReservation(ctx.runtimeStore,requestId,responseId,plan);
    const {jobId,basis,mode,continuityMode,selected,sent,requestHash}=plan;
    const payload:StagedReceiptPayload={kind:"video-candidate",jobId,basis};
    // stageCompletedReceipt atomically commits the durable inbox and ledger terminal.
    // The adapter sees "closed" after this callback, which is expected only with this receipt.
    const receipt=ctx.runtimeStore.stageCompletedReceipt({
      requestId,responseId,projectId:plan.projectId,task:"video",targetId:basis.shotId,
      basis:{shotId:basis.shotId,proposalId:basis.proposalId,mode,continuityMode,selected,sent,
        receipt:responseId,adherence:"unverified",requestHash},
      payload,mediaPath:path,mediaSha256:candidate.digest,now:(ctx.now??Date.now)(),
    });
    if(receipt.mediaPath!==path)throw Error("已有对应回片，请刷新。");
    return {receiptId:receipt.receiptId,stagedVideoPath:path,durationTick:probe.durationTick};
  } catch(error) {
    await rm(path,{force:true}).catch(()=>undefined);
    throw error;
  }
}

export async function queryOriginalVideo(ctx:CloudGatewayContext, snapshot:Snapshot, tools:MediaTools,
  requestId:string, responseId:string, verifyOwner:()=>void) {
  return withVideoOrder(requestId,async()=>{
    const store=ctx.runtimeStore, ledger=store.ledger;
    const row=ledger.database.prepare("SELECT context_json FROM provider_video_context WHERE request_id=?").get(requestId);
    if(typeof row?.context_json!=="string")throw Error("原单没有完整的视频归属依据，请人工核对，未重新派发。");
    const plan=schema.parse(JSON.parse(row.context_json));
    const basis=plan.basis, proposal=currentDirectorProposal(snapshot.film);
    if(snapshot.revision!==plan.revision || snapshot.project.id!==plan.projectId ||
        snapshot.film.scriptRevision!==basis.scriptRevision || !proposal || proposal.id!==basis.proposalId ||
        proposal.outlineId!==basis.outlineId || !proposal.shots.some(s=>s.id===basis.shotId) ||
        snapshot.production.takeSelections.some(s=>s.shotId===basis.shotId&&s.locked))
      throw Error("原单工程、镜头或版本已变化，原单待核，禁止覆盖当前版本。");
    const receipt=ledger.video(requestId)!;
    const target={projectId:plan.projectId,targetId:basis.shotId+":"+plan.jobId,
      revision:digest(canonicalJson({shotId:basis.shotId,proposalId:basis.proposalId,outlineId:basis.outlineId,
        scriptRevision:basis.scriptRevision,mode:plan.mode,refShas:plan.sent}))};
    const account=()=>{
      verifyOwner();
      checkReservation(store,requestId,responseId,plan);
      const {scope,capability}=resolveActiveCapability(ctx,"video");
      const live=store.findAccount(scope.accountId);
      if(!live || !sameScope(scope,JSON.parse(receipt.scope_json)) || canonicalJson(target)!==receipt.target_json ||
         ledger.find(requestId)?.target_revision!==target.revision ||
         (scope.provider!=="google"&&scope.provider!=="volcengine"))
        throw Error("请恢复原账户、项目、凭据和模型后查询原单，未重新派发。");
      return {scope,capability,live};
    };
    const check=async()=>{await ctx.assertCurrent?.();account();};
    await check();
    const {scope,live}=account();
    let staged=false;
    const deps={
      ledger,approval:null,timeoutMs:60_000,baseUrl:live.baseUrl,
      currentTarget:(id:string)=>id===target.targetId?target:null,
      currentCapability:()=>account().capability,
      resolveCredential:()=>ctx.providerSettings.resolveCredentialForScope(account().live.scope),
      transport:async(url:string,init:RequestInit)=>{
        if(init.method!=="GET" || init.body!=null)throw Error("恢复只允许读取原单。");
        await check();
        return (ctx.transport??fetch)(url,{...init,redirect:"error"});
      },
      persistCandidate:async(value:VideoReturn)=>{
        if(value.requestId!==requestId || value.responseId!==responseId)throw Error("原单归属不匹配。");
        await stageVideoReturn(ctx,tools,plan,value,check);
        staged=true;
      },
    };
    const result=scope.provider==="volcengine"?await resumeSeedanceVideo(requestId,deps):await resumeOmniVideo(requestId,deps);
    if(staged)return {completed:true as const};
    return {completed:false as const,message:result.kind==="pending"?
      "原单仍在处理，请稍后再查。没有新建任务。":"本次未取得可核对的回片，保留原单和预占。请核对服务商记录，勿重新提交。"};
  });
}
