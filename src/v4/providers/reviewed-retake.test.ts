import { afterEach, describe, expect, it } from "vitest";
import { canonicalJson } from "../core/json";
import { checkManifest, digestJson, observationBasisDigest, type ObservationBasis } from "../observations/contracts";
import { digest, requestId, type PreparedRequest } from "./contracts";
import { OMNI_MODEL_ID, prepareOmniVideoRequest } from "./omni-input";
import { bindRetake, reviewedRetake } from "./reviewed-retake";
import { RuntimeStore } from "./runtime-store";
import { bindSeamApproval, unresolvedTake } from "./seam-approval";

const projectId = "bookstore", shotId = "story:shot:18", billingScope = "unverified";
const oldResponse = "req_unresolved_12345678", responseId = "resp_completed_12345678";
const scope = {accountId:"reviewer", provider:"openai", remoteProjectId:"proj_local", credentialRevision:"rev1",
  model:"gpt-4.1-2025-04-14", modelVersion:"gpt-4.1-2025-04-14", apiVersion:"v1", billingScope} as const;
const google = {accountId:"video", provider:"google", remoteProjectId:"unverified", credentialRevision:"rev2",
  model:OMNI_MODEL_ID, modelVersion:OMNI_MODEL_ID, apiVersion:"v1beta", billingScope} as const;
const stores: RuntimeStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); });

function video(attemptId:string) {
  return prepareOmniVideoRequest({
    scope:google, task:"video", status:"verified", sourceUrl:"https://example.invalid/models",
    checkedAt:Date.now(), expiresAt:Date.now()+60_000, omni:{modes:["first-last"],resolutions:["720p"]},
  }, {projectId, targetId:shotId+":"+attemptId, revision:digest("cut")}, attemptId, {
    mode:"first-last", prompt:"纸角沿页平移", aspectRatio:"16:9", resolution:"720p", durationSeconds:5,
    references:[1,2].map(n => {
      const bytes = Buffer.from([137,80,78,71,13,10,26,10,n]);
      return {mimeType:"image/png" as const, bytes, sha256:digest(bytes)};
    }),
  });
}

function evidence() {
  const target = {takeId:"adopted", shotId, assetId:"asset", sha256:digest("picture"), byteLength:1000,
    clipId:"clip18", sourceInTick:0, sourceOutTick:1200000, role:"next" as const};
  const basis:ObservationBasis = {projectId, revision:183, purpose:"seam", targets:[
    {...target, takeId:"earlier", shotId:"shot17", assetId:"earlier-asset", sha256:digest("earlier"),
      clipId:"clip17", role:"previous"}, target,
  ]};
  const previousBasis = observationBasisDigest({...basis, purpose:"take-review", targets:[{...target,role:"adopted"}]});
  const body = {
    version:1, basis, basisDigest:observationBasisDigest(basis),
    frames:[0,60,119,0,12,60,71,102,119].map((frameIndex,i) => ({
      id:"frame-0"+(i+1), targetIndex:i<3?0:1, frameIndex, pts:String(frameIndex), firstPts:"0",
      timeBase:"1/24", sourceTick:frameIndex*10000, tags:["review"], fileName:"frame-0"+(i+1)+".png",
      byteLength:10, sha256:digest(String(i)),
    })),
    sheet:{fileName:"contact-sheet.jpg", sha256:digest("sheet"), byteLength:100,
      rows:3, columns:3, tileWidth:320, tileHeight:180},
  };
  return {previousBasis, manifest:checkManifest({...body, evidenceDigest:digestJson(body)})};
}

