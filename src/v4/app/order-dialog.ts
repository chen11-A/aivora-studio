import { dialog, type BrowserWindow } from "electron";
import type { DesktopOrder } from "./order-contract";

export async function confirmReviewedOrder(win: BrowserWindow, order: DesktopOrder) {
  const choice=await dialog.showMessageBox(win,{
    type:"question",title:"核对一笔已完成的实付授权",
    message:"已对照服务商记录，确认这是本次返回的候选？",
    detail:[
      order.provider+" · "+order.accountLabel+" · "+order.model,
      "账户 "+order.accountId+"，结算范围 "+order.billingScope,
      "本机请求 "+order.requestId,
      "服务商回执 "+order.responseId,
      "本机预占上限 $"+(order.boundMicrosUsd/1e6).toFixed(6),
      "只记录你已核对这笔回执，保留原预占和累计上限。此操作不核销赠金，不确认实际扣款，不授权新的请求。",
    ].join("\n"),
    buttons:["取消","已核对这笔回执"],cancelId:0,defaultId:0,
  });
  return choice.response===1;
}
