import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeStore, OMNI_MODEL_ID, type PreparedRequest, executeOpenAiText, prepareOpenAiRequest } from "../providers";
import { digest } from "../providers/contracts";
import { canonicalJson } from "../core/json";
import type { Snapshot } from "./contracts";
import type { ProviderSettingsStore } from "./provider-settings";
import { bindVideoReturn, withVideoOrder } from "./video-order";
import { executeOrder, listProjectOrders, type OrderHost } from "./order-service";

vi.mock("../media",async importOriginal=>({
  ...await importOriginal<typeof import("../media")>(),
  probeMedia: vi.fn(async()=>({kind:"video",video:{},durationTick:960000})),
}));

const owner={projectId:"film",revision:8,instanceKey:"instance-A"};
const shot={shotId:"shot:18",outlineId:"outline",proposalId:"director",scriptRevision:"script"};
const target={projectId:owner.projectId,targetId:"shot:18:job",
  revision:digest(canonicalJson({...shot,mode:"text",refShas:[]}))};
const snapshot={project:{id:"film"},revision:owner.revision,film:{scriptRevision:"script",
  adoptedProposalId:"director",outline:{id:"outline",scriptRevision:"script"},
  proposals:[{id:"director",outlineId:"outline",scriptRevision:"script",shots:[{id:shot.shotId}]}]},
  production:{takeSelections:[]}} as unknown as Snapshot;
const scope={provider:"google" as const,billingScope:"unverified",remoteProjectId:"project",
  accountId:"account",credentialRevision:"one",model:OMNI_MODEL_ID,modelVersion:OMNI_MODEL_ID,apiVersion:"v1beta" as const};
const query={...owner,kind:"queryVideoOrder" as const,requestId:"video1",responseId:"original1"};
let root:string,store:RuntimeStore;
const transport=vi.fn(async(_url:string,_init:RequestInit)=>Response.json({
  id:"original1",model:OMNI_MODEL_ID,status:"completed",steps:[{type:"model_output",content:[
    {type:"video",mime_type:"video/mp4",data:Buffer.from("0000ftyp000000000000").toString("base64")},
  ]}],
}));
const confirm=vi.fn(async()=>true);

function host():OrderHost{
  return {
    ctx:{runtimeStore:store,stagingRoot:root,transport,
      providerSettings:{resolveCredentialForScope:()=>"test-double"} as unknown as ProviderSettingsStore},
    tools:{ffmpegPath:"unused",ffprobePath:"unused"},
    send:async()=>({kind:"project",directory:root,snapshot}),
    instance:()=>owner.instanceKey,owns:()=>true,confirm,
  };
}
function prepare(id="video1"):PreparedRequest {
  return {id,task:"video",scope,target,attemptId:"job",body:canonicalJson({
    response_format:{type:"video",duration:"4s",resolution:"720p",aspect_ratio:"16:9",delivery:"uri"},
  })};
}
function reserve(id="video1") {
  const req=prepare(id);
  const {credit}=store.authorizeRequest(req,"video",{durationSec:4},{singleRequestOverrideId:req.id});
  store.ledger.reserve(req,credit);
  bindVideoReturn(store,req,{projectId:owner.projectId,revision:owner.revision,jobId:"job",
    basis:{...shot,referenceCandidateIds:[]},mode:"text",sent:[],selected:[],continuityMode:"cross-scene",
    requestHash:digest(req.body)});
  return credit.boundMicrosUsd;
}
function reopen(){
  store.close();
  store=new RuntimeStore(join(root,"runtime.sqlite"));
}
beforeEach(()=>{
  transport.mockClear();confirm.mockClear();
  root=mkdtempSync(join(tmpdir(),"v4-order-"));
  store=new RuntimeStore(join(root,"runtime.sqlite"));
  store.setPolicy({grantOnlyMode:false});
  store.saveAccount({scope,label:"fixture",keyCipher:"unused",checkedAt:Date.now(),grantCeilingMicrosUsd:0,
    models:[{id:OMNI_MODEL_ID,status:"listed-only",methods:[],version:null}],fundingTier:"tier3_unverified"});
  store.setRoute({task:"video",accountId:scope.accountId,credentialRevision:"one",modelId:OMNI_MODEL_ID});
});
afterEach(()=>{store.close();rmSync(root,{recursive:true,force:true});});