// Exercise both original reservations and the staging/claim boundary, without
// a real account, a transport, or an insertion pretending to be a seam approval.
function fixture() {
  const store = new RuntimeStore(":memory:");
  stores.push(store);
  store.setPolicy({grantOnlyMode:false});
  for (const account of [scope, google]) store.saveAccount({scope:account, label:account.accountId,
    fundingTier:"tier3_unverified", grantCeilingMicrosUsd:0, keyCipher:"fixture", models:[]});
  const {ledger} = store, db = ledger.database;
  const {previousBasis,manifest} = evidence();
  const {basis,evidenceDigest,basisDigest} = manifest;
  const vision = (attemptId:string, targetId:string, revision:string) => {
    const draft = {task:"vision" as const, scope, attemptId, target:{projectId,targetId,revision}, body:"{}"};
    return {...draft,id:requestId(draft)};
  };
  const old = vision("old",digest("original"),previousBasis);
  const seam = vision("review",evidenceDigest,basisDigest);
  const owns = (id:string) => id===old.id || id===seam.id;
  const authorize = (r:PreparedRequest, referenceImageCount:number) => store.authorizeRequest(
    r, r.task==="vision" ? "vision" : "video", {referenceImageCount,durationSec:5,resolution:"720p"},
    {singleRequestOverrideId:r.id}).credit;
  ledger.reserve(old,authorize(old,1));
  ledger.finish(old.id,"uncertain",oldResponse);
  const credit = authorize(seam,9);
  const prior = unresolvedTake(db,ledger.pendingForApproval(billingScope,"openai"),seam,
    previousBasis,credit.boundMicrosUsd,owns);
  if (!prior) throw Error("缺少独立跨镜核对");
  bindSeamApproval(credit,{request:seam,prior,previousBasis,owns,expiresAt:Date.now()+60_000});
  ledger.reserve(seam,credit);
  const output = {outcome:"findings", findings:[{kind:"suggestion",text:"保持夹点",frameIds:["frame-04"],confidence:0.9}]};
  ledger.finish(seam.id,"candidate",responseId,digestJson(output));
  const receipt = store.stageCompletedReceipt({
    requestId:seam.id,responseId,projectId,task:"vision",targetId:evidenceDigest,basis:{evidenceDigest,basisDigest},
    payload:{kind:"vision-observation",manifest,current:basis,
      response:{...output,evidenceDigest,basisDigest,observer:{kind:"vlm",modelId:scope.model,
        modelVersion:scope.modelVersion,responseId,requestId:seam.id,approvedFrameIds:manifest.frames.map(f=>f.id)}},
      verification:{sourceStillVerified:true,receipt:ledger.find(seam.id)}},
  });
  store.markReceiptClaimed(receipt.receiptId);
  const link = {shotId,evidenceDigest,basis:canonicalJson(basis)};
  const pending = () => ledger.pendingForApproval(billingScope,"google");
  const inspect = (request:PreparedRequest, owner=owns) => reviewedRetake(db,pending(),request,link,owner);
  const prepare = (request:PreparedRequest, expiresAt=Date.now()+60_000) => {
    const hold = inspect(request);
    if (!hold) throw Error("未识别已完成且已认领的跨镜审片");
    const proof = authorize(request,2);
    bindRetake(proof,{request,link,owns,hold,expiresAt});
    return proof;
  };
  return {db,ledger,old,seam,link,pending,inspect,prepare,owns,authorize};
}

