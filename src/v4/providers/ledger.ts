import {consumeIndependent,recordIndependent} from "./independent-work";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {isOperatorPromoEvidence} from "./operator-promo";
import { canonicalJson } from "../core/json";
import { isUntrustedPayment, validMoney, type FundingEvidence, type PreparedRequest, type ProviderName } from "./contracts";
import { isOpenAiFailureCode, type OpenAiFailureCode } from "./openai-failure";
import { consumeSeamApproval } from "./seam-approval";
import { consumeRetake } from "./reviewed-retake";
import { consumeRenderReview } from "./render-review-approval";

export type DispatchState = "submitting" | "candidate" | "stale" | "uncertain";
export interface DispatchRecord {
  request_id: string;
  billing_scope: string;
  account_id: string;
  model: string;
  model_version: string;
  target_revision: string;
  proof_id: string;
  bound_micros_usd: number;
  state: DispatchState;
  response_id: string | null;
  validated_payload_sha256: string | null;
  openai_failure_code: OpenAiFailureCode | null;
  funding_kind:string|null;
  operator_attestation_json:string|null;
  paid_provider?:ProviderName|null;
}

export interface VideoReceipt {
  request_id: string;
  scope_json: string;
  target_json: string;
  expected_json: string;
  interaction_id: string | null;
  file_id: string | null;
  remote_status: string | null;
  stopped: number;
}
export interface CreditSettlement {
  readonly requestId: string;
  readonly billingScope: string;
  readonly providerReceiptId: string;
  readonly proofId: string;
  readonly actualMicrosUsd: number;
  readonly funding: "verified-grant-only-settlement";
}

/** A single application-global ledger, not a file in the mutable project.
 * Until authoritative settlement exists, every recorded bound remains held.
 */
