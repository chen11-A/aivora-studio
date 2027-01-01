import {randomUUID} from "node:crypto";
import {afterEach,beforeEach,expect,it} from "vitest";
import {digest,markPaidApproval,requestId,type PreparedRequest} from "./contracts";
import {RuntimeStore} from "./runtime-store";
import {assertIndependentSubmission,bindIndependent,inspectIndependent,type WorkContext,type Work} from "./independent-work";

let store:RuntimeStore;
beforeEach(()=>{store=new RuntimeStore(":memory:");});
afterEach(()=>store.close());

function prepare(work:Work,projectId="new",body=JSON.stringify(work)){
  const video=work.kind==="video";
  const attemptId=randomUUID();
  const raw:Omit<PreparedRequest,"id">={
    scope:{provider:video?"google":"openai",accountId:"account",credentialRevision:"1",billingScope:"unverified",
      remoteProjectId:"remote",model:"test",modelVersion:"test",apiVersion:video?"v1beta":"v1"},
    task:video?"video":"director",body,attemptId,
    target:{projectId,targetId:work.kind==="video"?work.shotId+":"+attemptId:"writer:"+work.round,revision:"1"},
  };
  return {...raw,id:requestId(raw)};
}
function credit(r:PreparedRequest){
  return markPaidApproval({funding:"explicit-paid-once",requestId:r.id,proofId:"tier3-single-override:account:"+r.id,
    paidProvider:r.scope.provider!,billingScope:"unverified",expiresAt:Date.now()+30000,
    boundMicrosUsd:100,availableMicrosUsd:100});
}
const first:Work={kind:"writer",round:1};
const second:Work={kind:"writer",round:2};
const third:Work={kind:"writer",round:3};
const movie:Work={kind:"video",shotId:"shot:1"};
function context(work:Work,old=""):WorkContext{
  return {work,owns:id=>id!==old,written:(id,resp,n)=>resp==="response"+n&&!!id,grantOnly:()=>false};
}
function quote(ctx:WorkContext,request=prepare(ctx.work)){
  const hold=inspectIndependent(store.ledger.database,request,ctx);
  const t={ctx,request,hold,amount:100,expiresAt:Date.now()+30000};
  const proof=credit(request);
  bindIndependent(proof,t);
  return {proof,t};
}
function oldOrder(){
  const old=prepare(movie,"old","other content");
  store.ledger.reserve(old,credit(old));
  store.ledger.finish(old.id,"uncertain",null);
  return old;
}
it("keeps an uncertain foreign order held across three independently approved rounds and a video",()=>{
  const old=oldOrder();
  const before=store.ledger.find(old.id);
  for(const work of [first,second,third,movie]){
    const ctx=context(work,old.id);
    const {proof,t}=quote(ctx);
    expect(t.hold.heldMicrosUsd).toBe(100*t.hold.count);
    store.ledger.reserve(t.request,proof);
    assertIndependentSubmission(store.ledger.database,t);
    if(work.kind==="writer"){
      store.ledger.finish(t.request.id,"candidate","response"+work.round,digest("validated"));
      expect(()=>quote(ctx,prepare(work,"new","different"))).toThrow();
    }
  }
  expect(store.ledger.find(old.id)).toEqual(before);
  expect(store.ledger.scopeUsage("unverified")).toEqual({heldMicrosUsd:500,settledMicrosUsd:0});
});
it("preserves the cost of a rejected review pair and only permits a changed revision",()=>{
  const chain:string[]=[];
  for(const work of [first,second,third]){
    const {t,proof}=quote(context(work));
    store.ledger.reserve(t.request,proof);
    store.ledger.finish(t.request.id,"candidate","response"+work.round,digest("validated"));
    chain.push(t.request.id);
  }
  const ctx={...context(second),retired:(id:string)=>chain.slice(1).includes(id)};
  expect(()=>quote(ctx)).toThrow("相同请求");
  const {t,proof}=quote(ctx,prepare(second,"new","different confirmed revision"));
  store.ledger.reserve(t.request,proof);
  assertIndependentSubmission(store.ledger.database,t);
  expect(store.ledger.scopeUsage("unverified").heldMicrosUsd).toBe(400);
});
it("requires a claimed video for a different shot and never authorizes a repeated target",()=>{
  const {proof,t}=quote(context(movie));
  const r=t.request;
  store.ledger.reserve(r,proof);
  const contextJson=JSON.stringify({projectId:"new",jobId:r.attemptId,basis:{shotId:"shot:1"},requestHash:digest(r.body)});
  store.ledger.database.prepare("INSERT INTO provider_video_context VALUES (?,?)").run(r.id,contextJson);
  store.ledger.recordVideo(r.id,"video1","completed");
  const receipt=store.stageCompletedReceipt({requestId:r.id,responseId:"video1",projectId:"new",task:"video",
    targetId:"shot:1",basis:{},payload:{},mediaSha256:digest("clip")});
  const different=context({kind:"video",shotId:"shot:2"});
  expect(()=>quote(different)).toThrow();
  store.markReceiptClaimed(receipt.receiptId);
  expect(()=>quote(context(movie),prepare(movie,"new","changed instruction"))).toThrow();
  expect(()=>quote(different,prepare(different.work,"new",r.body))).toThrow("相同请求");
  const next=quote(different);
  store.ledger.reserve(next.t.request,next.proof);
  assertIndependentSubmission(store.ledger.database,next.t);
  expect(store.ledger.displayUsage().heldMicrosUsd).toBe(200);
});
it("refuses same content, unknown ownership, missing predecessors and grant-only",()=>{
  const old=oldOrder();
  const ctx=context(movie,old.id);
  expect(()=>quote(ctx,prepare(movie,"new",old.body))).toThrow("相同请求");
  expect(()=>quote(context(first))).toThrow();
  expect(()=>quote(context(second,old.id))).toThrow();
  expect(()=>quote({...ctx,grantOnly:()=>true})).toThrow();
  store.ledger.database.prepare("DELETE FROM provider_order_origin WHERE request_id=?").run(old.id);
  expect(()=>quote(ctx)).toThrow();
});
it("requires a real prior write and refuses stale holds before reserve and before POST",()=>{
  const db=store.ledger.database;
  const {proof,t}=quote(context(first));
  store.ledger.reserve(t.request,proof);
  expect(()=>quote(context(second))).toThrow();
  store.ledger.finish(t.request.id,"candidate","response1",digest("validated"));
  expect(()=>quote({...context(second),written:()=>false})).toThrow();
  const next=quote(context(second));
  const race=quote(context(second));
  store.ledger.reserve(next.t.request,next.proof);
  expect(()=>store.ledger.reserve(race.t.request,race.proof)).toThrow();
  expect(store.ledger.find(race.t.request.id)).toBeUndefined();
  db.prepare("UPDATE provider_dispatch SET state='uncertain' WHERE request_id=?").run(t.request.id);
  expect(()=>assertIndependentSubmission(db,next.t)).toThrow();
});
it("rejects expired one-shot tickets without spending or releasing prior holds",()=>{
  const old=oldOrder();
  const {proof,t}=quote(context(first,old.id));
  t.expiresAt=Date.now()-1;
  expect(()=>store.ledger.reserve(t.request,proof)).toThrow();
  expect(store.ledger.scopeUsage("unverified").heldMicrosUsd).toBe(100);
});
