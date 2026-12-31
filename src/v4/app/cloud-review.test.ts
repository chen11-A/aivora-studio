import {expect,it} from "vitest";
import {planHash} from "./cloud-review";
import type {ContinuationPlan} from "../production/continuation";
import {guardedTransport, type CloudGatewayContext} from "./cloud-gateway";

it("binds approval to ordered hashes, text, stage and route even at the same input count",()=>{
  const ref=(sha256:string)=>({sha256,mimeType:"image/png" as const,bytes:new Uint8Array([1])});
  const plan:ContinuationPlan={shotId:"a",prompt:"door",references:[ref("a"),ref("b")],mode:"references",
    referenceCandidateIds:["x","y"],revisionCardIds:[],durationSeconds:4,aspectRatio:"16:9",
    studioBasis:"A",continuityMode:"camera-switch"};
  const approved=planHash(plan,"route");
  for(const patch of [{references:[ref("a"),ref("c")]},{references:[...plan.references].reverse()},
    {prompt:"changed"},{studioBasis:"B"},{durationSeconds:6}])
    expect(planHash({...plan,...patch},"route")).not.toBe(approved);
  expect(planHash(plan,"other")).not.toBe(approved);
});

it("does not submit after a queued revision change or expiry",async()=>{
  let sent=0;
  const ctx={now:()=>10,transport:async()=>{sent++;return Response.json({});},
    assertCurrent:async()=>{throw Error("作品修订已变更");}} as unknown as CloudGatewayContext;
  await expect(guardedTransport(ctx,"video","old",20)("offline",{method:"POST"})).rejects.toThrow("修订");
  await expect(guardedTransport({...ctx,assertCurrent:async()=>{}},"video","old",10)("offline",{method:"POST"})).rejects.toThrow("失效");
  expect(sent).toBe(0);
});
