// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {HandoffEditor} from "./HandoffEditor";

it("在同一原帧对照疑点和取景，保护区标示首末帧，切换显示不改草稿",async()=>{
  vi.stubGlobal("React",React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
  const host=document.createElement("div");
  document.body.append(host);
  const root=createRoot(host);
  const render=vi.fn(),invalidate=vi.fn();
  const draft={revealEnd:21,reactionStart:61,protectFrom:21,protectTo:61,riskFrom:66,
    detail:{x:420,y:354,width:640,height:360},listener:{x:0,y:0,width:800,height:450}};
  const input={draft,track:{width:1280,height:720,fps:24,frames:96},notes:[],url:"blob:fixture"};
  const press=async(label:string)=>{
    const button=Array.from(host.querySelectorAll("button")).find(b=>b.textContent===label);
    expect(button).toBeDefined();
    await React.act(async()=>{button!.click();});
  };
  const frame=()=>host.querySelector("output")?.textContent;
  const box=()=>host.querySelector('[data-testid="handoff-crop"]');
  try{
    await React.act(async()=>root.render(<HandoffEditor input={input} disabled={false} render={render} invalidate={invalidate}/>));
    await press("看疑点 66");
    expect(frame()).toContain("原片 66 · 反应");
    expect(box()).not.toBeNull();
    await press("隐藏取景框看原图");
    expect(box()).toBeNull();
    expect(frame()).toContain("原片 66");
    await press("显示取景框");
    expect(box()).not.toBeNull();
    await press("看保护首帧");
    expect(frame()).toContain("原片 21 · 全画幅 · 保护中");
    await press("看保护末帧");
    expect(frame()).toContain("原片 60 · 全画幅 · 保护中");
    expect(box()).toBeNull();
    expect(invalidate).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    await press("按当前取景本机试剪");
    expect(render).toHaveBeenCalledWith(draft);
  }finally{
    await React.act(async()=>root.unmount());
    host.remove();vi.unstubAllGlobals();
  }
});
