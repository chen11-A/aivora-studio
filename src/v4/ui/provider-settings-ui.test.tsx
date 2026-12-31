// @vitest-environment happy-dom
import * as React from "react";
const {act}=React;
import { createRoot } from "react-dom/client";
import { expect,it,vi } from "vitest";
import { ProviderSettings } from "./ProviderSettings";
import type { ProviderSettingsView } from "../app/provider-settings-contract";
import type { DesktopResponse } from "../app/contracts";

it("shows listed-only OpenAI vision preference and preserves visible incompatible saved draft",async()=>{
 const state:ProviderSettingsView={secureStorage:false,canDispatch:false,accounts:[
  {scope:{provider:"google",accountId:"g",credentialRevision:"1",billingScope:"unverified",remoteProjectId:"fixture"},
   label:"Google fixture",models:[{id:"arbitrary",version:null,methods:[],status:"listed-only"}]},
  {scope:{provider:"openai",accountId:"o",credentialRevision:"1",billingScope:"unverified",remoteProjectId:"fixture"},
   label:"OpenAI fixture",models:[{id:"arbitrary",version:null,methods:[],status:"listed-only"}]},
 ],routes:[{task:"video",accountId:"o",credentialRevision:"1",modelId:"arbitrary"}]};
 const request=vi.fn(async ():Promise<DesktopResponse>=>({kind:"providerSettings",settings:state}));
 window.aivoraV4={request};
 const container=document.createElement("div");document.body.append(container);
 const root=createRoot(container);
 vi.stubGlobal("React",React);Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
 try{
  await act(async()=>{root.render(React.createElement(ProviderSettings,{close:()=>{},canConfigureMedia:true}));});
  const key=()=>container.querySelector<HTMLInputElement>('input[aria-label="API 密钥"]')!;
  await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(key(),"fixture-secret");
    key().dispatchEvent(new Event("input",{bubbles:true}));
  });
  expect(key().value).toBe("fixture-secret");
  const provider=container.querySelector<HTMLSelectElement>('select[aria-label="服务商"]')!;
  await act(async()=>{provider.value="openai";provider.dispatchEvent(new Event("change",{bubbles:true}));});
  expect(key().value).toBe("");
  const select=(name:string)=>container.querySelector<HTMLSelectElement>(`select[aria-label="${name} 模型"]`)!;
  expect(Array.from(select("视觉观察").options).slice(1).map(option=>option.text)).toEqual(["OpenAI fixture · arbitrary（仅目录）"]);
  const video=select("视频生成");
  expect(video.value).toBe("saved-incompatible");
  expect(video.selectedOptions[0]?.disabled).toBe(true);
  expect(video.selectedOptions[0]?.text).toContain("此供应商尚无该任务适配器");
  expect(Array.from(video.options).filter(option=>!option.disabled&&option.value).map(option=>option.text)).toEqual(["Google fixture · arbitrary（仅目录）"]);
  expect(container.textContent).toContain("保留旧路由草稿");
  expect(container.textContent).toContain("远程派发已关闭");
  expect(request.mock.calls).toHaveLength(1);
 }finally{await act(async()=>root.unmount());container.remove();Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:false});vi.unstubAllGlobals();}
});
