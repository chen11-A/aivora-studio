import { useRef, useState } from "react";
import type { DesktopResponse } from "../app/contracts";
import type { OrderRequest, OrderResponse } from "../app/order-contract";

type OrderProps={
  projectId:string;
  revision:number;
  instanceKey:string;
  busy:boolean;
  onProject:(response:Extract<DesktopResponse,{kind:"project"}>,notice:{text:string;failed:boolean})=>void;
};

export function CloudOrders({projectId,revision,instanceKey,busy,onProject}:OrderProps){
  const [list,setList]=useState<OrderResponse>();
  const [error,setError]=useState("");
  const [working,setWorking]=useState(false);
  const locked=useRef(false);
  const owner={projectId,revision,instanceKey};
  async function run(request:OrderRequest){
    if(busy||locked.current)return;
    locked.current=true;
    setWorking(true);
    setError("");
    try{
      const response=await window.aivoraV4.request(request);
      if(response.kind==="orderList" && response.instanceKey===instanceKey &&
         response.projectId===projectId && response.revision===revision)setList(response);
      else if(request.kind==="queryVideoOrder"&&response.kind==="project"&&response.instanceKey===instanceKey&&
          response.snapshot.project.id===projectId&&response.snapshot.revision>=revision){
        // Refresh remounts this panel. Report the actual import result in the persistent status bar.
        const {snapshot}=response;
        const take=snapshot.production.takes.find(t=>t.id==="take:"+request.requestId);
        const asset=snapshot.assets.some(a=>a.id==="asset:"+request.requestId&&a.kind==="video");
        const result=take?"已从原单取回视频并加入候选，未自动采用。":
          asset?"已从原单取回视频，仅存入素材库，请核对镜头。":"尚未确认原单视频入库，请核对原单，勿重新提交。";
        const text=[result,take?.staleReason,response.lastProjectWarning,"修订 "+snapshot.revision].filter(Boolean).join(" · ");
        onProject(response,{text,failed:!take&&!asset});
        setList(undefined);
        if(response.lastProjectWarning)setError(response.lastProjectWarning);
      }else throw Error("工程或原单发生变化，请重新读取。");
    }catch(cause){
      setError(cause instanceof Error?cause.message:String(cause));
      setList(undefined);
    }finally{locked.current=false;setWorking(false);}
  }
  const disabled=busy||working;
  return <details className="panel" data-testid="cloud-orders">
    <summary>本工程的云端原单 · 查回片与核对费用</summary>
    <div className="row wrap">
      <button disabled={disabled} onClick={()=>void run({...owner,kind:"listOrders"})}>刷新本机记录</button>
      <small>仅查原单时会连接原服务商，不重新生成。回片只加入候选。</small>
    </div>
    {error&&<p role="alert">{error}</p>}
    {list?.message&&<p role="status">{list.message}</p>}
    {list&&!list.orders.length&&<p>当前工程副本暂无可确认归属的云端订单。</p>}
    {list?.orders.map(order=><section key={order.requestId} className="candidate-row" style={{overflowWrap:"anywhere"}}>
      <strong>{order.accountLabel} · {order.model} · {order.task}</strong>
      <p>{order.failureCode && <strong>本次未取得可用的{order.task==="vision"?"审片意见":"导演方案"}。 </strong>}{order.note}</p>
      <small>{order.provider} · {order.billingScope} · {order.paid?"单笔实付授权":"原账户授权"}
        · 本机预占上限 {(order.boundMicrosUsd/1e6).toFixed(6)} 美元</small>
      <p>服务商回执 {order.responseId || "未知"} · 本机请求 {order.requestId}</p>
      {order.reviewedAt!=null&&<small>核对时间 {new Date(order.reviewedAt).toLocaleString()}，下笔需重新批准。</small>}
      {order.canReview&&order.responseId&&<button disabled={disabled}
        onClick={()=>void run({...owner,kind:"reviewPaidOrder",requestId:order.requestId,responseId:order.responseId!})}>
        核对这笔已完成的授权</button>}
      {order.canQuery&&order.responseId&&<button disabled={disabled}
        onClick={()=>void run({...owner,kind:"queryVideoOrder",requestId:order.requestId,responseId:order.responseId!})}>
        仅查询原单并取回视频</button>}
    </section>)}
  </details>;
}
