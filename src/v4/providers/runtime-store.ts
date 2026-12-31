import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../core/json";
import { markPaidApproval, validMoney, type Approval, type CreditEvidence, type PreparedRequest, type ProviderName } from "./contracts";
import { isRetiredModelListing, type ProviderAccountScope, type ProviderModelListing } from "./discovery";
import { DispatchLedger, type DispatchState } from "./ledger";
import { parseRetryAfterMs, quoteMaxCostCeiling, type MaxCostQuote, type QuoteParameters } from "./pricing";
export { parseRetryAfterMs, quoteMaxCostCeiling, type MaxCostQuote, type QuoteParameters };
export type FundingTier = "tier1_zero_paid" | "tier2_isolated_grant" | "tier3_unverified";
export type AutonomyTier = "collaborative" | "cautious" | "managed";
export type RuntimeTask = "director" | "image" | "video" | "voice" | "speech-alignment" | "vision";
export interface StoredProviderAccount {
  readonly videoOnly?: boolean;
  readonly scope: ProviderAccountScope; readonly label: string; readonly baseUrl?: string;
  readonly fundingTier: FundingTier; readonly grantCeilingMicrosUsd: number; readonly keyCipher: string;
  readonly models: readonly ProviderModelListing[]; readonly checkedAt?: number;
  readonly cooldownUntilMs: number; readonly lastRateLimitReason?: string;
}
export interface StoredProviderRoute {
  readonly task: RuntimeTask; readonly accountId: string; readonly credentialRevision: string; readonly modelId: string;
}
export interface RuntimePolicySettings {
  readonly grantOnlyMode: boolean; readonly autonomyTier: AutonomyTier; readonly pauseNewDispatches: boolean;
}
export interface UnclaimedReceipt {
  readonly receiptId: string; readonly requestId: string; readonly projectId: string;
  readonly task: RuntimeTask; readonly targetId: string; readonly basisJson: string; readonly payloadJson: string;
  readonly mediaPath: string | null; readonly mediaSha256: string | null; readonly createdAt: number;
}
export interface RateLimitClassification {
  readonly kind: "rpm_or_tpm" | "concurrency" | "quota_exhausted";
  readonly retryAfterMs: number; readonly cooldownUntilMs: number; readonly summary: string;
}
/**
 * Single application-global SQLite WAL runtime store (`<userData>/runtime.v4.sqlite`).
 * Owns provider accounts, routes, runtime policy, atomic budget reservations (`DispatchLedger`),
 * and crash-safe unclaimed receipts so cross-WAL-DB two-phase commit is never assumed.
 */
