import type { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../core/json";
import { isUntrustedPayment, validMoney, type FundingEvidence, type PreparedRequest } from "./contracts";

type Pending = {pending:number;held:number};
type Prior = {requestId:string;responseId:string;boundMicrosUsd:number;totalMicrosUsd:number};
type Confirmed = {request:PreparedRequest; prior:Prior; previousBasis:string; owns:(id:string)=>boolean; expiresAt:number};
const approvals = new WeakMap<FundingEvidence,Confirmed>();

// A separate, one-use seam observation may include the next shot's unresolved
// single-take inspection in the *combined* amount presented for authorization.
// This never changes a payment status, a settlement, or the general pending gate.
export function unresolvedTake(db:DatabaseSync, pending:Pending, request:PreparedRequest,
  previousBasis:string, amount:number, owns:(id:string)=>boolean):Prior|undefined {
  const {scope,target} = request;
  if (pending.pending!==1 || !validMoney(pending.held) || pending.held<=0 ||
      !validMoney(amount) || amount<=0 || !validMoney(amount+pending.held) ||
      request.task!=="vision" || scope.provider!=="openai" || scope.operatorPromoOnly ||
      !/^[a-f0-9]{64}$/.test(previousBasis) || target.revision===previousBasis) return;
  const row=db.prepare(`SELECT d.request_id,d.response_id,o.target_json FROM provider_dispatch d
    JOIN provider_order_origin o USING(request_id)
    WHERE d.billing_scope=? AND d.account_id=? AND d.paid_provider='openai'
      AND d.state='uncertain' AND d.funding_kind='explicit-paid-once'
      AND d.target_revision=? AND d.bound_micros_usd=? AND d.request_id<>?
      AND d.proof_id='tier3-single-override:'||d.account_id||':'||d.request_id
      AND o.task='vision' AND o.project_id=? AND o.scope_json=?
      AND NOT EXISTS (SELECT 1 FROM provider_settlement s WHERE s.request_id=d.request_id)
      AND NOT EXISTS (SELECT 1 FROM provider_seam_approval a WHERE a.previous_id=d.request_id)
      AND NOT EXISTS (SELECT 1 FROM provider_dispatch x WHERE x.request_id<>d.request_id
        AND x.account_id=d.account_id AND x.response_id=d.response_id)`)
    .get(scope.billingScope,scope.accountId,previousBasis,pending.held,request.id,target.projectId,canonicalJson(scope));
  if (!row || typeof row.response_id!=="string" || !/^req_[A-Za-z0-9_-]{8,128}$/.test(row.response_id) ||
      typeof row.request_id!=="string" || !owns(row.request_id)) return;
  const original=JSON.parse(String(row.target_json));
  if (original?.projectId!==target.projectId || original.revision!==previousBasis ||
      !/^[a-f0-9]{64}$/.test(original.targetId) || original.targetId===target.targetId) return;
  return {requestId:row.request_id,responseId:row.response_id,boundMicrosUsd:pending.held,totalMicrosUsd:pending.held+amount};
}

// Only the main process can mint the paid evidence. IPC carries neither this
// identity nor the grant. It is bound after the two-consent ticket is consumed.
export function bindSeamApproval(proof:FundingEvidence, values:Confirmed) {
  if (proof.funding!=="explicit-paid-once" || proof.paidProvider!=="openai" ||
      isUntrustedPayment(proof) || proof.requestId!==values.request.id ||
      values.prior.totalMicrosUsd!==values.prior.boundMicrosUsd+proof.boundMicrosUsd)
    throw Error("跨镜授权与本笔报价不符。");
  approvals.set(proof,values);
}

// Called with BEGIN IMMEDIATE held. Do not let a second process consume the
// same exception, or silently proceed on a changed balance or previous order.
export function consumeSeamApproval(db:DatabaseSync, pending:Pending, request:PreparedRequest, proof:FundingEvidence) {
  const values=approvals.get(proof);
  if (!values) return false;
  approvals.delete(proof);
  const prior=unresolvedTake(db,pending,request,values.previousBasis,proof.boundMicrosUsd,values.owns);
  // The adapter freezes a defensive copy before reserving. Compare the
  // exact approved content, including the body, across that boundary.
  if (!prior || canonicalJson(request)!==canonicalJson(values.request) || Date.now()>=values.expiresAt ||
      canonicalJson(prior)!==canonicalJson(values.prior)) throw Error("待核原单、累计上限或时效已变化，请重新核对。");
  db.prepare("INSERT INTO provider_seam_approval(previous_id,request_id,combined_micros_usd,approved_at) VALUES(?,?,?,?)")
    .run(prior.requestId,request.id,prior.totalMicrosUsd,Date.now());
  return true;
}