describe("desktop order review and original-ID recovery",()=>{
  it("reopens a truncated vision order with a local reason, no response text and no new approval",async()=>{
    const model="gpt-4.1-mini";
    const vision={...scope,provider:"openai",accountId:"vision",apiVersion:"v1",model,modelVersion:model} as const;
    store.saveAccount({scope:vision,label:"offline",keyCipher:"unused",fundingTier:"tier3_unverified",
      grantCeilingMicrosUsd:0,models:[]});
    const now=Date.now();
    const cap={scope:vision,task:"vision",visionImages:true,status:"verified",checkedAt:now,
      expiresAt:now+60_000,sourceUrl:"https://example.invalid/models"} as const;
    const bytes=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/t2sAAAAASUVORK5CYII=","base64");
    const req=prepareOpenAiRequest(cap,target,"vision-only",{task:"vision",prompt:"private-prompt",maxOutputTokens:100,
      schema:{type:"object",additionalProperties:false},images:[{mimeType:"image/png",sha256:digest(bytes),bytes}]},now);
    const {approval,credit}=store.authorizeRequest(req,"vision",{referenceImageCount:1},{singleRequestOverrideId:req.id,now});
    transport.mockResolvedValueOnce(Response.json({id:"resp_partial",model,status:"incomplete",
      incomplete_details:{reason:"max_output_tokens"},output:[{text:"private-output"}]},
      {headers:{"x-request-id":"req_partial"}}));
    const run=()=>executeOpenAiText(req,{ledger:store.ledger,transport,approval,timeoutMs:1000,now:()=>now,
      resolveCredential:()=>"fixture-secret",verifyCreditOnly:()=>credit,currentCapability:()=>cap,currentTarget:()=>target},v=>v);
    await expect(run()).rejects.toThrow("输出上限");
    reopen();
    expect(listProjectOrders(store,owner.projectId,()=>false)).toEqual([]);
    const list=await executeOrder({...owner,kind:"listOrders"},host());
    expect(list).toMatchObject({kind:"orderList",orders:[{requestId:req.id,responseId:"req_partial",state:"uncertain",
      failureCode:"max_output_tokens",note:expect.stringMatching(/输出上限.*费用待核.*不自动重发/),canReview:false,canQuery:false}]});
    expect(JSON.stringify([list,store.ledger.find(req.id)])).not.toMatch(/private-prompt|private-output|fixture-secret|data:image/);
    await expect(executeOrder({...owner,kind:"reviewPaidOrder",requestId:req.id,responseId:"req_partial"},host())).rejects.toThrow("核对");
    await expect(run()).rejects.toThrow("重复");
    expect(store.ledger.pendingForApproval(vision.billingScope,"openai")).toEqual({held:credit.boundMicrosUsd,pending:1});
    expect(transport).toHaveBeenCalledTimes(1);

    // A newer, unknown code or a pre-migration ledger is not evidence of a specific failure.
    store.ledger.database.exec("UPDATE provider_dispatch SET openai_failure_code='private-unknown'");
    const unknown=listProjectOrders(store,owner.projectId,()=>true)[0]!;
    expect(unknown.failureCode).toBeUndefined();
    expect(unknown.note).toContain("待核对");
    expect(JSON.stringify(unknown)).not.toContain("private-unknown");
    store.ledger.database.exec("ALTER TABLE provider_dispatch DROP COLUMN openai_failure_code");
    reopen();
    expect(store.ledger.find(req.id)?.openai_failure_code).toBeNull();
    expect(listProjectOrders(store,owner.projectId,()=>true)[0]).toEqual(unknown);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("resumes after restart with GET only, stages once, requires user review, retains cumulative holds",async()=>{
    const first=reserve();
    store.ledger.recordVideo("video1","original1","in_progress");
    reopen();
    expect(listProjectOrders(store,"film",()=>true)[0]).toMatchObject({canReview:false,canQuery:true});
    await expect(executeOrder(query,host())).resolves.toMatchObject({kind:"project"});
    expect(transport.mock.calls.map(([url,init])=>[url,init.method])).toEqual([
      ["https://generativelanguage.googleapis.com/v1beta/interactions/original1","GET"],
    ]);
    expect(store.listUnclaimedReceipts("film")).toHaveLength(1);
    const receipt=store.listUnclaimedReceipts("film")[0]!;
    expect(JSON.parse(receipt.payloadJson)).toMatchObject({kind:"video-candidate",jobId:"job",basis:shot});
    const review={...query,kind:"reviewPaidOrder" as const};
    await expect(executeOrder(review,host())).rejects.toThrow(/核对/);
    store.markReceiptClaimed(receipt.receiptId);
    await expect(executeOrder(query,host())).rejects.toThrow(/关闭/);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(()=>reserve("video2")).toThrow(/未核销/);
    confirm.mockResolvedValueOnce(false);
    await executeOrder(review,host());
    expect(()=>reserve("video2")).toThrow(/未核销/);
    await executeOrder(review,host());
    reopen();
    expect(store.ledger.pendingForApproval("unverified","google").held).toBe(0);
    expect(store.ledger.pendingForApproval("unverified").held).toBe(first);
    expect(()=>store.ledger.settle("video1",()=>null)).toThrow(/赠金/);
    expect(()=>reserve()).toThrow(/重复/);
    expect(()=>store.authorizeRequest(prepare("video2"),"video")).toThrow(/逐笔/);
    const second=reserve("video2");
    expect(store.ledger.displayUsage()).toEqual({heldMicrosUsd:first+second,settledMicrosUsd:0});
    await expect(executeOrder(review,host())).rejects.toThrow(/核对/);
  });

  it.each(["uncertain","stale","missing","stopped","legacy","revision","billing","identity","remote","instance","duplicate"])(
    "keeps %s blocked without a GET or a new purchase", async scenario=>{
      reserve();
      if(scenario!=="missing")store.ledger.recordVideo("video1","original1","in_progress");
      if(scenario==="uncertain"||scenario==="stale")store.ledger.finish("video1",scenario,"original1");
      if(scenario==="stopped")store.ledger.stopVideo("video1");
      if(scenario==="legacy")store.ledger.database.exec("DELETE FROM provider_video_context");
      if(scenario==="billing")store.ledger.database.exec("UPDATE provider_dispatch SET bound_micros_usd=1");
      if(scenario==="identity")store.ledger.database.exec("UPDATE provider_accounts SET credential_revision='other'");
      const service=host();
      const run=()=>executeOrder({...query,revision:scenario==="revision"?10:8,
        responseId:scenario==="remote"?"another":query.responseId},{...service,owns:()=>scenario!=="instance"});
      if(scenario==="duplicate")await withVideoOrder("video1",async()=>{await expect(run()).rejects.toThrow();});
      else await expect(run()).rejects.toThrow();
      await expect(executeOrder({...query,kind:"reviewPaidOrder"},service)).rejects.toThrow();
      expect(transport).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(store.ledger.pendingForApproval("unverified","google").held).toBeGreaterThan(0);
    });
  it("rechecks the snapshot after retrieval and retains the original number if persistence fails",async()=>{
    reserve();
    store.ledger.recordVideo("video1","original1","in_progress");
    const h=host();
    const response=await executeOrder(query,{...h,send:async()=>({kind:"project",directory:root,
      snapshot:transport.mock.calls.length?{...snapshot,revision:9}:snapshot})}).catch(()=>undefined);
    expect(response).toBeUndefined();
    expect(store.listUnclaimedReceipts("film")).toHaveLength(0);
    expect(store.ledger.find("video1")?.state).toBe("submitting");
    expect(store.ledger.video("video1")?.interaction_id).toBe("original1");
    expect(transport.mock.calls.map(([,init])=>init.method)).toEqual(["GET"]);
  });
});
