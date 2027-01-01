import type { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../core/json";
import { checkManifest, MAX_OBSERVATION_FRAMES } from "../observations/contracts";
import { digest, isUntrustedPayment, requestId, validMoney, type FundingEvidence, type PreparedRequest } from "./contracts";
import { quoteMaxCostCeiling } from "./pricing";

export type RenderReviewLink = {videoId:string; shotId:string; mediaSha256:string; renderSha256:string};
export type RenderReviewHold = {oldId:string; visionId:string; videoId:string; heldMicrosUsd:number; totalMicrosUsd:number; stamp:string};
type Pending = {pending:number; held:number};
type Ticket = {
  request:PreparedRequest; link:RenderReviewLink; hold:RenderReviewHold;
  expiresAt:number; owns:(id:string)=>boolean; grantOnly:()=>boolean;
};
const tickets = new WeakMap<FundingEvidence,Ticket>();
const sha = /^[a-f0-9]{64}$/;

function pricedImages(request:PreparedRequest, amount:number) {
  try {
    const body=JSON.parse(request.body);
    const content=body?.input?.[0]?.content;
    if (body?.model!==request.scope.model || body.store!==false || body.input?.length!==1 ||
        !Array.isArray(content) || content[0]?.type!=="input_text" || content.length<2 ||
        content.length>MAX_OBSERVATION_FRAMES+1 || !content.slice(1).every(item=>item?.type==="input_image")) return false;
    return quoteMaxCostCeiling("openai",request.scope.model,"vision",
      {referenceImageCount:content.length-1})?.maxMicrosUsd===amount;
  } catch { return false; }
}

// The desktop verifies the local export and its source before binding. Verify its
// exact paid ancestry here, both when quoting and under reserve's BEGIN IMMEDIATE.
// The returned Google video counts in the displayed total even though its
// finished order does not count against a new OpenAI approval.
export function renderReviewApproval(db:DatabaseSync, pending:Pending, request:PreparedRequest,
  link:RenderReviewLink, amount:number, owns:Ticket["owns"]):RenderReviewHold|undefined {
  const {id,...wire}=request;
  const {scope,target}=request;
  if (request.task!=="vision" || request.attemptId!=="render-review-v1" ||
      scope.provider!=="openai" || scope.apiVersion!=="v1" || scope.operatorPromoOnly ||
      scope.billingScope!=="unverified" || !sha.test(target.targetId) || !sha.test(target.revision) ||
      !sha.test(link.videoId) || !link.shotId || !sha.test(link.mediaSha256) || !sha.test(link.renderSha256) ||
      link.mediaSha256===link.renderSha256 || pending.pending!==2 || !validMoney(pending.held) || pending.held<=0 ||
      !validMoney(amount) || !amount || requestId(wire)!==id || !pricedImages(request,amount)) return;

  const row=db.prepare(`SELECT a.previous_id, a.request_id, a.combined_micros_usd, a.approved_at,
      r.approved_at AS video_approved_at, o.response_id AS trace, n.response_id, n.target_revision,
      n.validated_payload_sha256, c.payload_json, c.receipt_id, c.claimed_at, o.bound_micros_usd AS original,
      v.bound_micros_usd AS video, v.response_id AS interaction, m.claimed_at AS video_claimed_at,
      m.receipt_id AS video_receipt, m.basis_json, m.payload_json AS video_payload, w.scope_json AS video_scope,
      u.target_json AS original_target, p.target_json AS vision_target, w.target_json AS video_target
    FROM provider_reviewed_retake r
    JOIN provider_seam_approval a ON a.request_id=r.vision_id
    JOIN provider_dispatch o ON o.request_id=a.previous_id
    JOIN provider_dispatch n ON n.request_id=a.request_id
    JOIN provider_dispatch v ON v.request_id=r.request_id
    JOIN provider_order_origin u ON u.request_id=o.request_id
    JOIN provider_order_origin p ON p.request_id=n.request_id
    JOIN provider_order_origin w ON w.request_id=v.request_id
    JOIN unclaimed_receipts c ON c.request_id=n.request_id
    JOIN unclaimed_receipts m ON m.request_id=v.request_id
    JOIN provider_video_receipt b ON b.request_id=v.request_id
    WHERE r.request_id=? AND u.project_id=? AND p.project_id=u.project_id AND w.project_id=u.project_id
      AND c.project_id=u.project_id AND m.project_id=u.project_id AND c.claimed_at IS NOT NULL AND m.claimed_at IS NOT NULL
      AND u.task='vision' AND p.task='vision' AND c.task='vision' AND w.task='video' AND m.task='video'
      AND u.scope_json=? AND p.scope_json=u.scope_json AND o.account_id=? AND n.account_id=o.account_id
      AND o.paid_provider='openai' AND n.paid_provider='openai' AND v.paid_provider='google'
      AND o.state='uncertain' AND n.state='candidate' AND v.state='candidate'
      AND o.billing_scope='unverified' AND n.billing_scope=o.billing_scope AND v.billing_scope=o.billing_scope
      AND o.funding_kind='explicit-paid-once' AND n.funding_kind=o.funding_kind AND v.funding_kind=o.funding_kind
      AND o.proof_id='tier3-single-override:'||o.account_id||':'||o.request_id
      AND n.proof_id='tier3-single-override:'||n.account_id||':'||n.request_id
      AND v.proof_id='tier3-single-override:'||v.account_id||':'||v.request_id
      AND a.combined_micros_usd=? AND a.combined_micros_usd=o.bound_micros_usd+n.bound_micros_usd
      AND o.bound_micros_usd>0 AND n.bound_micros_usd>0 AND v.bound_micros_usd>0
      AND o.target_revision<>n.target_revision AND o.target_revision<>? AND n.target_revision<>?
      AND c.target_id<>? AND m.target_id=? AND m.media_sha256=?
      AND b.stopped=0 AND b.remote_status='completed' AND b.interaction_id=v.response_id
      AND length(trim(v.response_id))>0 AND b.scope_json=w.scope_json AND b.target_json=w.target_json
      AND json_extract(w.scope_json,'$.accountId')=v.account_id AND json_extract(w.scope_json,'$.provider')='google'
      AND json_extract(u.target_json,'$.revision')=o.target_revision
      AND json_extract(p.target_json,'$.revision')=n.target_revision AND json_extract(p.target_json,'$.targetId')=c.target_id
      AND json_extract(w.target_json,'$.revision')=v.target_revision
      AND json_extract(c.payload_json,'$.manifest.evidenceDigest')=c.target_id
      AND NOT EXISTS (SELECT 1 FROM provider_render_review_approval q WHERE q.video_id=r.request_id OR q.request_id=?)
      AND NOT EXISTS (SELECT 1 FROM provider_dispatch x WHERE x.request_id=?)
      AND NOT EXISTS (SELECT 1 FROM provider_paid_review h WHERE h.request_id IN (o.request_id,n.request_id))
      AND NOT EXISTS (SELECT 1 FROM provider_settlement s WHERE s.request_id IN (o.request_id,n.request_id,v.request_id))
      AND NOT EXISTS (SELECT 1 FROM provider_dispatch x WHERE x.request_id NOT IN (o.request_id,n.request_id,v.request_id)
        AND x.response_id IN (o.response_id,n.response_id,v.response_id))`)
    .get(link.videoId,target.projectId,canonicalJson(scope),scope.accountId,pending.held,target.revision,target.revision,
      target.targetId,link.shotId,link.mediaSha256,id,id);
  if (!row || typeof row.previous_id!=="string" || typeof row.request_id!=="string" ||
      typeof row.video!=="number" || !validMoney(row.video) || !validMoney(pending.held+row.video+amount) ||
      !/^req_[A-Za-z0-9_-]{8,128}$/.test(String(row.trace)) || !/^resp_[A-Za-z0-9_-]+$/.test(String(row.response_id)) ||
      !sha.test(String(row.validated_payload_sha256)) || !owns(row.previous_id) || !owns(row.request_id) || !owns(link.videoId)) return;
  try {
    const old=JSON.parse(String(row.original_target)), vision=JSON.parse(String(row.vision_target));
    const video=JSON.parse(String(row.video_target)), payload=JSON.parse(String(row.video_payload));
    const {kind,manifest,response,verification}=JSON.parse(String(row.payload_json));
    const {basis}=checkManifest(manifest);
    if (old.projectId!==target.projectId || vision.projectId!==target.projectId || video.projectId!==target.projectId ||
        old.targetId===target.targetId || old.targetId===vision.targetId || !video.targetId.startsWith(link.shotId+":") ||
        payload.kind!=="video-candidate" || payload.basis.shotId!==link.shotId ||
        JSON.parse(String(row.basis_json)).receipt!==row.interaction || kind!=="vision-observation" ||
        verification?.sourceStillVerified!==true || manifest.basisDigest!==row.target_revision ||
        response?.evidenceDigest!==manifest.evidenceDigest || response?.basisDigest!==row.target_revision ||
        response?.observer?.requestId!==row.request_id || response.observer.responseId!==row.response_id ||
        basis.projectId!==target.projectId || basis.purpose!=="seam" || basis.targets.length!==2 ||
        basis.targets[1]?.role!=="next" || basis.targets[1].shotId!==link.shotId) return;
  } catch { return; }
  const heldMicrosUsd=pending.held+row.video;
  return {oldId:row.previous_id,visionId:row.request_id,videoId:link.videoId,heldMicrosUsd,
    totalMicrosUsd:heldMicrosUsd+amount,stamp:digest(canonicalJson({row,id,link,amount}))};
}

export function bindRenderReview(proof:FundingEvidence,ticket:Ticket) {
  if (proof.funding!=="explicit-paid-once" || proof.paidProvider!=="openai" || isUntrustedPayment(proof) ||
      ticket.grantOnly() || !Number.isSafeInteger(ticket.expiresAt) || proof.requestId!==ticket.request.id ||
      proof.availableMicrosUsd!==proof.boundMicrosUsd || ticket.hold.heldMicrosUsd+proof.boundMicrosUsd!==ticket.hold.totalMicrosUsd)
    throw Error("成片核价或累计金额与批准不符。");
  tickets.set(proof,{...ticket,link:{...ticket.link},hold:{...ticket.hold}});
}

export function consumeRenderReview(db:DatabaseSync,pending:Pending,request:PreparedRequest,proof:FundingEvidence) {
  const ticket=tickets.get(proof);
  if (!ticket) return false;
  tickets.delete(proof);
  // Quoting can display the outstanding amounts while dispatch is disabled.
  // Re-read policy inside the same transaction before any reservation.
  const allowed=db.prepare("SELECT 1 FROM runtime_settings WHERE singleton=1 AND grant_only_mode=0 AND pause_new_dispatches=0").get();
  const hold=renderReviewApproval(db,pending,request,ticket.link,proof.boundMicrosUsd,ticket.owns);
  const now=Date.now();
  if (!allowed || !hold || ticket.grantOnly() || now>=Math.min(ticket.expiresAt,proof.expiresAt) ||
      request.id!==ticket.request.id || canonicalJson(hold)!==canonicalJson(ticket.hold))
    throw Error("原单、成片依据或核价已变化，未提交审片。");
  db.prepare(`INSERT INTO provider_render_review_approval
    (video_id,request_id,render_sha256,media_sha256,stamp,combined_micros_usd,approved_at) VALUES(?,?,?,?,?,?,?)`)
    .run(hold.videoId,request.id,ticket.link.renderSha256,ticket.link.mediaSha256,hold.stamp,hold.totalMicrosUsd,now);
  return true;
}
