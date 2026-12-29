import { DatabaseSync } from "node:sqlite";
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

/** A single application-global ledger, not a file in the mutable project.
 * Until authoritative settlement exists, every recorded bound remains held.
 */
export class DispatchLedger {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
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
    `);
  }
  close(): void { this.db.close(); }
  find(requestId: string): DispatchRecord | undefined {
    return this.db.prepare("SELECT * FROM provider_dispatch WHERE request_id = ?").get(requestId) as unknown as DispatchRecord | undefined;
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
      const row = this.db.prepare("SELECT COALESCE(SUM(bound_micros_usd),0) AS held FROM provider_dispatch WHERE billing_scope = ?").get(proof.billingScope) as { held: number };
      if (!validMoney(row.held) || proof.boundMicrosUsd > proof.availableMicrosUsd - row.held) throw new Error("该结算范围的赠金额度不足或仍有未核销请求。");
      this.db.prepare(`INSERT INTO provider_dispatch
        (request_id,billing_scope,account_id,model,model_version,target_revision,proof_id,bound_micros_usd,state)
        VALUES (?,?,?,?,?,?,?,?, 'submitting')`).run(request.id, request.scope.billingScope, request.scope.accountId,
        request.scope.model, request.scope.modelVersion, request.target.revision, proof.proofId, proof.boundMicrosUsd);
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
