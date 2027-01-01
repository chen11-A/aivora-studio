import { afterEach, describe, expect, it } from "vitest";
import { canonicalJson } from "../core/json";
import { checkManifest, digestJson, observationBasisDigest, type ObservationBasis } from "../observations/contracts";
import { digest, type PreparedRequest } from "./contracts";
import { prepareOpenAiRequest } from "./openai";
import { OMNI_MODEL_ID, prepareOmniVideoRequest } from "./omni-input";
import { bindRenderReview, renderReviewApproval, type RenderReviewLink } from "./render-review-approval";
import { bindRetake, reviewedRetake } from "./reviewed-retake";
import { RuntimeStore } from "./runtime-store";
import { bindSeamApproval, unresolvedTake } from "./seam-approval";

const projectId="bookstore", shotId="studio:shot:18", billingScope="unverified";
const scope={accountId:"review",provider:"openai",credentialRevision:"r1",billingScope,remoteProjectId:"p",
  apiVersion:"v1",model:"gpt-4.1-2025-04-14",modelVersion:"gpt-4.1-2025-04-14"} as const;
const google={accountId:"make",provider:"google",credentialRevision:"r2",billingScope,remoteProjectId:"g",
  apiVersion:"v1beta",model:OMNI_MODEL_ID,modelVersion:OMNI_MODEL_ID} as const;
const stores:RuntimeStore[]=[];
afterEach(()=>{for(const store of stores.splice(0))store.close();});
const capability=()=>({sourceUrl:"https://example.invalid",status:"verified" as const,
  checkedAt:Date.now(),expiresAt:Date.now()+60_000});
const image=(n:number)=>{
  const bytes=Buffer.from([137,80,78,71,13,10,26,10,n]);
  return {bytes,mimeType:"image/png" as const,sha256:digest(bytes)};
};
function review(label="F",n=9,targetId=digest(label),revision=digest(label+"-basis")) {
  return prepareOpenAiRequest({...capability(),task:"vision",scope,visionImages:true},
    {projectId,targetId,revision},label==="old"||label==="seam"?"vision-review-v1":"render-review-v1",{task:"vision",prompt:label,
      schema:{type:"object",additionalProperties:false},maxOutputTokens:1024,images:Array.from({length:n},(_,i)=>image(i))});
}

