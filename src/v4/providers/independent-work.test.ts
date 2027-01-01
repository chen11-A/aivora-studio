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
  const attemptId=work.kind==="cut"?"director-cut-v1":randomUUID();
  const raw:Omit<PreparedRequest,"id">={
    scope:{provider:video?"google":"openai",accountId:"account",credentialRevision:"1",billingScope:"unverified",
      remoteProjectId:"remote",model:"test",modelVersion:"test",apiVersion:video?"v1beta":"v1"},
    task:video?"video":work.kind==="cut"?"vision":"director",body,attemptId,
    target:{projectId,targetId:work.kind==="video"?work.shotId+":"+attemptId:
      work.kind==="cut"?"cut:"+work.basis:"writer:"+work.round,revision:work.kind==="cut"?work.basis:"1"},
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

const cut={kind:"cut",basis:digest("pair")} as const;
const pair=[{shotId:"six",sha256:digest("six")},{shotId:"seven",sha256:digest("seven")}];
function proposedCut(count=12){
  return prepare(cut,"new",JSON.stringify({model:"test",store:false,input:[{role:"user",content:[
    {type:"input_text",text:"cut"},...Array.from({length:count},(_,i)=>({
      type:"input_image",detail:"high",image_url:"data:image/jpeg;base64,/9j/"+i,
    }))]}]}));
}
function claimed(r:PreparedRequest,responseId:string,targetId:string,mediaSha256?:string){
  const receipt=store.stageCompletedReceipt({requestId:r.id,responseId,projectId:"new",task:r.task==="video"?"video":
    r.task==="vision"?"vision":"director",targetId,basis:{},payload:{},...(mediaSha256?{mediaSha256}:{})});
  store.markReceiptClaimed(receipt.receiptId);
}
function cutFixture(){
  const db=store.ledger.database,foreign=new Set<string>(),retired=new Set<string>();
  const ctx=(work:Work):WorkContext=>({work,owns:id=>!foreign.has(id),written:()=>true,
    retired:id=>retired.has(id),grantOnly:()=>false,cutSources:pair});
  // Simulate old, pre-body-index observation records. No project contents are read.
  for(let i=0;i<4;i++){
    const {id,...raw}=prepare(cut,"other","legacy"+i);
    const data={...raw,attemptId:id,target:{projectId:"other",targetId:digest("old"+i),revision:digest("rev"+i)}};
    const r={...data,id:requestId(data)};
    const payment=credit(r);
    db.prepare("INSERT INTO provider_dispatch(request_id,billing_scope,account_id,model,model_version,target_revision,proof_id,bound_micros_usd,state,funding_kind,paid_provider) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(r.id,"unverified","account","test","test",data.target.revision,payment.proofId,100,"uncertain",payment.funding,"openai");
    db.prepare("INSERT INTO provider_order_origin VALUES(?,?,?,?,?,?)")
      .run(r.id,"other","vision",Date.now(),JSON.stringify(data.scope),JSON.stringify(data.target));
    foreign.add(r.id);
  }
  const drafts:string[]=[];
  for(const round of [1,2,3,2,3,2,3] as const){
    const work:Work={kind:"writer",round};
    const r=prepare(work,"new","writer"+drafts.length);
    const {proof}=quote(ctx(work),r);
    store.ledger.reserve(r,proof);
    store.ledger.finish(r.id,"candidate","reply"+drafts.length,digest(r.body));
    claimed(r,"reply"+drafts.length,r.target.targetId);
    drafts.push(r.id);
    if(round===3&&drafts.length<7)drafts.slice(-2).forEach(id=>retired.add(id));
  }
  for(const {shotId,sha256} of pair){
    const work:Work={kind:"video",shotId};
    const {proof,t}=quote(ctx(work)),r=t.request;
    store.ledger.reserve(r,proof);
    db.prepare("INSERT INTO provider_video_context VALUES (?,?)").run(r.id,JSON.stringify({
      projectId:"new",jobId:r.attemptId,basis:{shotId},requestHash:digest(r.body),
    }));
    store.ledger.recordVideo(r.id,shotId,"completed");
    claimed(r,shotId,shotId,sha256);
  }
  return ctx;
}
it("retains thirteen holds, checks all prior receipts and permits one cut per basis",()=>{
  const ctx=cutFixture(),r=proposedCut();
  const {t,proof}=quote(ctx(cut),r);
  expect(t.hold).toMatchObject({count:13,heldMicrosUsd:1300});
  store.ledger.reserve(r,proof);
  assertIndependentSubmission(store.ledger.database,t);
  expect(()=>quote(ctx(cut),r)).toThrow();
  const next=ctx({kind:"video",shotId:"eight"});
  expect(()=>quote(next)).toThrow();
  store.ledger.finish(r.id,"candidate","cut-response",digest("raw"));
  expect(()=>quote(next)).toThrow();
  claimed(r,"cut-response",r.target.targetId);
  expect(()=>quote(next)).toThrow();
  next.cutWritten=(id,response,basis,hash)=>id===r.id&&response==="cut-response"&&basis===cut.basis&&hash===digest("raw");
  expect(quote(next).t.hold.count).toBe(14);
  expect(()=>quote({...next,work:{kind:"video",shotId:"six"}},prepare({kind:"video",shotId:"six"},"new","changed"))).toThrow();
  expect(store.ledger.displayUsage().heldMicrosUsd).toBe(1400);
  const eighth=quote(next),video=eighth.t.request;
  store.ledger.reserve(video,eighth.proof);
  store.ledger.database.prepare("INSERT INTO provider_video_context VALUES (?,?)").run(video.id,JSON.stringify({
    projectId:"new",jobId:video.attemptId,basis:{shotId:"eight"},requestHash:digest(video.body),
  }));
  store.ledger.recordVideo(video.id,"eight","completed");
  claimed(video,"eight","eight",digest("eight"));
  const work={kind:"cut",basis:digest("seven-eight")} as const;
  const secondPair={...ctx(work),cutWritten:next.cutWritten,cutSources:[pair[1]!,{shotId:"eight",sha256:digest("eight")}]};
  const newBody=r.body.replace('"text":"cut"','"text":"seven-eight"');
  const another=prepare(work,"new",newBody);
  expect(()=>quote(secondPair,prepare(work,"new",r.body))).toThrow("相同请求");
  expect(()=>quote({...secondPair,work:cut},prepare(cut,"new",newBody))).toThrow();
  expect(()=>quote({...secondPair,cutWritten:()=>false},another)).toThrow();
  const later=quote(secondPair,another);
  expect(later.t.hold.count).toBe(15);
  store.ledger.reserve(another,later.proof);
  assertIndependentSubmission(store.ledger.database,later.t);
  store.ledger.database.prepare("UPDATE unclaimed_receipts SET claimed_at=NULL WHERE target_id='six'").run();
  expect(()=>assertIndependentSubmission(store.ledger.database,later.t)).toThrow();
});
it("rejects wrong media, missing claims, changed round, new grant restriction and expired approval",()=>{
  const ctx=cutFixture()(cut),r=proposedCut();
  expect(()=>quote(ctx,proposedCut(11))).toThrow();
  expect(()=>quote({...ctx,grantOnly:()=>true},r)).toThrow();
  expect(()=>quote({...ctx,retired:()=>false},r)).toThrow();
  expect(()=>quote({...ctx,cutSources:[pair[0]!,pair[0]!]},r)).toThrow();
  expect(()=>quote({...ctx,cutSources:[pair[0]!,{...pair[1]!,sha256:digest("replacement")}]},r)).toThrow();
  const expired=quote(ctx,r);
  expired.t.expiresAt=0;
  expect(()=>store.ledger.reserve(r,expired.proof)).toThrow();
  const {proof}=quote(ctx,r);
  store.ledger.database.prepare("UPDATE unclaimed_receipts SET claimed_at=NULL WHERE target_id='six'").run();
  expect(()=>store.ledger.reserve(r,proof)).toThrow();
  expect(store.ledger.find(r.id)).toBeUndefined();
});
