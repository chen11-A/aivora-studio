import { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../core/json";
import { validMoney, type CreditEvidence, type PreparedRequest } from "./contracts";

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
        response_id TEXT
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
    `);
  }
  get database(): DatabaseSync { return this.db; }
  close(): void { if (this.ownsDb) this.db.close(); }
  find(requestId: string): DispatchRecord | undefined {
    return this.db.prepare("SELECT * FROM provider_dispatch WHERE request_id = ?").get(requestId) as unknown as DispatchRecord | undefined;
  }
  scopeUsage(billingScope: string): { heldMicrosUsd: number; settledMicrosUsd: number } {
    const row = this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN s.request_id IS NULL THEN d.bound_micros_usd ELSE 0 END), 0) AS held,
        COALESCE(SUM(COALESCE(s.actual_micros_usd, 0)), 0) AS settled
      FROM provider_dispatch d
      LEFT JOIN provider_settlement s ON d.request_id = s.request_id
      WHERE d.billing_scope = ?
    `).get(billingScope) as { held: number; settled: number };
    return { heldMicrosUsd: row.held, settledMicrosUsd: row.settled };
  }
  /** Reserve and durably mark possible submission before making the external call.
   * A crash after this commit never permits automatic retry, even if the call
   * had not yet left this process.
   */
  reserve(request: PreparedRequest, proof: CreditEvidence): void {
    if (proof.requestId !== request.id || proof.billingScope !== request.scope.billingScope ||
        !validMoney(proof.availableMicrosUsd) || !validMoney(proof.boundMicrosUsd)) throw new Error("预算保留凭据无效。");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.find(request.id)) throw new Error("该请求已保留或提交，禁止重复请求。");
      const row = this.db.prepare("SELECT COALESCE(SUM(d.bound_micros_usd),0) AS held FROM provider_dispatch d LEFT JOIN provider_settlement s ON d.request_id=s.request_id WHERE d.billing_scope = ? AND s.request_id IS NULL").get(proof.billingScope) as { held: number };
      if (!validMoney(row.held) || proof.boundMicrosUsd > proof.availableMicrosUsd - row.held) throw new Error("该结算范围的赠金额度不足或仍有未核销请求。");
      this.db.prepare(`INSERT INTO provider_dispatch
        (request_id,billing_scope,account_id,model,model_version,target_revision,proof_id,bound_micros_usd,state)
        VALUES (?,?,?,?,?,?,?,?, 'submitting')`).run(request.id, request.scope.billingScope, request.scope.accountId,
        request.scope.model, request.scope.modelVersion, request.target.revision, proof.proofId, proof.boundMicrosUsd);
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
  finish(requestId: string, state: Exclude<DispatchState, "submitting">, responseId: string | null): void {
    const result = this.db.prepare("UPDATE provider_dispatch SET state=?,response_id=? WHERE request_id=? AND state='submitting'").run(state, responseId, requestId);
    if (result.changes !== 1) throw new Error("请求状态无法核销。");
  }
}
