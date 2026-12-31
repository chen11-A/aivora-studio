import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasProviderTaskAdapter, isModelTask, listedRouteChoices, modelTasks, routeDraftReason,
  type AccountView, type RouteView } from "./provider-settings-contract";
import { ProviderSettingsStore } from "./provider-settings";

vi.mock("electron",()=>({safeStorage:{
 isEncryptionAvailable:()=>false,
 getSelectedStorageBackend:()=>{throw Error("fixture must not use native credentials");},
 encryptString:()=>{throw Error("fixture must not encrypt credentials");},
 decryptString:()=>{throw Error("fixture must not decrypt credentials");},
}}));
afterEach(()=>vi.unstubAllGlobals());

const google: AccountView = {
 scope:{provider:"google",accountId:"g",credentialRevision:"current-g",billingScope:"unverified",remoteProjectId:"fixture"},
 label:"Google fixture",models:[{id:"unclassified-model",version:null,methods:[],status:"listed-only"}],checkedAt:100,
};
const openai: AccountView = {
 scope:{provider:"openai",accountId:"o",credentialRevision:"current-o",billingScope:"unverified",remoteProjectId:"fixture"},
 label:"OpenAI fixture",models:[{id:"unclassified-model",version:null,methods:[],status:"listed-only"}],checkedAt:100,
};
const accounts=[google,openai];
function draft(task:RouteView["task"],account:AccountView):RouteView {
 return {task,accountId:account.scope.accountId,credentialRevision:account.scope.credentialRevision,modelId:"unclassified-model"};
}

describe("provider route preferences are listed-only, restricted to implemented adapter families",()=>{
 it("uses the same provider/task choice helper for every task without guessing from model names or listings",()=>{
  expect(modelTasks.filter(task=>hasProviderTaskAdapter("google",task))).toEqual(["director","image","video","voice","speech-alignment"]);
  expect(modelTasks.filter(task=>hasProviderTaskAdapter("openai",task))).toEqual(["director","image","vision"]);
  expect(isModelTask("vision")).toBe(true);expect(isModelTask("unknown")).toBe(false);
  expect(hasProviderTaskAdapter("unknown","vision")).toBe(false);expect(hasProviderTaskAdapter("google","unknown")).toBe(false);
  expect(listedRouteChoices(accounts,"vision").map(item=>item.account.scope.accountId)).toEqual(["o"]);
  expect(listedRouteChoices(accounts,"director").map(item=>item.account.scope.accountId)).toEqual(["g","o"]);
  expect(listedRouteChoices(accounts,"video").map(item=>item.account.scope.accountId)).toEqual(["g"]);
  expect(listedRouteChoices(accounts,"speech-alignment").map(item=>item.account.scope.accountId)).toEqual(["g"]);
  expect(listedRouteChoices(accounts,"image").every(item=>item.model.status==="listed-only")).toBe(true);
  expect(routeDraftReason(accounts,draft("vision",google),101)).toContain("尚无该任务适配器");
  expect(routeDraftReason(accounts,draft("vision",openai),101)).toBeNull();
  expect(routeDraftReason(accounts,draft("vision",openai),100+1_800_000)).toContain("过期");
  expect(routeDraftReason(accounts,draft("vision",openai),99)).toContain("过期");
  expect(routeDraftReason(accounts,{...draft("director",google),credentialRevision:"old"},101)).toContain("修订");
  expect(routeDraftReason(accounts,{...draft("director",google),modelId:"removed-from-list"},101)).toContain("未列出");
  expect(routeDraftReason(accounts,{...draft("director",google),accountId:"missing"},101)).toContain("不存在");
 });
 it("preserves incompatible saved drafts, rejects unimplemented route selection, and changes only the explicitly selected route",async()=>{
  const root=await mkdtemp(join(tmpdir(),"aivora-provider-settings-"));
  const path=join(root,"settings.json");
  const original=[draft("director",google),draft("video",openai),draft("voice",openai),draft("image",openai)];
  const state={version:1,accounts:accounts.map(account=>({...account,checkedAt:Date.now(),
    models:[...account.models,{...account.models[0]!,id:account===google?"gemini-omni-1.2-flash":"gpt-4.1-mini"}],keyCipher:"fixture-not-a-real-key"})),routes:original};
  const fetch=vi.fn(()=>{throw Error("unexpected live query");});vi.stubGlobal("fetch",fetch);
  try{
   await writeFile(path,JSON.stringify(state));const before=await readFile(path);
   const store=new ProviderSettingsStore(path);
   const loaded=await store.request({kind:"providerSettings"});
   expect(loaded.routes).toEqual(original); expect(loaded.canDispatch).toBe(false);
   expect(JSON.stringify(loaded)).not.toContain("fixture-not-a-real-key");
   expect(routeDraftReason(loaded.accounts,loaded.routes[1]!)).toContain("尚无该任务适配器");
   for(const task of ["video","voice","speech-alignment"] as const){
    await expect(store.request({kind:"chooseProviderRoute",task,accountId:"o",modelId:"unclassified-model"})).rejects.toThrow("适配器");
   }
   await expect(store.request({kind:"chooseProviderRoute",task:"vision",accountId:"g",modelId:"unclassified-model"})).rejects.toThrow("适配器");
   await expect(store.request({kind:"chooseProviderRoute",task:"vision",accountId:"o",modelId:"not-listed"})).rejects.toThrow("模型列表");
   await expect(store.request({kind:"chooseProviderRoute",task:"vision",accountId:"o",modelId:"unclassified-model"})).rejects.toThrow("兼容性待核");
   await expect(store.request({kind:"chooseProviderRoute",task:"video",accountId:"g",modelId:"unclassified-model"})).rejects.toThrow("兼容性待核");
   expect(await readFile(path)).toEqual(before);
   const chosen=await store.request({kind:"chooseProviderRoute",task:"vision",accountId:"o",modelId:"gpt-4.1-mini"});
   expect(chosen.routes).toEqual([...original,{...draft("vision",openai),modelId:"gpt-4.1-mini"}]);
   expect(chosen.canDispatch).toBe(false);expect(chosen.accounts.flatMap(item=>item.models).every(model=>model.status==="listed-only")).toBe(true);
   const fixed=await store.request({kind:"chooseProviderRoute",task:"video",accountId:"g",modelId:"gemini-omni-1.2-flash"});
   expect(fixed.routes.filter(item=>item.task!=="video")).toEqual(chosen.routes.filter(item=>item.task!=="video"));
   expect(fixed.routes.find(item=>item.task==="video")).toEqual({...draft("video",google),modelId:"gemini-omni-1.2-flash"});
   const cleared=await store.request({kind:"clearProviderRoute",task:"voice"});
   expect(cleared.routes).toEqual(fixed.routes.filter(item=>item.task!=="voice"));
   const reopened=await new ProviderSettingsStore(path).request({kind:"providerSettings"});
   expect(reopened).toEqual(cleared);expect(fetch).not.toHaveBeenCalled();
  }finally{await rm(root,{recursive:true,force:true});}
 });
});
