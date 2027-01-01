// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import type {SingleCloudReview} from "../app/contracts";
import {CloudReviewDialog} from "./CloudReviewDialog";

function review(): SingleCloudReview {
  return {projectId:"project",projectTitle:"测试",revision:1,target:"本镜首尾保留 · 两张实帧",
    action:"cloudVideo",digest:"hash",requestId:"order-1",provider:"google",account:"模拟账户",accountId:"account",
    credentialRevision:"key-v1",remoteProjectId:"cloud",billingScope:"pool",model:"model",modelVersion:"v",
    checkedAt:Date.now(),expiresAt:Date.now()+120000,paid:true,ceilingMicrosUsd:100001,priceSource:"模拟费用",
    bodySha256:"body",requestText:"向左拉开",details:"{}",media:[
      {role:"首帧",mimeType:"image/png",sha256:"first",byteLength:20},
      {role:"尾帧",mimeType:"image/png",sha256:"last",byteLength:21}]};
}
it("展示实际双帧单号，改动上限后须重勾，过期或仅赠金阻断不能发送", async()=>{
  vi.stubGlobal("React",React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const decide = vi.fn();
  const render = (data:SingleCloudReview)=>React.act(async()=>{
    root.render(React.createElement(CloudReviewDialog,{key:data.requestId,review:data,decide}));
  });
  const field = (name:string)=>host.querySelector<HTMLInputElement>('[data-testid="cloud-'+name+'"]')!;
  const input = async (next:string)=>React.act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(field("limit"),next);
    field("limit").dispatchEvent(new Event("input",{bubbles:true}));
  });
  try {
    await render(review());
    expect(field("limit").value).toBe("0.100001");
    expect(field("consent").checked).toBe(false);
    expect(field("confirm").disabled).toBe(true);
    expect(host.textContent).toContain("首帧");
    expect(host.textContent).toContain("尾帧");
    expect(host.textContent).toContain("order-1");
    expect(host.querySelector("textarea")?.value).toBe("向左拉开");
    for (const value of ["","0.10","0.1000011","1e2","-1"]) {
      await input(value);
      expect(field("consent").disabled).toBe(true);
      expect(field("confirm").disabled).toBe(true);
    }
    await input("0.100001");
    await React.act(async()=>field("consent").click());
    expect(field("confirm").disabled).toBe(false);
    await input("0.11");
    expect(field("consent").checked).toBe(false);
    expect(field("confirm").disabled).toBe(true);
    expect(decide).not.toHaveBeenCalled();
    await React.act(async()=>field("consent").click());
    await React.act(async()=>field("confirm").click());
    expect(decide).toHaveBeenCalledWith(110000);
    await render({...review(),requestId:"order-extra",separateReview:{
      oldId:"prior",visionId:"vision",heldMicrosUsd:110000,stamp:"verified-by-main"}});
    expect(host.textContent).toContain("0.110000");
    expect(host.textContent).toContain("0.210001");
    await input("0.11");
    expect(field("consent").disabled).toBe(true);
    await React.act(async()=>field("preserve").click());
    await React.act(async()=>field("consent").click());
    expect(field("confirm").disabled).toBe(false);
    await input("0.12");
    expect(field("preserve").checked).toBe(false);
    expect(field("confirm").disabled).toBe(true);
    await render({...review(),requestId:"work",independentWork:{count:3,heldMicrosUsd:1230000,stamp:"verified-work"}});
    expect(host.textContent).toContain("保留全部旧预占");
    expect(field("confirm").disabled).toBe(true);
    await React.act(async()=>field("consent").click());
    expect(field("confirm").disabled).toBe(false);
    await input("0.20");
    expect(field("consent").checked).toBe(false);
    expect(field("confirm").disabled).toBe(true);
    await render({...review(),requestId:"order-2",reason:"仅赠金已启用"});
    expect(field("confirm")).toBeNull();
    expect(host.textContent).toContain("仅赠金");
    await render({...review(),requestId:"order-3",expiresAt:Date.now()});
    expect(field("confirm")).toBeNull();
    expect(host.textContent).toContain("过期");
    await React.act(async()=>field("cancel").click());
    expect(decide).toHaveBeenLastCalledWith();
  } finally {
    await React.act(async()=>root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
