// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DesktopRequest, DesktopResponse, Snapshot } from "../app/contracts";
import { initialFilm } from "../core/film-state";
import { initialProduction } from "../core/production-state";
import { initialStage } from "../core/stage-state";
import { App } from "./App";

it("replaces the footer timeout only after retrieving the original candidate across a revision change",async()=>{
  const snapshot:Snapshot={
    schemaVersion:1,revision:186,canUndo:false,canRedo:false,project:{id:"film",title:"书店",scriptText:""},
    timeline:{version:1,width:640,height:360,frameRate:{num:30,den:1},audioMode:"tracks",tracks:[]},
    episodes:[{id:"ep",title:"一"}],scenes:[],shots:[],assets:[],
    film:initialFilm(""),stage:initialStage(),production:initialProduction("ep"),
  };
  const project={kind:"project",snapshot,directory:"bookstore",instanceKey:"current"} as const;
  const order={requestId:"original",responseId:"remote",accountId:"google",accountLabel:"测试",model:"video",
    task:"video",provider:"google",billingScope:"demo",boundMicrosUsd:410000,state:"pending",paid:true,
    reviewedAt:null,canReview:false,canQuery:true,note:"待查询"};
  const request=vi.fn(async(q:DesktopRequest):Promise<DesktopResponse>=>{
    if(q.kind==="open"||q.kind==="snapshot")return project;
    if(q.kind==="reopen")throw Error("查询或下载未完成");
    if(q.kind==="listOrders")return {...q,kind:"orderList",orders:[order]};
    if(q.kind==="queryVideoOrder")return {...project,snapshot:{...snapshot,revision:187,
      assets:[{id:"asset:original",kind:"video",name:"18",relativePath:"media/18.mp4",sha256:"a".repeat(64),byteLength:10}],
      production:{...snapshot.production,takes:[{id:"take:original",assetId:"asset:original",shotId:"18",
        sourceInTick:0,sourceOutTick:1200000,scriptRevision:snapshot.film.scriptRevision,outlineId:"outline",
        proposalId:"proposal",referenceCandidateIds:[]}]}}};
    throw Error("unexpected request: "+q.kind);
  });
  const before=window.aivoraV4;
  window.aivoraV4={request};
  const host=document.createElement("div");
  document.body.append(host);
  const root=createRoot(host);
  vi.stubGlobal("React",React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const click=async(name:string)=>React.act(async()=>{
    const button=Array.from(host.querySelectorAll("button")).find(b=>b.textContent?.trim()===name);
    if(!button)throw Error(name);
    button.click();
  });
  try{
    await React.act(async()=>root.render(React.createElement(App)));
    await click("打开工程");
    await click("重新打开");
    await click("刷新本机记录");
    expect(host.querySelector("footer .error")?.textContent).toContain("查询或下载未完成");
    await click("仅查询原单并取回视频");
    expect(host.querySelector("footer .error")).toBeNull();
    expect(host.querySelector("footer [role=status]")?.textContent).toContain("已从原单取回视频并加入候选，未自动采用。 · 修订 187");
    expect(request.mock.calls.map(([q])=>q.kind)).toEqual(["open","reopen","snapshot","listOrders","queryVideoOrder"]);
    expect(request).toHaveBeenLastCalledWith({kind:"queryVideoOrder",requestId:"original",responseId:"remote",
      projectId:"film",instanceKey:"current",revision:186});
  }finally{
    await React.act(async()=>root.unmount());
    host.remove();
    window.aivoraV4=before;
    vi.unstubAllGlobals();
  }
});