function fixture() {
  const store=new RuntimeStore(":memory:");
  stores.push(store);
  store.setPolicy({grantOnlyMode:false});
  for(const account of [scope,google])store.saveAccount({scope:account,label:account.accountId,
    fundingTier:"tier3_unverified",grantCeilingMicrosUsd:0,keyCipher:"fixture",models:[]});
  const {ledger}=store,db=ledger.database;
  const authorize=(r:PreparedRequest,referenceImageCount=9)=>store.authorizeRequest(r,r.task==="vision"?"vision":"video",
    {referenceImageCount,resolution:"720p",durationSec:5},{singleRequestOverrideId:r.id}).credit;
  const pending=()=>ledger.pendingForApproval(billingScope,"openai");
  const right={shotId,takeId:"right",clipId:"next",assetId:"right",sourceInTick:0,sourceOutTick:1200000,
    sha256:digest("right"),byteLength:123,role:"next" as const};
  const basis:ObservationBasis={projectId,revision:183,purpose:"seam",targets:[
    {...right,shotId:"17",takeId:"left",clipId:"previous",assetId:"left",sha256:digest("left"),role:"previous"},right]};
  const previousBasis=observationBasisDigest({...basis,purpose:"take-review",targets:[{...right,role:"adopted"}]});
  const body={version:1,basis,basisDigest:observationBasisDigest(basis),
    frames:[0,60,119,0,12,60,86,100,119].map((frameIndex,i)=>({id:"frame-0"+(i+1),targetIndex:i<3?0:1,
      frameIndex,pts:String(frameIndex),firstPts:"0",timeBase:"1/24",sourceTick:frameIndex*10000,tags:["review"],
      fileName:"frame-0"+(i+1)+".png",byteLength:9,sha256:image(i).sha256})),
    sheet:{fileName:"contact-sheet.jpg",columns:3,rows:3,tileWidth:320,tileHeight:180,byteLength:200,sha256:digest("sheet")}};
  const manifest=checkManifest({...body,evidenceDigest:digestJson(body)});
  const {basisDigest,evidenceDigest}=manifest;
  const old=review("old",1,digest("old"),previousBasis),seam=review("seam",9,evidenceDigest,basisDigest);
  const video=prepareOmniVideoRequest({...capability(),task:"video",scope:google,
    omni:{modes:["first-last"],resolutions:["720p"]}},{projectId,targetId:shotId+":attempt1",revision:digest("video")},
    "attempt1",{mode:"first-last",prompt:"取信",aspectRatio:"16:9",resolution:"720p",durationSeconds:5,references:[image(1),image(2)]});
  const owned=new Set([old.id,seam.id,video.id]);
  const owns=(id:string)=>owned.has(id);
  const expiresAt=Date.now()+60_000;
  ledger.reserve(old,authorize(old,1));
  ledger.finish(old.id,"uncertain","req_pending_12345678");
  const seamCredit=authorize(seam);
  const prior=unresolvedTake(db,pending(),seam,previousBasis,seamCredit.boundMicrosUsd,owns)!;
  bindSeamApproval(seamCredit,{request:seam,previousBasis,prior,expiresAt,owns});
  ledger.reserve(seam,seamCredit);
  const output={outcome:"findings",findings:[{kind:"fact",text:"手已贴纸角",frameIds:["frame-04"],confidence:0.9}]};
  const responseId="resp_reviewed_12345678";
  ledger.finish(seam.id,"candidate",responseId,digestJson(output));
  store.markReceiptClaimed(store.stageCompletedReceipt({requestId:seam.id,responseId,projectId,task:"vision",
    targetId:evidenceDigest,basis:{basisDigest,evidenceDigest},payload:{kind:"vision-observation",manifest,
      response:{...output,evidenceDigest,basisDigest,observer:{requestId:seam.id,responseId,kind:"vlm",
        modelId:scope.model,modelVersion:scope.modelVersion,approvedFrameIds:manifest.frames.map(f=>f.id)}},
      current:basis,verification:{sourceStillVerified:true,receipt:ledger.find(seam.id)}}}).receiptId);
  const priorLink={shotId,evidenceDigest,basis:canonicalJson(basis)};
  const priorHold=reviewedRetake(db,ledger.pendingForApproval(billingScope,"google"),video,priorLink,owns)!;
  const videoCredit=authorize(video,2);
  bindRetake(videoCredit,{request:video,link:priorLink,hold:priorHold,expiresAt,owns});
  ledger.reserve(video,videoCredit);
  ledger.recordVideo(video.id,"interaction1","completed");
  const link:RenderReviewLink={videoId:video.id,shotId,mediaSha256:digest("source"),renderSha256:digest("F render")};
  store.markReceiptClaimed(store.stageCompletedReceipt({requestId:video.id,responseId:"interaction1",task:"video",projectId,
    targetId:shotId,mediaSha256:link.mediaSha256,mediaPath:"fixture.mp4",basis:{shotId,receipt:"interaction1"},
    payload:{kind:"video-candidate",jobId:"retake",basis:{shotId}}}).receiptId);
  const inspect=(r:PreparedRequest,l=link,amount=87_000)=>renderReviewApproval(db,pending(),r,l,amount,owns);
  const prepare=(r:PreparedRequest,expiry=expiresAt)=>{
    const proof=authorize(r),hold=inspect(r);
    if(!hold)throw Error("missing review hold");
    bindRenderReview(proof,{request:r,link,hold,expiresAt:expiry,owns,grantOnly:()=>store.getPolicy().grantOnlyMode});
    return proof;
  };
  return {db,store,ledger,old,seam,video,authorize,owned,inspect,prepare,pending,link};
}