describe("单镜重拍与未结算审片隔离", () => {
  it("keeps both OpenAI orders and both holds unchanged, permits only one separately approved reservation", () => {
    const {db,ledger,old,seam,prepare,inspect,authorize,pending} = fixture();
    const before = [ledger.find(old.id),ledger.find(seam.id)];
    expect(pending()).toEqual({pending:1,held:23_000});
    expect(ledger.displayUsage(scope.accountId)).toEqual({heldMicrosUsd:110_000,settledMicrosUsd:0});
    const a = video("window1"), b = video("window2");
    expect(inspect(a)).toMatchObject({oldId:old.id,visionId:seam.id,heldMicrosUsd:110_000,stamp:expect.any(String)});
    expect(()=>ledger.reserve(a,authorize(a,2))).toThrow(/未核销/);
    const first = prepare(a), competing = prepare(b);
    expect(ledger.find(a.id)).toBeUndefined();
    ledger.reserve({...a},first);
    expect(ledger.find(a.id)).toMatchObject({state:"submitting",bound_micros_usd:410_000});
    expect(()=>ledger.reserve(a,first)).toThrow();
    expect(()=>ledger.reserve(b,competing)).toThrow();
    expect(ledger.find(b.id)).toBeUndefined();
    expect(db.prepare("SELECT vision_id,request_id FROM provider_reviewed_retake").all())
      .toEqual([{vision_id:seam.id,request_id:a.id}]);
    expect([ledger.find(old.id),ledger.find(seam.id)]).toEqual(before);
    expect(ledger.scopeUsage(billingScope)).toEqual({heldMicrosUsd:520_000,settledMicrosUsd:0});
    ledger.finish(a.id,"candidate","video-response");
    ledger.acknowledgeCompletedPaid(a.id,"video-response",google.accountId,410_000);
    expect(pending()).toEqual({pending:1,held:23_000});
    expect(inspect(b)).toBeUndefined();
  });

  it("rejects other instances, shots, projects, providers and mismatched evidence", () => {
    const {old,seam,inspect,pending,link,db,owns} = fixture(), r = video("window1");
    expect(inspect(r,id=>id===old.id)).toBeUndefined();
    expect(inspect(r,id=>id===seam.id)).toBeUndefined();
    expect(inspect({...r,target:{...r.target,projectId:"other"}})).toBeUndefined();
    expect(inspect({...r,target:{...r.target,targetId:"shot17:"+r.attemptId}})).toBeUndefined();
    expect(inspect({...r,scope})).toBeUndefined();
    expect(reviewedRetake(db,pending(),r,{...link,evidenceDigest:digest("unrelated")},owns)).toBeUndefined();
    expect(reviewedRetake(db,pending(),r,{...link,basis:"{}"},owns)).toBeUndefined();
  });

  it.each([
    "UPDATE unclaimed_receipts SET claimed_at=NULL",
    "UPDATE provider_dispatch SET account_id='other' WHERE state='uncertain'",
    "UPDATE provider_dispatch SET response_id=NULL WHERE state='uncertain'",
    "UPDATE provider_dispatch SET validated_payload_sha256=NULL WHERE state='candidate'",
    "UPDATE provider_seam_approval SET combined_micros_usd=1",
    "UPDATE provider_order_origin SET project_id='other'",
  ])("rechecks the reservation if evidence changes after quote: %s", sql => {
    const {db,ledger,inspect,prepare} = fixture(), r = video("window1"), proof = prepare(r);
    db.exec(sql);
    expect(inspect(r)).toBeUndefined();
    expect(()=>ledger.reserve(r,proof)).toThrow();
    expect(ledger.find(r.id)).toBeUndefined();
    expect(db.prepare("SELECT request_id FROM provider_reviewed_retake").all()).toEqual([]);
  });

  it("blocks an additional unsettled reservation before consumption", () => {
    const {db,ledger,inspect,prepare} = fixture(), r = video("window1"), proof = prepare(r);
    db.exec(`INSERT INTO provider_dispatch(request_id,billing_scope,account_id,model,model_version,
      target_revision,proof_id,bound_micros_usd,state) VALUES('other','unverified','another','model',
      'version','revision','proof',1,'submitting')`);
    expect(inspect(r)).toBeUndefined();
    expect(()=>ledger.reserve(r,proof)).toThrow();
    expect(ledger.find(r.id)).toBeUndefined();
    expect(db.prepare("SELECT request_id FROM provider_reviewed_retake").all()).toEqual([]);
  });

  it("rejects expired consent and modified wire content even with the original request ID", () => {
    const {ledger,prepare} = fixture(), r = video("window1");
    const expired = prepare(r,Date.now());
    expect(()=>ledger.reserve(r,expired)).toThrow();
    const changed = prepare(r);
    expect(()=>ledger.reserve({...r,body:r.body.replace("纸角沿页平移","向上翻纸")},changed)).toThrow();
    expect(()=>ledger.reserve(r,changed)).toThrow();
    expect(ledger.find(r.id)).toBeUndefined();
    expect(ledger.displayUsage()).toEqual({heldMicrosUsd:110_000,settledMicrosUsd:0});
  });

  it("rolls back the link if the video receipt fails, and still consumes the failed ticket", () => {
    const {db,ledger,prepare} = fixture(), r = video("window1"), proof = prepare(r);
    db.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON provider_video_receipt
      BEGIN SELECT RAISE(ABORT,'video receipt unavailable'); END`);
    expect(()=>ledger.reserve(r,proof)).toThrow(/video receipt unavailable/);
    expect(ledger.find(r.id)).toBeUndefined();
    expect(ledger.video(r.id)).toBeUndefined();
    expect(db.prepare("SELECT request_id FROM provider_reviewed_retake").all()).toEqual([]);
    expect(ledger.displayUsage()).toEqual({heldMicrosUsd:110_000,settledMicrosUsd:0});
    db.exec("DROP TRIGGER fail_receipt");
    expect(()=>ledger.reserve(r,proof)).toThrow();
    ledger.reserve(r,prepare(r));
    expect(ledger.find(r.id)).toMatchObject({state:"submitting",bound_micros_usd:410_000});
  });
});
