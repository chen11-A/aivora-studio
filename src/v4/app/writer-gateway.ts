import { canonicalJson } from "../core/json";
import { digest } from "../providers/contracts";
import { executeOpenAiText, prepareOpenAiRequest } from "../providers";
import { writerContext, writerPreview, type WriterEntry, type WriterRequest } from "../story/writer-session";
import { decodeWriter, writerJob } from "../story/writers-room";
import { authorizeCloudRequest, guardedTransport, resolveActiveCapability, routeSeal, type CloudGatewayContext } from "./cloud-gateway";
import type { Snapshot } from "./contracts";
import type { StagedReceiptPayload } from "./receipt-ingestor";

export async function dispatchWriter(ctx: CloudGatewayContext,w: Snapshot,req:WriterRequest) {
  if (!ctx.single) throw Error("请先在桌面核对本轮编剧内容。");
  const clock=ctx.now??Date.now;
  const {scope,capability}=resolveActiveCapability(ctx,"director");
  if(scope.provider!=="openai")throw Error("三轮分析使用 OpenAI 的结构化文本输出，请在模型设置中选择 GPT 导演。");
  const seal=routeSeal(ctx,"director");
  const {input,...basis}=writerContext(w,req);
  const task=writerJob(req.round,input);
  const target={projectId:w.project.id,targetId:"writer:"+req.round,
    revision:digest(canonicalJson({basis,task}))};
  const prepared=prepareOpenAiRequest(capability,target,ctx.single.attemptId,task,clock());
  // The director tariff converts its character bound to tokens by dividing by two.
  // Budget one input token per UTF-8 byte, including schema and request overhead.
  const auth=authorizeCloudRequest(ctx,prepared,"director",{
    maxInputChars:2*(Buffer.byteLength(prepared.body)+512),maxOutputTokens:task.maxOutputTokens,
  },{now:clock()},seal,target.revision);
  const result=await executeOpenAiText<WriterEntry["result"]>(prepared,{
    ledger:ctx.runtimeStore.ledger, approval:auth.approval,verifyCreditOnly:()=>auth.credit,
    transport:guardedTransport(ctx,"director",seal,auth.credit.expiresAt),now:clock,timeoutMs:120_000,
    currentCapability:()=>capability,currentTarget:id=>id===target.targetId?target:null,
    resolveCredential:s=>ctx.providerSettings.resolveCredentialForScope({
      provider:"openai",accountId:s.accountId,credentialRevision:s.credentialRevision,
      billingScope:s.billingScope,remoteProjectId:s.remoteProjectId,
    }),
  },(raw):WriterEntry["result"]=>{
    try {
      const value=decodeWriter(req.round,input,raw);
      if ("shots" in value) writerPreview(w,{...basis,requestId:prepared.id,responseId:"pending",model:scope.model,
        bodyDigest:digest(prepared.body),createdAt:clock(),brief:req.brief,targetSeconds:req.targetSeconds,result:value});
      return value;
    } catch(error) {
      // A structured but unusable response is still a paid result. Retain it for diagnosis only.
      return {round:req.round,invalid:error instanceof Error?error.message.slice(0,360):"未通过拍摄稿校验",received:raw};
    }
  });
  if(result.kind!=="candidate")throw Error("回执对应的工程已经变化，未写入当前拍摄稿。请核对原单。");
  const entry:WriterEntry={...basis,requestId:prepared.id,responseId:result.responseId,model:scope.model,
    bodyDigest:digest(prepared.body),createdAt:clock(),brief:req.brief,targetSeconds:req.targetSeconds,
    ...(input.stageNotes?{stageNotes:input.stageNotes}:{}),result:result.candidate};
  const payload:StagedReceiptPayload={kind:"writer-entry",entry};
  return ctx.runtimeStore.stageCompletedReceipt({projectId:w.project.id,targetId:target.targetId,task:"director",
    requestId:prepared.id,responseId:result.responseId,basis,payload,now:clock()});
}
