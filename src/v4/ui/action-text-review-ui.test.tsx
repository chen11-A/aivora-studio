// @vitest-environment happy-dom
import * as React from "react";
import {createRoot} from "react-dom/client";
import {expect,it,vi} from "vitest";
import {OutlinePanel} from "./OutlinePanel";
import type {RevisionEdit,Snapshot} from "../app/contracts";

it("shows exact unextracted action ranges after a real draft edit without blocking author confirmation",async()=>{
 const source="她去门边找钥匙。口袋是空的。她只好翻窗出去。";
 const snapshot={project:{scriptText:source},film:{scriptRevision:"r"},production:{activeEpisodeId:"e"},
  episodes:[{id:"e",title:"第1集"}],scenes:[]} as unknown as Snapshot;
 const edit=vi.fn<(command:RevisionEdit,description:string)=>void>();
 const container=document.createElement("div");document.body.append(container);const root=createRoot(container);
 vi.stubGlobal("React",React);vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);
 const warning=()=>container.querySelector("[data-testid=action-text-review]")?.textContent;
 try{
  await React.act(async()=>root.render(React.createElement(OutlinePanel,{snapshot,busy:false,edit})));
  expect(warning()).toBeUndefined();
  const input=container.querySelector<HTMLInputElement>('input[aria-label="节拍 1 内容"]')!;
  expect(input.value).toBe(source);
  const change=async(value:string)=>React.act(async()=>{
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,value);
   input.dispatchEvent(new Event("input",{bubbles:true}));
  });
  await change(source.slice(0,8));
  expect(warning()).toContain("[8, 22)");
  expect(warning()).toContain("口袋是空的。她只好翻窗出去。");
  expect(warning()).toContain("不能据此认定漏拍");
  const confirm=Array.from(container.querySelectorAll("button")).find(b=>b.textContent==="确认故事节拍")!;
  expect(confirm.disabled).toBe(false);
  await React.act(async()=>confirm.click());
  expect(edit).toHaveBeenLastCalledWith(expect.objectContaining({type:"setFilmOutline",outline:expect.objectContaining({
   beats:[expect.objectContaining({text:source.slice(0,8),sourceStart:0,sourceEnd:22})]})}),"确认故事节拍");
  await change("她找钥匙未果，从窗出去。");
  expect(warning()).toContain("改写或无法唯一定位");
  expect(warning()).not.toContain("未逐字摘入");
  expect(confirm.disabled).toBe(false);
  await change(source);expect(warning()).toBeUndefined();
 }finally{await React.act(async()=>root.unmount());container.remove();vi.unstubAllGlobals();}
});