describe("成片复审核价",()=>{
  it("preserves the three paid orders and consumes exactly one approval for the returned video",()=>{
    const {ledger,db,pending,inspect,prepare,old,seam,video,authorize,link}=fixture();
    const first=review(),second=review("F2");
    const originals=()=>[old,seam,video].map(r=>ledger.find(r.id));
    const before=originals();
    expect(pending()).toEqual({pending:2,held:110_000});
    expect(inspect(first)).toMatchObject({oldId:old.id,visionId:seam.id,videoId:video.id,
      heldMicrosUsd:520_000,totalMicrosUsd:607_000,stamp:expect.any(String)});
    expect(()=>ledger.reserve(first,authorize(first))).toThrow(/未核销/);
    const a=prepare(first),b=prepare(second);
    ledger.reserve({...first},a);
    expect(()=>ledger.reserve(second,b)).toThrow();
    expect(ledger.find(second.id)).toBeUndefined();
    expect(ledger.scopeUsage(billingScope)).toEqual({heldMicrosUsd:607_000,settledMicrosUsd:0});
    expect(originals()).toEqual(before);
    expect(db.prepare("SELECT video_id,request_id,combined_micros_usd,render_sha256 FROM provider_render_review_approval").all())
      .toEqual([{video_id:video.id,request_id:first.id,combined_micros_usd:607_000,render_sha256:link.renderSha256}]);
    ledger.finish(first.id,"candidate","resp_F_12345678");
    ledger.acknowledgeCompletedPaid(first.id,"resp_F_12345678",scope.accountId,87_000);
    expect(pending()).toEqual({pending:2,held:110_000});
    expect(inspect(second)).toBeUndefined();
  });

  it("requires exact source, instance, project, account and fresh render evidence, with actual image pricing",()=>{
    const {inspect,link,old,seam,owned,video}=fixture(), r=review();
    const changed=(fields:Partial<PreparedRequest>)=>{
      const {id,...wire}={...r,...fields};
      expect(id).toBeTruthy();
      return {...wire,id:digestJson(wire)};
    };
    for(const id of [old.id,seam.id,video.id]){
      owned.delete(id); expect(inspect(r)).toBeUndefined(); owned.add(id);
    }
    expect(inspect(changed({scope:{...scope,credentialRevision:"replacement"}}))).toBeUndefined();
    expect(inspect(changed({attemptId:"vision-review-v1"}))).toBeUndefined();
    expect(inspect(changed({target:{...r.target,projectId:"copy"}}))).toBeUndefined();
    expect(inspect(changed({target:seam.target}))).toBeUndefined();
    expect(inspect(changed({target:old.target}))).toBeUndefined();
    expect(inspect(r,{...link,shotId:"other"})).toBeUndefined();
    expect(inspect(r,{...link,mediaSha256:digest("replaced")})).toBeUndefined();
    expect(inspect(r,{...link,renderSha256:link.mediaSha256})).toBeUndefined();
    expect(inspect(r,link,23_000)).toBeUndefined();
    expect(inspect(review("F",13),link,119_000)).toBeUndefined();
  });

  it("can display the 12-image quote in grant-only mode without permitting a reservation",()=>{
    const {store,ledger,inspect,link,authorize}=fixture(),r=review("F",12);
    store.setPolicy({grantOnlyMode:true});
    expect(inspect(r,link,111_000)).toMatchObject({heldMicrosUsd:520_000,totalMicrosUsd:631_000});
    expect(()=>authorize(r,12)).toThrow(/赠金/);
    expect(ledger.find(r.id)).toBeUndefined();
  });

  it.each([
    "UPDATE runtime_settings SET grant_only_mode=1",
    "UPDATE runtime_settings SET pause_new_dispatches=1",
    "UPDATE provider_video_receipt SET interaction_id='elsewhere'",
    "UPDATE unclaimed_receipts SET claimed_at=NULL WHERE task='video'",
    "UPDATE unclaimed_receipts SET claimed_at=NULL WHERE task='vision'",
    "UPDATE provider_dispatch SET validated_payload_sha256=NULL WHERE paid_provider='openai'",
    "UPDATE provider_dispatch SET bound_micros_usd=420000 WHERE paid_provider='google'",
    "UPDATE provider_seam_approval SET combined_micros_usd=1",
    "INSERT INTO provider_dispatch(request_id,billing_scope,account_id,model,model_version,target_revision,proof_id,bound_micros_usd,state) VALUES('extra','unverified','acct','m','v','rev','proof',1,'submitting')",
  ])("rejects a changed chain at reserve: %s",sql=>{
    const {ledger,db,prepare}=fixture(), r=review(), proof=prepare(r);
    db.exec(sql);
    expect(()=>ledger.reserve(r,proof)).toThrow();
    expect(ledger.find(r.id)).toBeUndefined();
    expect(db.prepare("SELECT * FROM provider_render_review_approval").all()).toEqual([]);
  });

  it("rolls back a failed write without making the ticket reusable",()=>{
    const {ledger,db,prepare}=fixture(),r=review();
    expect(()=>ledger.reserve(r,prepare(r,Date.now()))).toThrow();
    const proof=prepare(r);
    db.exec("CREATE TRIGGER fail_after_review BEFORE INSERT ON provider_dispatch BEGIN SELECT RAISE(ABORT,'failed dispatch'); END");
    expect(()=>ledger.reserve(r,proof)).toThrow(/failed dispatch/);
    expect(db.prepare("SELECT * FROM provider_render_review_approval").all()).toEqual([]);
    db.exec("DROP TRIGGER fail_after_review");
    expect(()=>ledger.reserve(r,proof)).toThrow();
    expect(ledger.scopeUsage(billingScope)).toEqual({heldMicrosUsd:520_000,settledMicrosUsd:0});
  });
});
