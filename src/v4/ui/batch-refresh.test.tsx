// @vitest-environment happy-dom
import * as React from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { DesktopResponse, Snapshot } from "../app/contracts";
import { BatchPanel } from "./TakePanel";
import { acceptsProjectRefresh } from "./project-refresh";

const snapshot={
  project:{id:"film"}, revision:8,
  film:{adoptedProposalId:"proposal",scriptRevision:"script",outline:{id:"outline",scriptRevision:"script"},
    proposals:[{id:"proposal",scriptRevision:"script",outlineId:"outline",shots:[{id:"shot",title:"抽信"}]}]},
  production:{takeSelections:[],jobs:[]},
} as unknown as Snapshot;
const owner={directory:"copyA",instanceKey:"dbA",snapshot};

it("accepts new candidates in the same physical project, never a late or switched response",()=>{
  expect(acceptsProjectRefresh(owner,{...owner,snapshot:{...snapshot,revision:11}})).toBe(true);
  expect(acceptsProjectRefresh(owner,{...owner,snapshot:{...snapshot,revision:7}})).toBe(false);
  expect(acceptsProjectRefresh(owner,{...owner,directory:"copyB"})).toBe(false);
  expect(acceptsProjectRefresh(owner,{...owner,instanceKey:"dbB"})).toBe(false);
  expect(acceptsProjectRefresh(owner,{...owner,instanceKey:undefined})).toBe(false);
  expect(acceptsProjectRefresh(owner,{...owner,snapshot:{...snapshot,project:{...snapshot.project,id:"other"}}})).toBe(false);
  expect(acceptsProjectRefresh(undefined,owner)).toBe(false);
});

it("routes the approved review through the main project updater and displays a failed action",async()=>{
  const scope={projectId:"film",revision:8};
  const request=vi.fn(async():Promise<DesktopResponse>=>({kind:"batchReview",review:{
    ...scope, digest:"digest",canDispatch:true,funding:"tier2_isolated_grant",
    jobs:[{id:"job",shotId:"shot",referenceCandidateIds:[],scriptRevision:"script",proposalId:"proposal",outlineId:"outline"}],
  }}));
  const act=vi.fn(async()=>{throw Error("回片待核对");});
  const previous=window.aivoraV4;
  window.aivoraV4={request};
  const container=document.createElement("div");
  document.body.append(container);
  const root=createRoot(container);
  vi.stubGlobal("React",React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const click=async(label:string)=>React.act(async()=>{
    const button=Array.from(container.querySelectorAll("button")).find(b=>b.textContent===label);
    if(!button)throw Error("没有找到"+label);
    button.click();
  });
  try{
    await React.act(async()=>root.render(React.createElement(BatchPanel,{snapshot,shotIds:["shot"],busy:false,act})));
    await click("选择尚未采用的镜头");
    await click("审查所选批次");
    await click("批准本批次并立即发送");
    expect(request).toHaveBeenCalledTimes(1);
    expect(act).toHaveBeenCalledTimes(1);
    expect(act).toHaveBeenCalledWith({kind:"authorizeBatch",...scope,digest:"digest"},"批次回片核对");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("回片待核对");
    expect(container.querySelector('[data-testid="batch-review"]')).toBeNull();
  }finally{
    await React.act(async()=>root.unmount());
    container.remove();
    window.aivoraV4=previous;
    vi.unstubAllGlobals();
  }
});
