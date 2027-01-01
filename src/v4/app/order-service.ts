import type { WorkerRequest, WorkerResponse } from "./contracts";
import type { CloudGatewayContext } from "./cloud-gateway";
import type { MediaTools } from "../media";
import type { RuntimeStore } from "../providers";
import { isOpenAiFailureCode, openAiFailureMessages } from "../providers/openai-failure";
import type { DesktopOrder, OrderRequest, OrderResponse } from "./order-contract";
import { queryOriginalVideo } from "./video-order";

type Project=Extract<WorkerResponse,{kind:"project"}>;
export type OrderHost = {
  ctx:CloudGatewayContext;
  tools:MediaTools;
  instance:()=>string;
  owns:(requestId:string)=>boolean;
  send:(request:WorkerRequest)=>Promise<WorkerResponse>;
  confirm:(order:DesktopOrder)=>Promise<boolean>;
};

export function listProjectOrders(store:RuntimeStore, projectId:string, owns:(id:string)=>boolean):DesktopOrder[] {
  const db=store.ledger.database;
  const rows=db.prepare(`SELECT d.request_id,d.account_id,d.model,d.response_id,d.state,d.billing_scope,d.openai_failure_code,
    d.funding_kind,d.paid_provider,d.bound_micros_usd,d.proof_id, a.label, r.reviewed_at,
    COALESCE(o.task,u.task,CASE WHEN v.request_id IS NOT NULL THEN 'video' END) task,
    COALESCE(d.paid_provider,a.provider) provider, v.interaction_id,v.stopped, c.request_id binding,
    u.receipt_id,u.claimed_at
    FROM provider_dispatch d LEFT JOIN provider_order_origin o USING(request_id)
    LEFT JOIN provider_video_receipt v USING(request_id)
    LEFT JOIN provider_video_context c USING(request_id)
    LEFT JOIN provider_paid_review r USING(request_id)
    LEFT JOIN unclaimed_receipts u USING(request_id)
    LEFT JOIN provider_accounts a ON a.account_id=d.account_id
    WHERE (o.project_id=? OR (o.project_id IS NULL AND (u.project_id=? OR v.request_id IS NOT NULL)))
    AND (u.project_id IS NULL OR u.project_id=?) ORDER BY d.rowid DESC`).all(projectId,projectId,projectId);
  return rows.flatMap(row=>{
    const requestId=String(row.request_id);
    if(!owns(requestId))return [];
    const responseId=row.response_id??row.interaction_id;
    const paid=row.funding_kind==="explicit-paid-once";
    const canReview=paid && row.reviewed_at==null && row.state==="candidate" && !!row.receipt_id &&
      row.claimed_at!=null && typeof row.response_id==="string" && !!row.response_id.trim() &&
      !!row.paid_provider && row.proof_id==="tier3-single-override:"+row.account_id+":"+requestId &&
      (row.task!=="video" || row.interaction_id===row.response_id);
    const canQuery=row.state==="submitting" && row.task==="video" && !!row.interaction_id &&
      !!row.binding && !row.stopped && !row.receipt_id;
    const failureCode=row.state==="uncertain" && (row.task==="vision" || row.task==="director") &&
      isOpenAiFailureCode(row.openai_failure_code) ? row.openai_failure_code : undefined;
    const note=failureCode ? openAiFailureMessages[failureCode]+"费用待核，保留预占，不自动重发。" :
      row.reviewed_at!=null?"本笔已人工核对，保留费用预占。":
      canReview?"已收到候选，请对照服务商记录核对。":
      canQuery?"已受理，可查询原单状态或下载已完成回片。":
      row.receipt_id && row.claimed_at==null?"有待入库回执，请重开原工程核对。":
      row.state==="candidate"&&!paid?"候选已返回，计费另核。":
      row.stopped?"已停止本机查询，服务商可能继续处理。":
      row.task==="video"&&!row.binding?"旧单缺原始镜头依据，请人工核对，禁止重发。":
      "状态或归属待核对，不自动重发或解除预占。";
    return [{requestId,responseId:typeof responseId==="string"?responseId:null,paid,canReview,canQuery,note,
      ...(failureCode ? {failureCode} : {}),
      provider:String(row.provider??"未知"),accountId:String(row.account_id),accountLabel:String(row.label??"原连接已移除"),
      model:String(row.model),task:String(row.task??"未知"),state:String(row.state),billingScope:String(row.billing_scope),
      boundMicrosUsd:Number(row.bound_micros_usd),reviewedAt:row.reviewed_at==null?null:Number(row.reviewed_at)}];
  });
}

export async function executeOrder(request:OrderRequest,host:OrderHost):Promise<Project|OrderResponse> {
  const {projectId,revision,instanceKey}=request;
  const {ctx,owns}=host;
  const verifyOwner=()=>{
    if(!instanceKey || instanceKey!==host.instance() ||
        (request.kind!=="listOrders" && (typeof request.requestId!=="string" || !owns(request.requestId))))
      throw Error("该订单不属于当前工程副本。");
  };
  const snapshot=async()=>{
    verifyOwner();
    const current=await host.send({kind:"snapshot"});
    verifyOwner();
    if(current.kind!=="project" || current.snapshot.project.id!==projectId || current.snapshot.revision!==revision)
      throw Error("工程修订已改变，请刷新原单。");
    return current;
  };
  const current=await snapshot();
  const list=(message?:string):OrderResponse=>({kind:"orderList",instanceKey,projectId,revision,message,
    orders:listProjectOrders(ctx.runtimeStore,projectId,owns)});
  if(request.kind==="listOrders")return list();
  const find=()=>{
    const order=list().orders.find(o=>o.requestId===request.requestId);
    if(!order || !order.responseId || order.responseId!==request.responseId) throw Error("未找到唯一匹配的原单回执。");
    return order;
  };
  const order=find();
  if(request.kind==="reviewPaidOrder"){
    if(!order.canReview)throw Error("此笔不满足人工核对条件。");
    if(!await host.confirm(order))return list("已取消，原单未更改。");
    await snapshot();
    if(!find().canReview)throw Error("本笔已核对或状态已变化。");
    ctx.runtimeStore.ledger.acknowledgeCompletedPaid(order.requestId,request.responseId,order.accountId,order.boundMicrosUsd);
    return list("已记录用户核对。下次实付仍须另行核价并确认。");
  }
  if(request.kind!=="queryVideoOrder" || !order.canQuery)throw Error("此原单没有可查询的受理号或已关闭。");
  const result=await queryOriginalVideo({...ctx,assertCurrent:async()=>{await snapshot();}},
    current.snapshot,host.tools,request.requestId,request.responseId,verifyOwner);
  const checked=await snapshot();
  return result.completed?checked:list(result.message);
}
