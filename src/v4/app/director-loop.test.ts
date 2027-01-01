import {it,expect,vi} from "vitest";
import type {SingleCloudReview,Snapshot} from "./contracts";
import type {WriterEntry} from "../story/writer-session";
import {writerBasis} from "../story/writer-session";
import {runDirector,type LoopHost} from "./director-loop";

const input={kind:"autoWriter" as const,projectId:"book",revision:4,brief:"演出两人选择的代价",targetSeconds:30};
function setup(){
  const clock={now:10,seal:"same",cost:100000};
  const orders=new Map([["old","unknown"]]), abort=new AbortController();
  const w={revision:4,project:{id:"book"},episodes:[{id:"a"}],production:{},
    timeline:{width:1920,height:1080,frameRate:{num:30,den:1}},film:{writers:{entries:[]},scriptRevision:"raw"}} as unknown as Snapshot;
  const entries=w.film.writers!.entries;
  let review:SingleCloudReview;
  const rounds:number[]=[];
  const add=(round:1|2|3,id="a"+entries.length)=>{
    const res=round===3?{round,analysis:["看场面"],pass:entries.length>2,blockers:entries.length>2?[]:["缺少交换"]}:
      {round,analysis:["剧情"],shots:[{location:"家",title:"礼盒",cast:["A"],props:[],holderIn:"",holderOut:"",focus:"A",speaker:"",line:"",
      framing:"wide" as const,action:entries.length>2?"拆纸包":"看纸包",start:"进门",end:"坐下",camera:"正面",seconds:4,sourceQuote:"raw",reveal:"",withhold:""}]};
    const entry:WriterEntry={requestId:id,result:res,bodyDigest:id,responseId:"response"+id,createdAt:0,brief:input.brief,targetSeconds:30,
      episodeId:"a",sourceId:"raw",projectBasis:writerBasis(w),parentId:entries.at(-1)?.requestId??null,model:"gpt-4.1"};
    entries.push(entry);
    orders.set(id,id);
  };
  add(1);add(2);
  const snapshot=()=>({kind:"project" as const,directory:"test",snapshot:structuredClone(w)});
  const approve=vi.fn(async()=>true);
  const host:LoopHost={now:()=>clock.now,seal:()=>clock.seal,orders:()=>new Map(orders),approve,async dispatch(r){
    if(r.kind==="snapshot")return snapshot();
    if(r.kind==="cloudWriter"){
      review={...r,projectTitle:"剧本",target:"writer:"+r.round,accountId:"a",account:"a",credentialRevision:"1",
        remoteProjectId:"p",billingScope:"scope",modelVersion:"model1",priceSource:"catalog",requestText:"稿",details:"",
        action:"cloudWriter",requestId:"a"+entries.length,provider:"openai",model:"gpt-4.1",bodySha256:"a"+entries.length,
        checkedAt:1,expiresAt:1200,media:[],digest:"q"+r.round,paid:true,ceilingMicrosUsd:clock.cost,independentWork:{stamp:"keep",count:3,heldMicrosUsd:80}};
      return {kind:"cloudReview",review};
    }
    if(r.kind==="confirmCloud"){
      expect(r.preserveReviewStamp).toBe("keep");
      expect(r.paidLimitMicrosUsd).toBe(review.ceilingMicrosUsd);
      const next=Number(r.digest.at(-1)) as 1|2|3;
      rounds.push(next);add(next,review.requestId);w.revision++;
      return snapshot();
    }
    if(r.kind==="cancelCloud")return {kind:"cancelled"};
    throw Error("多余操作");
  }};
  return {start:()=>runDirector(input,host,abort.signal),host,approve,clock,abort,orders,rounds,entries};
}
it("resumes two paid drafts, reviews, revises and stops on the first passing review",async()=>{
  const x=setup();
  await expect(x.start()).resolves.toMatchObject({kind:"project",snapshot:{revision:7}});
  expect(x.rounds).toEqual([3,2,3]);
  expect(x.approve).toHaveBeenCalledOnce();
  expect(x.approve).toHaveBeenCalledWith(expect.objectContaining({maxSteps:5,oldHeld:80}));
  expect(x.orders.get("old")).toBe("unknown");
});
it("does not submit on cancellation, expired quote or changed account or previous holds",async()=>{
  const x=setup();x.approve.mockResolvedValue(false);expect((await x.start()).kind).toBe("cancelled");
  for(const fault of ["clock","route","order"]){
    const y=setup();
    y.approve.mockImplementation(async()=>{if(fault==="clock")y.clock.now=1200;else if(fault==="route")y.clock.seal="changed";else y.orders.set("old","claimed");return true;});
    await expect(y.start()).rejects.toThrow();
    expect(y.rounds).toEqual([]);
  }
});
it("stops on explicit interrupt, changed receipt or excess cost without sending a second call",async()=>{
  for(const fault of ["stop","bill","receipt"]){
    const x=setup(),dispatch=x.host.dispatch;
    x.host.dispatch=async r=>{
      const out=await dispatch(r);
      if(r.kind==="confirmCloud"&&out.kind==="project"){
        if(fault==="stop")x.abort.abort();
        if(fault==="bill")x.clock.cost=1000001;
        if(fault==="receipt")out.snapshot.film.writers!.entries.at(-1)!.bodyDigest="changed";
      }
      return out;
    };
    if(fault==="stop")await expect(x.start()).resolves.toMatchObject({kind:"project"});
    else await expect(x.start()).rejects.toThrow();
    expect(x.rounds).toEqual([3]);
  }
});