export class DispatchLedger {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  constructor(pathOrDb: string | DatabaseSync) {
    if (typeof pathOrDb === "string") {
      this.db = new DatabaseSync(pathOrDb);
      this.ownsDb = true;
    } else {
      this.db = pathOrDb;
      this.ownsDb = false;
    }
    this.db.exec(`
      PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS provider_ledger_identity (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        identity TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_dispatch (
        request_id TEXT PRIMARY KEY NOT NULL,
        billing_scope TEXT NOT NULL,
        account_id TEXT NOT NULL,
        model TEXT NOT NULL,
        model_version TEXT NOT NULL,
        target_revision TEXT NOT NULL,
        proof_id TEXT NOT NULL,
        bound_micros_usd INTEGER NOT NULL CHECK(bound_micros_usd >= 0),
        state TEXT NOT NULL CHECK(state IN ('submitting','candidate','stale','uncertain')),
        response_id TEXT,
        validated_payload_sha256 TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS provider_dispatch_scope ON provider_dispatch(billing_scope);
      CREATE TABLE IF NOT EXISTS provider_video_receipt (
        request_id TEXT PRIMARY KEY NOT NULL REFERENCES provider_dispatch(request_id),
        scope_json TEXT NOT NULL,
        target_json TEXT NOT NULL,
        expected_json TEXT NOT NULL,
        interaction_id TEXT,
        file_id TEXT,
        remote_status TEXT,
        stopped INTEGER NOT NULL DEFAULT 0 CHECK(stopped IN (0,1))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_settlement (
        request_id TEXT PRIMARY KEY NOT NULL REFERENCES provider_dispatch(request_id),
        proof_id TEXT UNIQUE NOT NULL,
        actual_micros_usd INTEGER NOT NULL CHECK(actual_micros_usd >= 0),
        provider_receipt_id TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_order_origin (
        request_id TEXT PRIMARY KEY REFERENCES provider_dispatch(request_id),
        project_id TEXT NOT NULL, task TEXT NOT NULL, created_at INTEGER NOT NULL,
        scope_json TEXT NOT NULL, target_json TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_independent_work (
        request_id TEXT PRIMARY KEY REFERENCES provider_dispatch(request_id),
        body_sha TEXT NOT NULL,work_json TEXT,approved_stamp TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_video_context (
        request_id TEXT PRIMARY KEY REFERENCES provider_video_receipt(request_id),
        context_json TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_seam_approval (
        previous_id TEXT PRIMARY KEY NOT NULL REFERENCES provider_dispatch(request_id),
        request_id TEXT UNIQUE NOT NULL REFERENCES provider_dispatch(request_id) DEFERRABLE INITIALLY DEFERRED,
        combined_micros_usd INTEGER NOT NULL CHECK(combined_micros_usd>0), approved_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_reviewed_retake (
        vision_id TEXT PRIMARY KEY NOT NULL REFERENCES provider_seam_approval(request_id),
        request_id TEXT UNIQUE NOT NULL REFERENCES provider_dispatch(request_id) DEFERRABLE INITIALLY DEFERRED,
        approved_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_render_review_approval (
        video_id TEXT PRIMARY KEY NOT NULL REFERENCES provider_reviewed_retake(request_id),
        request_id TEXT UNIQUE NOT NULL REFERENCES provider_dispatch(request_id) DEFERRABLE INITIALLY DEFERRED,
        render_sha256 TEXT NOT NULL, media_sha256 TEXT NOT NULL, stamp TEXT NOT NULL,
        combined_micros_usd INTEGER NOT NULL CHECK(combined_micros_usd>0), approved_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_paid_review (
        request_id TEXT PRIMARY KEY REFERENCES provider_dispatch(request_id),
        response_id TEXT NOT NULL, proof_id TEXT NOT NULL, billing_scope TEXT NOT NULL,
        account_id TEXT NOT NULL, provider TEXT NOT NULL,
        bound_micros_usd INTEGER NOT NULL, reviewed_at INTEGER NOT NULL
      ) STRICT;
    `);
    // Existing ledgers predate independent text-payload evidence. Serialize
    // the additive column check so two opens cannot race. Old rows remain NULL;
    // no project-side content can retroactively attest an old response.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if(!this.db.prepare("PRAGMA table_info(provider_dispatch)").all().some(column=>column.name==="validated_payload_sha256"))
        this.db.exec("ALTER TABLE provider_dispatch ADD COLUMN validated_payload_sha256 TEXT");
      for(const name of ["funding_kind","operator_attestation_json","paid_provider","openai_failure_code"])if(!this.db.prepare("PRAGMA table_info(provider_dispatch)").all().some(c=>c.name===name))
        this.db.exec("ALTER TABLE provider_dispatch ADD COLUMN "+name+" TEXT");
      this.db.prepare("INSERT OR IGNORE INTO provider_ledger_identity(singleton,identity) VALUES(1,?)").run(randomUUID());
      this.db.exec("COMMIT");
    } catch(error) {
      try { this.db.exec("ROLLBACK"); } finally { this.db.close(); }
      throw error;
    }
  }
  /** Instance continuity hint only; a restored old backup is not proof of nonacceptance. */
  identity():string {
    return (this.db.prepare("SELECT identity FROM provider_ledger_identity WHERE singleton=1").get() as {identity:string}).identity;
  }
  get database(): DatabaseSync { return this.db; }
  close(): void { if (this.ownsDb) this.db.close(); }
  find(requestId: string): DispatchRecord | undefined {
    return this.db.prepare("SELECT * FROM provider_dispatch WHERE request_id = ?").get(requestId) as unknown as DispatchRecord | undefined;
  }
  scopeUsage(billingScope: string): { heldMicrosUsd: number; settledMicrosUsd: number } {
    return this.usage("scope",billingScope);
  }
  /** A display subtotal is never proof of available funds. */
  displayUsage(accountId?: string) {
    return this.usage(accountId === undefined ? "all" : "account", accountId ?? "");
  }
  private usage(group: "all"|"scope"|"account", value:string) {
    const predicate = group==="scope" ? "d.billing_scope=?" : group==="account" ? "d.account_id=?" : "1=1";
    const row = this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN s.request_id IS NULL THEN d.bound_micros_usd ELSE 0 END), 0) AS held,
        COALESCE(SUM(COALESCE(s.actual_micros_usd, 0)), 0) AS settled
      FROM provider_dispatch d
      LEFT JOIN provider_settlement s ON d.request_id = s.request_id
      WHERE ${predicate}
    `).get(...(group==="all" ? [] : [value])) as { held: number; settled: number };
    return { heldMicrosUsd: row.held, settledMicrosUsd: row.settled };
  }
  /**
   * "unverified" is a placeholder shared by unrelated vendors. Keep the full
   * accounting hold visible. Only a finished, receipted paid request from a
   * known different provider is unrelated to a new single-request approval.
   * A user's review can unblock another individually priced paid order only.
   * It never changes usage(), grant checks, the original hold or settlement.
   */
  pendingForApproval(billingScope: string, paidProvider?: ProviderName) {
    const vendor = billingScope === "unverified" ? paidProvider ?? null : null;
    return this.db.prepare(`
      SELECT COUNT(*) AS pending, COALESCE(SUM(d.bound_micros_usd),0) AS held
      FROM provider_dispatch d LEFT JOIN provider_settlement s ON d.request_id=s.request_id
      LEFT JOIN provider_paid_review a ON a.request_id=d.request_id
      WHERE d.billing_scope=? AND s.request_id IS NULL
        AND NOT COALESCE((
          d.funding_kind='explicit-paid-once' AND d.state='candidate' AND length(trim(d.response_id))>0
          AND d.paid_provider IN ('google','openai','volcengine') AND (d.paid_provider<>? OR
            (?=d.paid_provider AND a.response_id=d.response_id AND a.proof_id=d.proof_id AND
             a.billing_scope=d.billing_scope AND a.account_id=d.account_id AND
             a.provider=d.paid_provider AND a.bound_micros_usd=d.bound_micros_usd))
        ),0)
    `).get(billingScope,vendor,paidProvider??null) as { held:number;pending:number };
  }
  acknowledgeCompletedPaid(id:string, responseId:string, accountId:string, bound:number):void {
    const result=this.db.prepare(`INSERT INTO provider_paid_review
      SELECT d.request_id,d.response_id,d.proof_id,d.billing_scope,d.account_id,d.paid_provider,d.bound_micros_usd,?
      FROM provider_dispatch d WHERE d.request_id=? AND d.response_id=? AND d.account_id=?
      AND d.bound_micros_usd=? AND d.bound_micros_usd>0 AND length(trim(d.response_id))>0
      AND d.state='candidate' AND d.funding_kind='explicit-paid-once'
      AND d.paid_provider IN ('google','openai','volcengine')
      AND d.proof_id='tier3-single-override:'||d.account_id||':'||d.request_id
      AND NOT EXISTS(SELECT 1 FROM provider_settlement s WHERE s.request_id=d.request_id)
      AND NOT EXISTS(SELECT 1 FROM provider_dispatch x WHERE x.request_id<>d.request_id AND
        x.paid_provider=d.paid_provider AND x.account_id=d.account_id AND x.response_id=d.response_id)
      ON CONFLICT(request_id) DO NOTHING`).run(Date.now(),id,responseId,accountId,bound);
    if(result.changes!==1) throw Error("原单状态、回执或授权依据不符，或已核对。没有解除其他预占。");
  }
  /** Reserve and durably mark possible submission before making the external call.
   * A crash after this commit never permits automatic retry, even if the call
   * had not yet left this process.
   */
  reserve(request: PreparedRequest, proof: FundingEvidence): void {
    const vendor = proof.funding === "explicit-paid-once" ? proof.paidProvider : undefined;
    if (vendor && vendor !== (request.scope.provider ?? "google")) throw Error("本笔授权的供应商已变化。");
    if (isUntrustedPayment(proof) || (proof.funding==="operator-verified-openai-promo-only"&&!isOperatorPromoEvidence(proof,request))||
        (request.scope.operatorPromoOnly===true&&proof.funding!=="operator-verified-openai-promo-only")||
        proof.requestId !== request.id || proof.billingScope !== request.scope.billingScope ||
        !validMoney(proof.availableMicrosUsd) || !validMoney(proof.boundMicrosUsd)) throw new Error("预算保留凭据无效。");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.find(request.id)) throw new Error("该请求已保留或提交，禁止重复请求。");
      const row = this.pendingForApproval(proof.billingScope,vendor);
      if(proof.funding==="operator-verified-openai-promo-only"&&row.pending)throw Error("此独立操作员组织已有未核销请求，不允许开始单次核证。");
      const work = consumeIndependent(this.db,request,proof);
      const separate = !!work || consumeSeamApproval(this.db,row,request,proof) || consumeRetake(this.db,row,request,proof) || consumeRenderReview(this.db,row,request,proof);
      if (!validMoney(row.held) || proof.boundMicrosUsd > proof.availableMicrosUsd - (separate ? 0 : row.held))
        throw new Error("该结算范围的赠金额度不足或仍有未核销请求。");
      this.db.prepare(`INSERT INTO provider_dispatch
        (request_id,billing_scope,account_id,model,model_version,target_revision,proof_id,bound_micros_usd,funding_kind,operator_attestation_json,paid_provider,state)
        VALUES (?,?,?,?,?,?,?,?,?,?,?, 'submitting')`).run(request.id, request.scope.billingScope, request.scope.accountId,
        request.scope.model, request.scope.modelVersion, request.target.revision, proof.proofId, proof.boundMicrosUsd, proof.funding,
        proof.funding === "operator-verified-openai-promo-only" ? canonicalJson(proof.signed) : null, vendor ?? null);
      this.db.prepare("INSERT INTO provider_order_origin VALUES(?,?,?,?,?,?)")
        .run(request.id,request.target.projectId,request.task,Date.now(),canonicalJson(request.scope),canonicalJson(request.target));
      recordIndependent(this.db,request,work);
      if (request.task === "video") {
        const parsedBody = (() => { try { return JSON.parse(request.body) as Record<string, unknown>; } catch { return {}; } })();
        this.db.prepare("INSERT INTO provider_video_receipt (request_id,scope_json,target_json,expected_json) VALUES (?,?,?,?)")
          .run(request.id, canonicalJson(request.scope), canonicalJson(request.target), canonicalJson(parsedBody.response_format ?? parsedBody.content ?? {}));
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* preserve primary error */ }
      throw error;
    }
  }
  video(requestId: string): VideoReceipt | undefined {
    return this.db.prepare("SELECT * FROM provider_video_receipt WHERE request_id = ?").get(requestId) as unknown as VideoReceipt | undefined;
  }
  recordVideo(requestId: string, interactionId: string, status: string, fileId: string | null = null): void {
    const result = this.db.prepare(`UPDATE provider_video_receipt SET interaction_id=COALESCE(interaction_id,?),remote_status=?,file_id=COALESCE(file_id,?)
      WHERE request_id=? AND (interaction_id IS NULL OR interaction_id=?) AND (file_id IS NULL OR ? IS NULL OR file_id=?)`)
      .run(interactionId, status, fileId, requestId, interactionId, fileId, fileId);
    if (result.changes !== 1) throw new Error("视频受理 ID 或素材回执冲突。");
  }
  stopVideo(requestId: string): void {
    const result = this.db.prepare("UPDATE provider_video_receipt SET stopped=1 WHERE request_id=?").run(requestId);
    if (result.changes !== 1) throw new Error("没有对应视频请求。");
  }
  /** Settlement can only be provided by a backend authority, never usage tokens or
   * the UI. A verified current provider balance already reflects debits in this table.
   */
  settle(requestId: string, verify: (record: DispatchRecord) => CreditSettlement | null): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const record = this.find(requestId);
      if (!record || record.state === "submitting" || !record.response_id) throw new Error("请求尚无终态和厂商回执，不能核销。");
      if (record.funding_kind==="explicit-paid-once") throw Error("逐笔实付授权不得使用赠金结算证明核销。");
      const proof = verify(record);
      if (!proof || proof.requestId !== requestId || proof.billingScope !== record.billing_scope ||
          proof.providerReceiptId !== record.response_id || proof.funding !== "verified-grant-only-settlement" ||
          typeof proof.proofId !== "string" || !proof.proofId.trim() ||
          !validMoney(proof.actualMicrosUsd) || proof.actualMicrosUsd > record.bound_micros_usd) throw new Error("无可信赠金扣款证明，保留费用上界。");
      this.db.prepare("INSERT INTO provider_settlement VALUES (?,?,?,?)").run(requestId, proof.proofId, proof.actualMicrosUsd, proof.providerReceiptId);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* preserve primary error */ }
      throw error;
    }
  }
  finish(requestId: string, state: Exclude<DispatchState, "submitting">, responseId: string | null,
    validatedPayloadSha256:string|null=null, failureCode: OpenAiFailureCode | null = null): void {
    if(validatedPayloadSha256!==null&&(state!=="candidate"||!responseId||!/^[a-f0-9]{64}$/u.test(validatedPayloadSha256)))
      throw Error("结构化候选回执摘要无效。");
    // Actual adapter-validated text digest and terminal receipt commit in
    // the same SQL update. Media/non-text and legacy results have no digest.
    const code = state === "uncertain" && isOpenAiFailureCode(failureCode) ? failureCode : null;
    const result = this.db.prepare(`UPDATE provider_dispatch
      SET state=?,response_id=?,validated_payload_sha256=?,openai_failure_code=? WHERE request_id=? AND state='submitting'`)
      .run(state, responseId, validatedPayloadSha256, code, requestId);
    if (result.changes !== 1) throw new Error("请求状态无法核销。");
  }
}
