import {dialog,type BrowserWindow} from "electron";
import type {DesktopRequest, DesktopResponse} from "./contracts";
import type {RuntimeStore} from "../providers";
import {openOrders} from "../providers/independent-work";
import {canonicalJson} from "../core/json";
import {digest} from "../providers/contracts";
import {runDirector,type RunOffer} from "./director-loop";

const money=(value:number)=>"$"+(value/1e6).toFixed(6);
async function approve(win:BrowserWindow,offer:RunOffer){
  const {first,maxSteps,maxCost,oldHeld,brief,seconds}=offer;
  const answer=await dialog.showMessageBox(win,{
    title:"AIVORA · 交给导演",type:"question",
    message:first.projectTitle+" · "+seconds+" 秒，自动改到审稿通过或需要你决定",
    detail:[
      first.account+" · "+first.model,
      "只发本项目原文、拍摄要求、各稿和排练文字。不会上传媒体、生成视频或替你采用。",
      "本次要求  "+brief,
      "按需调用，最多 "+maxSteps+" 次，首笔 "+money(first.ceilingMicrosUsd)+"，本次合计不超过本地上限 "+money(maxCost)+"。",
      first.paid?"可能扣实付，实际金额和可用余额以 API 账单为准。":"仅按已核实的资金来源执行。",
      oldHeld?"旧单预留 "+money(oldHeld)+" 全部保留，不重发。":"",
      "通过即停，最多三次终审。余额不足、结果不明或内容重复时暂停。",
    ].filter(Boolean).join("\n\n"),
    buttons:["取消",first.paid?"同意本次费用并开始":"开始自动编导"],defaultId:0,cancelId:0,noLink:true,
  });
  return answer.response===1;
}

type Dispatch=(r:DesktopRequest)=>Promise<DesktopResponse>;
let live:{projectId:string;abort:AbortController}|undefined;
export async function desktopDirector(request:DesktopRequest,dispatch:Dispatch,store:RuntimeStore,
  win:BrowserWindow,identity:()=>string,busy:boolean):Promise<DesktopResponse>{
  if(request.kind==="stopAutoWriter"){
    if(live&&live.projectId===request.projectId)live.abort.abort();
    return {kind:"cancelled"};
  }
  if(live)throw Error("导演正在处理，请等本次任务结束或停止后再操作。");
  if(request.kind!=="autoWriter")return dispatch(request);
  if(busy)throw Error("还有工程操作未完成，稍后再交给导演。");
  const abort=new AbortController();
  live={projectId:request.projectId,abort};
  const frame=win.webContents.mainFrame;
  try{
    const seal=()=>{
      if(win.isDestroyed()||frame!==win.webContents.mainFrame)throw Error("工作台已关闭或重载。");
      return digest(canonicalJson([identity(),store.ledger.identity(),store.settingsEpoch,store.getPolicy()]));
    };
    return await runDirector(request,{dispatch,seal,approve:offer=>approve(win,offer),
      orders:()=>new Map(openOrders(store.ledger.database).map(row=>[String(row.request_id),digest(canonicalJson(row))])),
    },abort.signal);
  }finally{live=undefined;}
}
