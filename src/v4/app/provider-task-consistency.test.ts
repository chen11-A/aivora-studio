import { describe, expect, it, vi } from "vitest";
import { RuntimeStore } from "../providers/runtime-store";
import { ProviderSettingsStore } from "./provider-settings";
import {
  compatibleRouteChoices, compatibleRouteDraftReason, isRouteDispatchReady,
  type AccountView, type ModelTask, type RouteView,
} from "./provider-settings-contract";

vi.mock("electron", () => ({safeStorage: {}}));
const now = Date.UTC(2026, 11, 12);
function fixture(provider: AccountView["scope"]["provider"], ids: string[]) {
  return {
    scope: {provider, accountId:"fixture", credentialRevision:"1", remoteProjectId:"test", billingScope:"test"},
    label:"fixture", checkedAt:now, fundingTier:"tier1_zero_paid" as const, fundingVerifiedUntil:now+3600000,
    models:ids.map(id=>({id, methods:[] as string[], status:"listed-only" as const, version:null})),
  };
}
const policy = {grantOnlyMode:true, pauseNewDispatches:false};
function route(task:ModelTask, modelId:string):RouteView {
  return {task,modelId,accountId:"fixture",credentialRevision:"1"};
}

describe("task-specific routes",()=>{
  it("uses the same gate even with a funded account and a current listing",()=>{
    const pairs:[ModelTask,string][] = [
      ["director","gemini-2.5-flash"], ["image","gemini-2.5-flash-image"],
      ["video","gemini-omni-1.2-flash"], ["voice","gemini-3.8-flash-tts"],
      ["speech-alignment","gemini-transcribe-1"],
    ];
    const account = fixture("google",pairs.map(([,id])=>id));
    for (const [task,expected] of pairs) {
      expect(compatibleRouteChoices([account],task,now).map(c=>c.model.id)).toEqual([expected]);
      for (const [,id] of pairs) {
        const saved=route(task,id);
        expect(isRouteDispatchReady([account],saved,policy,now).ready).toBe(id===expected);
        expect(compatibleRouteDraftReason([account],saved,now)===null).toBe(id===expected);
      }
    }
    const text = route("director","gemini-2.5-flash");
    expect(compatibleRouteDraftReason([{...account,videoOnly:true}],text,now)).toContain("仅允许视频");
    account.models[0]!.methods=["embedContent"];
    expect(compatibleRouteDraftReason([account],text,now)).toContain("兼容性");
    expect(compatibleRouteChoices([account],"director",now)).toEqual([]);
    expect(compatibleRouteDraftReason([fixture("volcengine",["other-seedance-old"])],route("video","other-seedance-old"),now)).toContain("兼容性");
  });

  it("keeps inherited drafts visible and never writes a rejected route or fetches a replacement",async()=>{
    const store=new RuntimeStore(":memory:");
    const transport=vi.fn(async()=>{throw Error("unexpected provider call");});
    const settings=new ProviderSettingsStore(store,{secureStorageAvailable:()=>false,transport});
    const account={...fixture("openai",["gpt-4o-mini-tts","gpt-4.1-mini","gpt-image-1"]),
      checkedAt:Date.now(),keyCipher:"fixture",grantCeilingMicrosUsd:0};
    const old=route("vision","gpt-4o-mini-tts");
    try {
      store.saveAccount(account);
      store.setRoute(old);
      const view=await settings.request({kind:"providerSettings"});
      expect(view.routes).toEqual([old]);
      expect(view.canDispatch).toBe(false);
      const choose=(task:ModelTask,modelId:string)=>settings.request({kind:"chooseProviderRoute",accountId:"fixture",task,modelId});
      await expect(choose("vision",old.modelId)).rejects.toThrow("兼容性");
      await expect(choose("director","gpt-image-1")).rejects.toThrow("兼容性");
      await expect(choose("image","gpt-4.1-mini")).rejects.toThrow("兼容性");
      await expect(choose("vision","gpt-4o")).rejects.toThrow("未列出");
      expect(store.listRoutes()).toEqual([old]);
      await choose("vision","gpt-4.1-mini");
      store.updateAccountModels(account.scope,account.models,Date.now()-1800001);
      await expect(choose("image","gpt-image-1")).rejects.toThrow("过期");
      expect(store.listRoutes()).toEqual([route("vision","gpt-4.1-mini")]);
      expect(transport).not.toHaveBeenCalled();
    } finally {store.close();}
  });
});
