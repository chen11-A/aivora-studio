import type { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../core/json";
import { checkManifest } from "../observations/contracts";
import { digest, isUntrustedPayment, validMoney, type FundingEvidence, type PreparedRequest } from "./contracts";

type Link = {shotId:string; evidenceDigest:string; basis:string};
type Hold = {oldId:string; visionId:string; heldMicrosUsd:number; stamp:string};
type Pending = {pending:number; held:number};
type Ticket = {request:PreparedRequest; link:Link; hold:Hold; expiresAt:number; owns:(id:string)=>boolean};
const tickets = new WeakMap<FundingEvidence, Ticket>();

// "unverified" is a placeholder, not a common billing account. Only a claimed
// cross-shot observation with a separately confirmed original hold qualifies.
// Never settle either order or change the blocking status of unrelated calls.
export function reviewedRetake(db:DatabaseSync, pending:Pending, request:PreparedRequest,
  link:Link, owns:Ticket["owns"]):Hold|undefined {
  if (request.scope.provider!=="google" || request.task!=="video" || request.scope.operatorPromoOnly ||
      request.scope.billingScope!=="unverified" || pending.pending!==1 ||
      !validMoney(pending.held) || pending.held<=0 || !link.shotId ||
      request.target.targetId!==link.shotId+":"+request.attemptId) return;
  const rows = db.prepare(`SELECT a.previous_id, a.request_id, a.combined_micros_usd,
    o.response_id AS trace, n.response_id, n.target_revision, n.validated_payload_sha256,
    c.payload_json, c.receipt_id, c.claimed_at, u.scope_json
    FROM provider_seam_approval a
    JOIN provider_dispatch o ON o.request_id=a.previous_id
    JOIN provider_dispatch n ON n.request_id=a.request_id
    JOIN provider_order_origin u ON u.request_id=o.request_id
    JOIN provider_order_origin v ON v.request_id=n.request_id
    JOIN unclaimed_receipts c ON c.request_id=n.request_id
    WHERE u.task='vision' AND v.task='vision' AND c.task='vision' AND c.claimed_at IS NOT NULL
      AND u.project_id=? AND u.project_id=v.project_id AND c.project_id=v.project_id
      AND u.scope_json=v.scope_json AND c.target_id=?
      AND o.paid_provider='openai' AND n.paid_provider='openai' AND o.account_id=n.account_id
      AND o.state='uncertain' AND n.state='candidate' AND o.target_revision<>n.target_revision
      AND o.billing_scope='unverified' AND n.billing_scope=o.billing_scope
      AND o.funding_kind='explicit-paid-once' AND n.funding_kind=o.funding_kind
      AND o.proof_id='tier3-single-override:'||o.account_id||':'||o.request_id
      AND n.proof_id='tier3-single-override:'||n.account_id||':'||n.request_id
      AND o.bound_micros_usd=? AND n.bound_micros_usd>0
      AND a.combined_micros_usd=o.bound_micros_usd+n.bound_micros_usd
      AND NOT EXISTS(SELECT 1 FROM provider_settlement s WHERE s.request_id IN (o.request_id,n.request_id))
      AND NOT EXISTS(SELECT 1 FROM provider_reviewed_retake r WHERE r.vision_id=a.request_id)
      AND NOT EXISTS(SELECT 1 FROM provider_dispatch x WHERE x.request_id NOT IN (o.request_id,n.request_id)
        AND x.response_id IN (o.response_id,n.response_id))`)
    .all(request.target.projectId,link.evidenceDigest,pending.held);
  const row=rows[0];
  if (rows.length!==1 || !row || typeof row.previous_id!=="string" || typeof row.request_id!=="string" ||
      typeof row.combined_micros_usd!=="number" || !validMoney(row.combined_micros_usd) ||
      !/^req_[A-Za-z0-9_-]{8,128}$/.test(String(row.trace)) || !/^resp_[A-Za-z0-9_-]+$/.test(String(row.response_id)) ||
      !/^[a-f0-9]{64}$/.test(String(row.validated_payload_sha256)) ||
      !owns(row.previous_id) || !owns(row.request_id)) return;
  const {kind,manifest,response,verification}=JSON.parse(String(row.payload_json));
  try { checkManifest(manifest); } catch { return; }
  const basis=manifest?.basis;
  if (kind!=="vision-observation" || verification?.sourceStillVerified!==true ||
      manifest?.basisDigest!==row.target_revision || manifest.evidenceDigest!==link.evidenceDigest ||
      response?.evidenceDigest!==link.evidenceDigest || response?.basisDigest!==row.target_revision ||
      response?.observer?.requestId!==row.request_id || response.observer.responseId!==row.response_id ||
      basis?.projectId!==request.target.projectId || basis.purpose!=="seam" ||
      basis.targets?.length!==2 || basis.targets[1]?.role!=="next" ||
      basis.targets[1].shotId!==link.shotId || canonicalJson(basis)!==link.basis) return;
  return {oldId:row.previous_id,visionId:row.request_id,heldMicrosUsd:row.combined_micros_usd,
    stamp:digest(canonicalJson(row))};
}

export function bindRetake(proof:FundingEvidence,ticket:Ticket) {
  if (proof.funding!=="explicit-paid-once" || proof.paidProvider!=="google" || isUntrustedPayment(proof) ||
      proof.requestId!==ticket.request.id || proof.availableMicrosUsd!==proof.boundMicrosUsd)
    throw Error("视频独立报价与批准不符。");
  tickets.set(proof,ticket);
}

// Consumed under the same BEGIN IMMEDIATE as the video reservation. A racing
// confirmation cannot use a second Google attempt for this observation.
export function consumeRetake(db:DatabaseSync,pending:Pending,request:PreparedRequest,proof:FundingEvidence) {
  const ticket=tickets.get(proof);
  if (!ticket) return false;
  tickets.delete(proof);
  const hold=reviewedRetake(db,pending,request,ticket.link,ticket.owns);
  if (!hold || canonicalJson(request)!==canonicalJson(ticket.request) ||
      Date.now()>=ticket.expiresAt || canonicalJson(hold)!==canonicalJson(ticket.hold))
    throw Error("审片、原单或本次视频核价发生变化，未提交。");
  db.prepare("INSERT INTO provider_reviewed_retake(vision_id,request_id,approved_at) VALUES(?,?,?)")
    .run(hold.visionId,request.id,Date.now());
  return true;
}
