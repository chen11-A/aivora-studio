import { expect, it } from "vitest";
import type { VisionRequest, VisionReview } from "./contracts";
import { VisionApprovalSession } from "./vision-review";

const heldReview = {requestId:"prior", responseId:"req_previous", boundMicrosUsd:23_000, totalMicrosUsd:54_000};
const target = { projectId:"story", revision:183, observationId:"cut", frameIds:["a","b"] };
const details: Omit<VisionReview,"digest"> = {
  projectId:"story", revision:183, observationId:"cut", evidenceDigest:"combined",
  requestId:"current", bodySha256:"bytes", expiresAt:120_000, checkedAt:0,
  account:"offline", accountId:"a", remoteProjectId:"b", billingScope:"scope", model:"fixture",
  modelVersion:"1", prompt:"hand", maxOutputTokens:512, paid:true, ceilingMicrosUsd:31_000, priceSource:"fixture",
  heldReview, layout:"frames",
  frames:target.frameIds.map((id,i)=>({id,role:i?"next":"previous",frameIndex:i,sourceTick:i,
    shotId:"shot"+i,takeId:"take"+i})),
  images:target.frameIds.map(id=>({id,sha256:"image"+id,byteLength:44,mimeType:"image/png"})),
};
function preview(quote = details) {
  const session = new VisionApprovalSession();
  const request = {...target,kind:"cloudVision" as const};
  const {digest} = session.begin({...request,phase:"prepare"},0).seal(quote,"route",1);
  const confirm = (acknowledgeHeldRequestId?:string, paidLimitMicrosUsd=54_000, current=quote) => {
    const message:VisionRequest = {...request,phase:"confirm",consent:true,digest,paidLimitMicrosUsd,
      ...(acknowledgeHeldRequestId ? {acknowledgeHeldRequestId} : {})};
    return session.begin(message,2).seal(current,"route",3);
  };
  return confirm;
}
it("retains the old authorization and separately binds the combined ceiling without increasing the new quote",()=>{
  const confirm = preview();
  expect(confirm("prior")).toMatchObject({requestId:"current",ceilingMicrosUsd:31_000,heldReview});
  expect(()=>confirm("prior")).toThrow("已使用");
  expect(()=>preview()()).toThrow("预占确认");
  expect(()=>preview()("different")).toThrow("预占确认");
  const under = preview();
  expect(()=>under("prior",53_999)).toThrow("合计");
  expect(()=>under("prior")).toThrow("已使用");
  expect(()=>preview()("prior",54_000,{...details,heldReview:{...heldReview,responseId:"req_changed"}})).toThrow("已变化");
});
it("rejects invalid arithmetic, reused IDs, a single side and extraneous acknowledgements",()=>{
  expect(()=>preview({...details,heldReview:{...heldReview,totalMicrosUsd:53_999}})).toThrow("不匹配");
  expect(()=>preview({...details,requestId:"prior"})).toThrow("不匹配");
  expect(()=>preview({...details,frames:details.frames.slice(0,1)})).toThrow("不匹配");
  expect(()=>preview({...details,paid:false})).toThrow("不匹配");
  const normal = {...details};
  delete normal.heldReview;
  expect(()=>preview(normal)("prior")).toThrow("预占确认");
  expect(preview(normal)(undefined,31_000)).toMatchObject({ceilingMicrosUsd:31_000});
});