export type FundingProof = {
  scope: ProviderAccountScope; tier: Exclude<FundingTier,"tier3_unverified">;
  proofId: string; expiresAt: number; ceilingMicrosUsd: number;
};
// Only an independent main-process verifier may produce evidence. Never deserialize one from IPC.
export type VerifyFunding = (scope: ProviderAccountScope, now: number) => FundingProof | null;
export class RuntimeStore {
  verifiedFunding(account: StoredProviderAccount, now: number) {
    const proof = this.verifyFunding?.(account.scope, now);
    if (!proof || !proof.proofId.trim() || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= now ||
        proof.tier !== account.fundingTier || !validMoney(proof.ceilingMicrosUsd) ||
        canonicalJson(proof.scope) !== canonicalJson(account.scope) ||
        (proof.tier === "tier2_isolated_grant" && proof.ceilingMicrosUsd < account.grantCeilingMicrosUsd)) return null;
    return proof;
  }
  settingsEpoch = 0;
  private readonly db: DatabaseSync;
  readonly ledger: DispatchLedger;
  constructor(readonly path: string, private readonly verifyFunding?: VerifyFunding) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS runtime_settings (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
        grant_only_mode INTEGER NOT NULL DEFAULT 1 CHECK(grant_only_mode IN (0, 1)),
        autonomy_tier TEXT NOT NULL DEFAULT 'collaborative' CHECK(autonomy_tier IN ('collaborative', 'cautious', 'managed')),
        pause_new_dispatches INTEGER NOT NULL DEFAULT 0 CHECK(pause_new_dispatches IN (0, 1))
      ) STRICT;
      INSERT OR IGNORE INTO runtime_settings (singleton, grant_only_mode, autonomy_tier, pause_new_dispatches)
      VALUES (1, 1, 'collaborative', 0);
      CREATE TABLE IF NOT EXISTS provider_accounts (
        account_id TEXT PRIMARY KEY NOT NULL,
        provider TEXT NOT NULL CHECK(provider IN ('google', 'openai', 'volcengine')),
        label TEXT NOT NULL,
        credential_revision TEXT NOT NULL,
        billing_scope TEXT NOT NULL,
        remote_project_id TEXT NOT NULL,
        base_url TEXT,
        funding_tier TEXT NOT NULL DEFAULT 'tier3_unverified' CHECK(funding_tier IN ('tier1_zero_paid', 'tier2_isolated_grant', 'tier3_unverified')),
        grant_ceiling_micros_usd INTEGER NOT NULL DEFAULT 0 CHECK(grant_ceiling_micros_usd >= 0),
        key_cipher TEXT NOT NULL,
        models_json TEXT NOT NULL DEFAULT '[]',
        checked_at INTEGER,
        cooldown_until_ms INTEGER NOT NULL DEFAULT 0,
        last_rate_limit_reason TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS provider_routes (
        task TEXT PRIMARY KEY NOT NULL,
        account_id TEXT NOT NULL,
        credential_revision TEXT NOT NULL,
        model_id TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS unclaimed_receipts (
        receipt_id TEXT PRIMARY KEY NOT NULL,
        request_id TEXT UNIQUE NOT NULL,
        project_id TEXT NOT NULL,
        task TEXT NOT NULL,
        target_id TEXT NOT NULL,
        basis_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        media_path TEXT,
        media_sha256 TEXT,
        created_at INTEGER NOT NULL,
        claimed_at INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS unclaimed_receipts_project ON unclaimed_receipts(project_id, claimed_at);
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!this.db.prepare("SELECT name FROM pragma_table_info('provider_accounts') WHERE name='video_only'").get())
        this.db.exec("ALTER TABLE provider_accounts ADD COLUMN video_only INTEGER NOT NULL DEFAULT 0 CHECK(video_only IN (0,1))");
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    this.ledger = new DispatchLedger(this.db);
  }
  close(): void { this.db.close(); }
  getPolicy(): RuntimePolicySettings {
    const row = this.db.prepare("SELECT grant_only_mode, autonomy_tier, pause_new_dispatches FROM runtime_settings WHERE singleton = 1")
      .get() as { grant_only_mode: number; autonomy_tier: AutonomyTier; pause_new_dispatches: number };
    return {
      grantOnlyMode: row.grant_only_mode === 1,
      autonomyTier: row.autonomy_tier,
      pauseNewDispatches: row.pause_new_dispatches === 1,
    };
  }
  setPolicy(patch: Partial<RuntimePolicySettings>): RuntimePolicySettings {
    this.settingsEpoch++;
    const current = this.getPolicy();
    const next: RuntimePolicySettings = {
      grantOnlyMode: patch.grantOnlyMode ?? current.grantOnlyMode,
      autonomyTier: patch.autonomyTier ?? current.autonomyTier,
      pauseNewDispatches: patch.pauseNewDispatches ?? current.pauseNewDispatches,
    };
    if (!["collaborative", "cautious", "managed"].includes(next.autonomyTier)) {
      throw new Error("自主权档位无效。");
    }
    this.db.prepare("UPDATE runtime_settings SET grant_only_mode=?, autonomy_tier=?, pause_new_dispatches=? WHERE singleton=1")
      .run(next.grantOnlyMode ? 1 : 0, next.autonomyTier, next.pauseNewDispatches ? 1 : 0);
    return next;
  }
  listAccounts(): StoredProviderAccount[] {
    const rows = this.db.prepare("SELECT * FROM provider_accounts ORDER BY rowid").all() as Record<string, unknown>[];
    return rows.map((row) => this.mapAccount(row));
  }
  findAccount(accountId: string): StoredProviderAccount | undefined {
    const row = this.db.prepare("SELECT * FROM provider_accounts WHERE account_id = ?").get(accountId) as Record<string, unknown> | undefined;
    return row ? this.mapAccount(row) : undefined;
  }
  private mapAccount(row: Record<string, unknown>): StoredProviderAccount {
    return {
      scope: {
        provider: row.provider as ProviderName,
        accountId: String(row.account_id),
        credentialRevision: String(row.credential_revision),
        billingScope: String(row.billing_scope),
        remoteProjectId: String(row.remote_project_id),
      },
      label: String(row.label),
      ...(row.video_only === 1 ? {videoOnly:true} : {}),
      ...(row.base_url ? { baseUrl: String(row.base_url) } : {}),
      fundingTier: row.funding_tier as FundingTier,
      grantCeilingMicrosUsd: Number(row.grant_ceiling_micros_usd),
      keyCipher: String(row.key_cipher),
      models: JSON.parse(String(row.models_json)) as ProviderModelListing[],
      ...(typeof row.checked_at === "number" ? { checkedAt: row.checked_at } : {}),
      cooldownUntilMs: Number(row.cooldown_until_ms ?? 0),
      ...(row.last_rate_limit_reason ? { lastRateLimitReason: String(row.last_rate_limit_reason) } : {}),
    };
  }
  saveAccount(account: Omit<StoredProviderAccount, "cooldownUntilMs"> & { cooldownUntilMs?: number }): void {
    this.settingsEpoch++;
    this.db.prepare(`
      INSERT OR REPLACE INTO provider_accounts
        (account_id, provider, label, credential_revision, billing_scope, remote_project_id, base_url,
         funding_tier, grant_ceiling_micros_usd, key_cipher, models_json, checked_at, cooldown_until_ms, last_rate_limit_reason, video_only)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      account.scope.accountId,
      account.scope.provider,
      account.label,
      account.scope.credentialRevision,
      account.scope.billingScope,
      account.scope.remoteProjectId,
      account.baseUrl ?? null,
      account.fundingTier,
      account.grantCeilingMicrosUsd,
      account.keyCipher,
      JSON.stringify(account.models),
      account.checkedAt ?? null,
      account.cooldownUntilMs ?? 0,
      account.lastRateLimitReason ?? null, account.videoOnly ? 1 : 0,
    );
  }
  importIfMissing(account: StoredProviderAccount) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.db.prepare("SELECT 1 FROM provider_accounts WHERE provider=? OR account_id=?").get(account.scope.provider, account.scope.accountId))
        throw Error("v4 已有此服务商连接。未覆盖、未添加重复连接。");
      this.saveAccount(account);
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
  updateAccountModels(account: ProviderAccountScope, models: readonly ProviderModelListing[], checkedAt: number): void {
    this.settingsEpoch++;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.findAccount(account.accountId);
      if (!current || canonicalJson(current.scope) !== canonicalJson(account)) {
        throw new Error("当前供应商账户已变化，发现结果失效。");
      }
      this.db.prepare("UPDATE provider_accounts SET models_json = ?, checked_at = ? WHERE account_id = ?")
        .run(JSON.stringify(models), checkedAt, account.accountId);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }
  setAccountFundingPolicy(
    accountId: string,
    fundingTier: FundingTier,
    grantCeilingMicrosUsd: number,
    billingScope?: string,
  ): StoredProviderAccount {
    this.settingsEpoch++;
    if (!["tier1_zero_paid", "tier2_isolated_grant", "tier3_unverified"].includes(fundingTier)) {
      throw new Error("资金证明等级无效。");
    }
    if (!validMoney(grantCeilingMicrosUsd)) throw new Error("硬性赠金上限金额无效。");
    if (fundingTier === "tier2_isolated_grant" && grantCeilingMicrosUsd <= 0) {
      throw new Error("隔离纯赠金账户必须设置大于 0 的硬性总额度上限。");
    }
    const existing = this.findAccount(accountId);
    if (!existing) throw new Error("模型账户不存在。");
    const nextScope = billingScope?.trim()
      ? billingScope.trim()
      : existing.scope.billingScope === "unverified"
        ? `${existing.scope.provider}:${existing.scope.remoteProjectId !== "unverified" ? existing.scope.remoteProjectId : existing.scope.accountId}`
        : existing.scope.billingScope;
    const normalizedCeiling = fundingTier === "tier2_isolated_grant" ? grantCeilingMicrosUsd : 0;
    this.db.prepare("UPDATE provider_accounts SET funding_tier=?, grant_ceiling_micros_usd=?, billing_scope=? WHERE account_id=?")
      .run(fundingTier, normalizedCeiling, nextScope, accountId);
    return this.findAccount(accountId)!;
  }
  removeAccount(accountId: string): void {
    this.settingsEpoch++;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM provider_accounts WHERE account_id = ?").run(accountId);
      this.db.prepare("DELETE FROM provider_routes WHERE account_id = ?").run(accountId);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }
  listRoutes(): StoredProviderRoute[] {
    const rows = this.db.prepare("SELECT task, account_id, credential_revision, model_id FROM provider_routes ORDER BY rowid").all() as Record<string, unknown>[];
    return rows.map((row) => ({
      task: row.task as RuntimeTask,
      accountId: String(row.account_id),
      credentialRevision: String(row.credential_revision),
      modelId: String(row.model_id),
    }));
  }
  setRoute(route: StoredProviderRoute): void {
    if (route.task !== "video" && this.findAccount(route.accountId)?.videoOnly) throw Error("此连接仅允许视频生成。");
    this.settingsEpoch++;
    this.db.prepare("INSERT OR REPLACE INTO provider_routes (task, account_id, credential_revision, model_id) VALUES (?, ?, ?, ?)")
      .run(route.task, route.accountId, route.credentialRevision, route.modelId);
  }
  clearRoute(task: RuntimeTask): void {
    this.settingsEpoch++;
    this.db.prepare("DELETE FROM provider_routes WHERE task = ?").run(task);
  }
  classifyAndRecordRateLimit(
    accountId: string,
    retryAfterHeader: string | null | undefined,
    bodyText: string,
    now = Date.now(),
  ): RateLimitClassification {
    const lower = bodyText.toLowerCase();
    const kind: RateLimitClassification["kind"] =
      lower.includes("insufficient_quota") || lower.includes("billing") || lower.includes("credit") || lower.includes("resource_exhausted") && lower.includes("quota")
        ? "quota_exhausted"
        : lower.includes("concurren") || lower.includes("too many active")
          ? "concurrency"
          : "rpm_or_tpm";
    const retryAfterMs = kind === "quota_exhausted"
      ? Math.max(60_000, parseRetryAfterMs(retryAfterHeader, now))
      : parseRetryAfterMs(retryAfterHeader, now);
    const cooldownUntilMs = now + retryAfterMs;
    const summary = kind === "quota_exhausted"
      ? "配额或赠金已耗尽（429），已暂停该账户派发，不会自动切换实付或更贵模型。"
      : kind === "concurrency"
        ? `并发达到上限（429），按 Retry-After 冷却 ${Math.ceil(retryAfterMs / 1000)} 秒。`
        : `请求速率触发限流（429），按 Retry-After 冷却 ${Math.ceil(retryAfterMs / 1000)} 秒。`;
    this.db.prepare("UPDATE provider_accounts SET cooldown_until_ms = ?, last_rate_limit_reason = ? WHERE account_id = ?")
      .run(cooldownUntilMs, summary, accountId);
    return { kind, retryAfterMs, cooldownUntilMs, summary };
  }
  /**
   * Evaluates the R3 3-Tier Grant-Only Guardrail and returns valid Approval + CreditEvidence
   * only when the account + route + funding policy provably prevents unauthorized paid charges.
   */
  authorizeRequest(
    request: PreparedRequest,
    runtimeTask: RuntimeTask,
    quoteParams: QuoteParameters = {},
    options: { now?: number; singleRequestOverrideId?: string } = {},
  ): { approval: Approval; credit: CreditEvidence; quote: MaxCostQuote | null } {
    const now = options.now ?? Date.now();
    const policy = this.getPolicy();
    if (policy.pauseNewDispatches) {
      throw new Error("已暂停新远程任务派发；未发起网络请求。");
    }
    const account = this.findAccount(request.scope.accountId);
    if (!account || account.scope.credentialRevision !== request.scope.credentialRevision) {
      throw new Error("供应商账户不存在或密钥修订已变化，禁止派发。");
    }
    if (account.videoOnly && runtimeTask !== "video") throw Error("此连接仅允许视频生成。");
    if (account.scope.provider !== (request.scope.provider ?? "google") ||
        account.scope.billingScope !== request.scope.billingScope ||
        account.scope.remoteProjectId !== request.scope.remoteProjectId) {
      throw new Error("供应商、结算范围或项目已变化，请重新核对。");
    }
    if (account.cooldownUntilMs > now) {
      throw new Error(account.lastRateLimitReason ?? "账户处于 429 限流冷却期，禁止盲目重试或切换更贵模型。");
    }
    if (isRetiredModelListing({ id: request.scope.model }, now)) {
      throw new Error(`模型 ${request.scope.model} 已停用或列入退役名单，禁止派发。`);
    }
    const evidence = this.verifiedFunding(account, now);
    if (account.fundingTier !== "tier3_unverified" && (!evidence || account.scope.billingScope !== request.scope.billingScope ||
        account.scope.remoteProjectId !== request.scope.remoteProjectId || account.scope.provider !== request.scope.provider))
      throw new Error("缺独立、有效且与本账户和结算项目一致的资金证明。自填等级不授权发送。");
    if (account.fundingTier === "tier1_zero_paid") {
      const expiresAt = Math.min(evidence!.expiresAt, now + 10 * 60 * 1000);
      return {
        approval: { requestId: request.id, maxMicrosUsd: 0, expiresAt },
        credit: {
          requestId: request.id,
          billingScope: request.scope.billingScope,
          proofId: evidence!.proofId + ":" + request.id,
          availableMicrosUsd: 0,
          boundMicrosUsd: 0,
          expiresAt,
          funding: "provider-enforced-credits-only",
        },
        quote: null,
      };
    }
    const quote = quoteMaxCostCeiling(
      (request.scope.provider ?? account.scope.provider),
      request.scope.model,
      runtimeTask,
      quoteParams,
      now,
    );
    if (!quote) {
      throw new Error(`模型 ${request.scope.model} 单价未知或无法计算最大费用上界（Max Cost Ceiling），禁止派发。`);
    }
    if (account.fundingTier === "tier2_isolated_grant") {
      const usage = this.ledger.scopeUsage(request.scope.billingScope);
      const availableAfterSettled = account.grantCeilingMicrosUsd - usage.settledMicrosUsd;
      const remaining = availableAfterSettled - usage.heldMicrosUsd;
      if (availableAfterSettled <= 0 || quote.maxMicrosUsd > remaining) {
        throw new Error(
          `隔离赠金余额不足（剩余可用 $${(Math.max(0, remaining) / 1_000_000).toFixed(4)}，本次费用上界 $${(quote.maxMicrosUsd / 1_000_000).toFixed(4)}），禁止派发。`,
        );
      }
      return {
        approval: { requestId: request.id, maxMicrosUsd: quote.maxMicrosUsd, expiresAt: quote.expiresAt },
        credit: {
          requestId: request.id,
          billingScope: request.scope.billingScope,
          proofId: evidence!.proofId + ":" + request.id,
          availableMicrosUsd: availableAfterSettled,
          boundMicrosUsd: quote.maxMicrosUsd,
          expiresAt: Math.min(evidence!.expiresAt, quote.expiresAt),
          funding: "provider-enforced-credits-only",
        },
        quote,
      };
    }
    // tier3_unverified: Bound-card postpaid or unverified mixed pool.
    if (policy.grantOnlyMode) {
      throw new Error("赠金-only 护栏已开启：当前账户未登记物理零实付或无自动扣卡隔离赠金证明（Tier 3），禁止派发。");
    }
    if (options.singleRequestOverrideId !== request.id) {
      throw new Error("绑卡或混合资金账户（Tier 3）禁止自动或托管派发，必须逐笔确认本次请求的费用上限。");
    }
    return {
      approval: { requestId: request.id, maxMicrosUsd: quote.maxMicrosUsd, expiresAt: quote.expiresAt },
      credit: markPaidApproval({
        requestId: request.id,
        paidProvider: account.scope.provider,
        billingScope: request.scope.billingScope,
        proofId: `tier3-single-override:${account.scope.accountId}:${request.id}`,
        availableMicrosUsd: quote.maxMicrosUsd,
        boundMicrosUsd: quote.maxMicrosUsd,
        expiresAt: quote.expiresAt,
        funding: "explicit-paid-once",
      }),
      quote,
    };
  }
  /**
   * Atomically stages a completed remote payload in `runtime.v4.sqlite` and marks `provider_dispatch`
   * terminal in ONE single-DB WAL transaction before projecting into `project.v4.sqlite`.
   */
  stageCompletedReceipt(input: {
    requestId: string;
    responseId: string | null;
    dispatchState?: Exclude<DispatchState, "submitting">;
    projectId: string;
    task: RuntimeTask;
    targetId: string;
    basis: unknown;
    payload: unknown;
    mediaPath?: string | null;
    mediaSha256?: string | null;
    now?: number;
  }): UnclaimedReceipt {
    const createdAt = input.now ?? Date.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db.prepare("SELECT * FROM unclaimed_receipts WHERE request_id = ?")
        .get(input.requestId) as Record<string, unknown> | undefined;
      if (existing) {
        this.db.exec("COMMIT");
        return this.mapReceipt(existing);
      }
      const dispatch = this.ledger.find(input.requestId);
      if (dispatch && dispatch.state === "submitting") {
        this.ledger.finish(input.requestId, input.dispatchState ?? "candidate", input.responseId);
      }
      const receiptId = randomUUID();
      const basisJson = canonicalJson(input.basis);
      const payloadJson = canonicalJson(input.payload);
      this.db.prepare(`
        INSERT INTO unclaimed_receipts
          (receipt_id, request_id, project_id, task, target_id, basis_json, payload_json, media_path, media_sha256, created_at, claimed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(
        receiptId,
        input.requestId,
        input.projectId,
        input.task,
        input.targetId,
        basisJson,
        payloadJson,
        input.mediaPath ?? null,
        input.mediaSha256 ?? null,
        createdAt,
      );
      this.db.exec("COMMIT");
      return {
        receiptId,
        requestId: input.requestId,
        projectId: input.projectId,
        task: input.task,
        targetId: input.targetId,
        basisJson,
        payloadJson,
        mediaPath: input.mediaPath ?? null,
        mediaSha256: input.mediaSha256 ?? null,
        createdAt,
      };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw error;
    }
  }
  listUnclaimedReceipts(projectId: string): UnclaimedReceipt[] {
    const rows = this.db.prepare(
      "SELECT * FROM unclaimed_receipts WHERE project_id = ? AND claimed_at IS NULL ORDER BY created_at ASC, rowid ASC",
    ).all(projectId) as Record<string, unknown>[];
    return rows.map((row) => this.mapReceipt(row));
  }
  markReceiptClaimed(receiptId: string, now = Date.now()): void {
    this.db.prepare("UPDATE unclaimed_receipts SET claimed_at = COALESCE(claimed_at, ?) WHERE receipt_id = ?")
      .run(now, receiptId);
  }
  private mapReceipt(row: Record<string, unknown>): UnclaimedReceipt {
    return {
      receiptId: String(row.receipt_id),
      requestId: String(row.request_id),
      projectId: String(row.project_id),
      task: row.task as RuntimeTask,
      targetId: String(row.target_id),
      basisJson: String(row.basis_json),
      payloadJson: String(row.payload_json),
      mediaPath: row.media_path ? String(row.media_path) : null,
      mediaSha256: row.media_sha256 ? String(row.media_sha256) : null,
      createdAt: Number(row.created_at),
    };
  }
}
