import { computeAutoFillOAuthRouting } from "../../shared/oauth-model-routing";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { ChatGptRegistrations } from "../auth/chatgpt-registrations";
import type { SecretVault } from "../auth/secret-vault";
import {
  type AccountCatalog,
  allowsProviderUse,
  HttpBaseUrlSchema,
  CHATGPT_MEDIA_UNSUPPORTED,
  GEMINI_OMNI_VIDEO_MODEL,
  isChatGptScriptModel,
  isOmniVideoConfig,
  isVideoOnlyProvider,
  SaveProviderConfigInputSchema,
  type CapabilityKey,
  type ModelCenterSnapshot,
  type ModelRouting,
  type OAuthAccountView,
  type ProviderConfigView,
  type ProviderPurpose,
  type SaveProviderConfigInput,
} from "../../shared/types/provider";
import { initGlobalSchema } from "./schema";
import { ConnectionIdentity, readCatalog, makeKeyHint } from "./connection-identity";
import { openSqlite, type SqliteDriver } from "./sqlite-driver";
import { getWorkerCapabilities } from "../providers/worker-capabilities";

// Valid for the view schema, but cannot be saved or used as an HTTP endpoint.
const BLOCKED_BASE_URL = "about:blank";

type ProviderRow = {
  id: string;
  name: string;
  protocol: ProviderConfigView["protocol"];
  purpose: ProviderPurpose | null;
  base_url: string;
  models_json: string;
  secret_cipher_b64: string | null;
  secondary_cipher_b64: string | null;
  key_hint: string | null;
  enabled: number;
  last_test_ok: number | null;
  last_test_message: string | null;
  updated_at: string;
};

type OAuthRow = {
  provider_id: OAuthAccountView["providerId"];
  display_name: string;
  status: OAuthAccountView["status"];
  account_label: string | null;
  models_json: string;
  model_catalog_json: string | null;
  note: string | null;
  updated_at: string | null;
};


type RoutingRow = {
  capability: CapabilityKey;
  source: "oauth" | "provider";
  source_id: string;
  model_id: string;
};


export class GlobalConfigStore {
  readonly identity: ConnectionIdentity;
  readonly chatGptRegistrations: ChatGptRegistrations;
  private readonly db: SqliteDriver;

  constructor(
    appDataDir: string,
    private readonly vault: SecretVault,
  ) {
    this.db = openSqlite(join(appDataDir, "global.db"));
    initGlobalSchema(this.db);
    this.identity = new ConnectionIdentity(this.db);
    this.chatGptRegistrations = new ChatGptRegistrations(this.db, this.vault);
    this.migrateLegacyProviderPurposes();
    this.seedDefaultOAuthRows();
  }

  private migrateLegacyProviderPurposes(): void {
    this.db.transaction(() => {
      const legacy = this.db.all<Pick<ProviderRow, "id" | "name" | "protocol" | "base_url" | "models_json">>(
        "SELECT id, name, protocol, base_url, models_json FROM provider_configs WHERE purpose IS NULL",
      );
      if (!legacy.length) return;
      const routes = this.db.all<RoutingRow>("SELECT capability, source, source_id, model_id FROM model_routing");
      for (const row of legacy) {
        const provider = { ...row, baseUrl: row.base_url, models: JSON.parse(row.models_json) as string[] };
        // An older catalog refresh widened the named Omni preset and auto-assigned
        // these two defaults. Do not narrow custom connections or explicit general use.
        const assigned = routes.filter((r) => r.source === "provider" && r.source_id === row.id);
        const matches = (cap: CapabilityKey, id: string) =>
          assigned.some((r) => r.capability === cap && r.model_id === id) && provider.models.includes(id);
        const expanded = assigned.length === 3 &&
          routes.some((r) => r.capability === "script" && r.source === "oauth" && r.source_id === "chatgpt-web") &&
          isVideoOnlyProvider({ ...provider, models: [GEMINI_OMNI_VIDEO_MODEL] }) &&
          matches("video", GEMINI_OMNI_VIDEO_MODEL) && matches("image", "gemini-nano-banana-2.1") &&
          matches("tts", "gemini-3.8-flash-tts");
        if (expanded) {
          // Preserve the original catalog and bindings on disk. The scoped view and
          // credential gate enforce the restriction before any job can be prepared.
          this.db.run("UPDATE provider_configs SET purpose = 'video-only', last_test_ok = NULL, last_test_message = NULL WHERE id = ? AND purpose IS NULL", row.id);
          continue;
        }
        const limited = isVideoOnlyProvider(provider);
        this.db.run("UPDATE provider_configs SET purpose = ? WHERE id = ? AND purpose IS NULL", limited ? "video-only" : "general", row.id);
      }
    });
  }

  private seedDefaultOAuthRows(): void {
    const defaults: Array<[OAuthAccountView["providerId"], string, string]> = [
      ["chatgpt-web", "ChatGPT 官方账号", "使用系统浏览器 PKCE 授权，凭据经系统加密库加密"],
      ["grok-web", "Grok (xAI) 账号", "支持浏览器 OAuth 与 Device Code 登录，可用于剧本/生图/视频"],
    ];
    for (const [id, name, note] of defaults) {
      this.db.run(
        `INSERT OR IGNORE INTO oauth_accounts (provider_id, display_name, status, models_json, note)
         VALUES (?, ?, 'disconnected', '[]', ?)`,
        id,
        name,
        note,
      );
    }
  }

  getSnapshot(): ModelCenterSnapshot {
    const oauthRows = this.db.all<OAuthRow>(
      `SELECT provider_id, display_name, status, account_label, models_json, model_catalog_json, note, updated_at
       FROM oauth_accounts
       WHERE provider_id IN ('chatgpt-web', 'grok-web')
       ORDER BY provider_id ASC`,
    );
    this.chatGptRegistrations.flagLegacySession(oauthRows);
    const providerRows = this.db.all<ProviderRow>(
      `SELECT * FROM provider_configs ORDER BY updated_at DESC`,
    );
    const routingRows = this.db.all<RoutingRow>(
      `SELECT capability, source, source_id, model_id FROM model_routing`,
    );

    const routing: ModelRouting = {
      script: null,
      image: null,
      video: null,
      tts: null,
      spatial3d: null,
      lipsync: null,
      sts: null,
    };
    const providers = providerRows.map((row) => this.toProviderView(row));
    for (const row of routingRows) {
      // Hide incompatible legacy assignments, including those created before scopes existed.
      if (row.source === "oauth" && row.source_id === "chatgpt-web" &&
          (row.capability !== "script" || !isChatGptScriptModel(row.model_id))) continue;
      const provider = row.source === "provider" ? providers.find((p) => p.id === row.source_id) : undefined;
      if (provider && !allowsProviderUse(provider, row.capability, row.model_id)) continue;
      if (row.capability in routing) {
        routing[row.capability] = {
          source: row.source,
          sourceId: row.source_id,
          modelId: row.model_id,
        };
      }
    }

    const vaultAvailable = this.vault.isAvailable();
    return {
      vaultAvailable,
      oauthAccounts: oauthRows.map((row) => ({
        providerId: row.provider_id,
        displayName: row.display_name,
        status: vaultAvailable ? row.status : "disconnected",
        accountLabel: vaultAvailable ? row.account_label : null,
        catalog: vaultAvailable ? readCatalog(row.model_catalog_json) : undefined,
        models: (JSON.parse(row.models_json) as string[]).filter((model) => row.provider_id !== "chatgpt-web" || isChatGptScriptModel(model)),
        note: vaultAvailable
          ? row.note
          : "未登录／本机无法安全保存凭证（当前系统加密凭据库不可用，已拒绝明文保存）",
        updatedAt: row.updated_at,
      })),
      providers,
      routing,
    };
  }

  saveProvider(rawInput: SaveProviderConfigInput): ProviderConfigView {
    const input = SaveProviderConfigInputSchema.parse(rawInput);
    const now = new Date().toISOString();
    const id = input.id?.trim() || `prv_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const existing = this.db.get<ProviderRow>(`SELECT * FROM provider_configs WHERE id = ?`, id);

    const purpose = existing?.purpose === "video-only" || isVideoOnlyProvider(input) ? "video-only" : "general";
    if (purpose === "video-only" && (input.purpose === "general" || !isOmniVideoConfig(input))) {
      throw new Error("该连接仅限 Google 官方 Omni 视频，不能复用它的密钥或更改为其他用途。");
    }
    const destinationChanged = Boolean(existing && (existing.protocol !== input.protocol || existing.base_url !== input.baseUrl || existing.purpose !== purpose));
    const credentialsChanged = destinationChanged || Boolean(input.apiKey?.trim() || input.secondaryKey?.trim());
    const google = input.protocol === "gemini-official";
    const resetTest = credentialsChanged || existing?.purpose !== purpose || (google && existing?.models_json !== JSON.stringify(input.models));
    let secretCipher = destinationChanged ? null : existing?.secret_cipher_b64 ?? null;
    let keyHint = destinationChanged || google ? null : existing?.key_hint ?? null;
    if (input.apiKey && input.apiKey.trim()) {
      secretCipher = this.vault.encryptToBase64(input.apiKey.trim());
      if (!google) keyHint = makeKeyHint(input.apiKey);
    }

    let secondaryCipher = destinationChanged ? null : existing?.secondary_cipher_b64 ?? null;
    if (input.secondaryKey && input.secondaryKey.trim()) {
      secondaryCipher = this.vault.encryptToBase64(input.secondaryKey.trim());
    }

    this.db.transaction(() => {
      if (!existing || credentialsChanged) this.identity.rotate("provider", id);
      this.db.run(
        `INSERT INTO provider_configs (
           id, name, protocol, purpose, base_url, models_json, secret_cipher_b64, secondary_cipher_b64,
           key_hint, enabled, last_test_ok, last_test_message, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           protocol = excluded.protocol,
           purpose = excluded.purpose,
           base_url = excluded.base_url,
           models_json = excluded.models_json,
           secret_cipher_b64 = excluded.secret_cipher_b64,
           secondary_cipher_b64 = excluded.secondary_cipher_b64,
           key_hint = excluded.key_hint,
           enabled = excluded.enabled,
           last_test_ok = excluded.last_test_ok,
           last_test_message = excluded.last_test_message,
           updated_at = excluded.updated_at`,
        id,
        input.name,
        input.protocol,
        purpose,
        input.baseUrl,
        JSON.stringify(input.models),
        secretCipher,
        secondaryCipher,
        keyHint,
        input.enabled ? 1 : 0,
        resetTest ? null : existing?.last_test_ok ?? null,
        resetTest ? null : existing?.last_test_message ?? null,
        now,
      );
    });

    const saved = this.db.get<ProviderRow>(`SELECT * FROM provider_configs WHERE id = ?`, id);
    if (!saved) throw new Error("保存模型厂家失败");
    return this.toProviderView(saved);
  }

  deleteProvider(providerId: string): void {
    this.db.transaction(() => {
      this.identity.rotate("provider", providerId);
      this.db.run(`DELETE FROM provider_configs WHERE id = ?`, providerId);
      this.db.run(`DELETE FROM model_routing WHERE source = 'provider' AND source_id = ?`, providerId);
    });
  }

  updateRouting(routing: ModelRouting): ModelRouting {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      const capabilities: CapabilityKey[] = ["script", "image", "video", "tts", "spatial3d", "lipsync", "sts"];
      for (const cap of capabilities) {
        const binding = routing[cap];
        // 旧版调用方不带新路由键（undefined）时保持原路由不变，只有显式 null 才清除
        if (binding === undefined) continue;
        if (!binding) {
          this.db.run(`DELETE FROM model_routing WHERE capability = ?`, cap);
        } else {
          if (binding.source === "oauth" && binding.sourceId === "chatgpt-web" &&
              (cap !== "script" || !isChatGptScriptModel(binding.modelId))) throw new Error(CHATGPT_MEDIA_UNSUPPORTED);
          if (binding.source === "provider") {
            const row = this.db.get<ProviderRow>("SELECT * FROM provider_configs WHERE id = ?", binding.sourceId);
            if (row?.purpose === "video-only" && !allowsProviderUse(this.toProviderView(row), cap, binding.modelId)) {
              throw new Error("该 Google 连接仅可分配给 Omni 视频生成。");
            }
          }
          this.db.run(
            `INSERT INTO model_routing (capability, source, source_id, model_id, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(capability) DO UPDATE SET
               source = excluded.source,
               source_id = excluded.source_id,
               model_id = excluded.model_id,
               updated_at = excluded.updated_at`,
            cap,
            binding.source,
            binding.sourceId,
            binding.modelId,
            now,
          );
        }
      }
    });
    return this.getSnapshot().routing;
  }

  // Unspecified use is denied for a scoped connection. Only catalogue checks and a video
  // job carrying the exact allowed model can obtain its credential, including on recovery.
  getProviderCredentials(providerId: string, use?: "catalog" | { kind: "video"; modelId: string }): {
    view: ProviderConfigView;
    apiKey: string;
    secondaryKey: string | null;
  } | null {
    const row = this.db.get<ProviderRow>(`SELECT * FROM provider_configs WHERE id = ?`, providerId);
    if (!row) return null;
    const view = this.toProviderView(row);
    if (view.baseUrl === BLOCKED_BASE_URL) return null;
    if (isVideoOnlyProvider(view) && (!isOmniVideoConfig(view) ||
        (use !== "catalog" && (!use || !view.enabled || !allowsProviderUse(view, use.kind, use.modelId))))) return null;
    const apiKey = row.secret_cipher_b64 ? this.vault.decryptFromBase64(row.secret_cipher_b64) : "";
    const secondaryKey = row.secondary_cipher_b64
      ? this.vault.decryptFromBase64(row.secondary_cipher_b64)
      : null;
    return { view, apiKey, secondaryKey };
  }

  encryptRecoveryReference(value: string): string { return this.vault.encryptToBase64(value); }
  decryptRecoveryReference(value: string): string { return this.vault.decryptFromBase64(value); }

  recordProviderTestResult(providerId: string, ok: boolean, message: string): void {
    const now = new Date().toISOString();
    this.db.run(
      `UPDATE provider_configs SET last_test_ok = ?, last_test_message = ?, updated_at = ? WHERE id = ?`,
      ok ? 1 : 0,
      message,
      now,
      providerId,
    );
  }

  recordProviderTestResultIfUnchanged(providerId: string, tested: NonNullable<ReturnType<GlobalConfigStore["getProviderCredentials"]>>, ok: boolean, message: string): boolean {
    const current = this.getProviderCredentials(providerId, "catalog");
    if (!current || current.view.purpose !== tested.view.purpose || current.view.protocol !== tested.view.protocol || current.view.baseUrl !== tested.view.baseUrl || current.apiKey !== tested.apiKey || current.secondaryKey !== tested.secondaryKey) return false;
    if (current.view.protocol === "gemini-official" && JSON.stringify(current.view.models) !== JSON.stringify(tested.view.models)) return false;
    this.recordProviderTestResult(providerId, ok, message);
    return true;
  }

  saveProviderModelsIfUnchanged(requested: NonNullable<ReturnType<GlobalConfigStore["getProviderCredentials"]>>, models: string[]): boolean {
    if (!models.length) return false;
    return this.db.transaction(() => {
      const current = this.getProviderCredentials(requested.view.id, "catalog");
      if (!current || current.apiKey !== requested.apiKey || current.secondaryKey !== requested.secondaryKey) return false;
      const { id, name, protocol, purpose, baseUrl, enabled, updatedAt } = current.view;
      const old = requested.view;
      if (old.updatedAt !== updatedAt || old.name !== name || old.protocol !== protocol || old.purpose !== purpose ||
          old.baseUrl !== baseUrl || old.enabled !== enabled || JSON.stringify(old.models) !== JSON.stringify(current.view.models)) return false;
      this.saveProvider({ id, name, protocol, purpose, baseUrl, enabled, models });
      return true;
    });
  }

  saveOAuthSession(input: {
    refreshOnly?: boolean;
    providerId: OAuthAccountView["providerId"];
    status: OAuthAccountView["status"];
    accountLabel: string | null;
    models: string[];
    catalog?: AccountCatalog;
    sessionPayload: Record<string, unknown> | null;
    note?: string;
  }): void {
    const now = new Date().toISOString();
    const cipher = input.sessionPayload
      ? this.vault.encryptToBase64(JSON.stringify(input.sessionPayload))
      : null;
    this.db.transaction(() => {
      if (input.providerId === "chatgpt-web" && input.sessionPayload?.subject) this.chatGptRegistrations.remember(input.sessionPayload);
      if (!input.refreshOnly || input.status !== "connected") this.identity.rotate("oauth", input.providerId);
      this.db.run(
        `UPDATE oauth_accounts
         SET status = ?, account_label = ?, models_json = ?, model_catalog_json = ?, session_cipher_b64 = ?, note = COALESCE(?, note), updated_at = ?
         WHERE provider_id = ?`,
        input.status,
        input.accountLabel,
        JSON.stringify(input.models),
        input.catalog ? JSON.stringify(input.catalog) : null,
        cipher,
        input.note ?? null,
        now,
        input.providerId,
      );
    });
  }

  loadOAuthSession<T = Record<string, unknown>>(
    providerId: OAuthAccountView["providerId"],
  ): { status: OAuthAccountView["status"]; payload: T | null } {
    if (!this.vault.isAvailable()) {
      throw new Error("未登录／本机无法安全保存凭证：系统安全凭据库不可用，无法读取账号会话。");
    }
    const row = this.db.get<{ status: OAuthAccountView["status"]; session_cipher_b64: string | null }>(
      `SELECT status, session_cipher_b64 FROM oauth_accounts WHERE provider_id = ?`,
      providerId,
    );
    if (!row || !row.session_cipher_b64) return { status: row?.status ?? "disconnected", payload: null };
    try {
      const plain = this.vault.decryptFromBase64(row.session_cipher_b64);
      return { status: row.status, payload: JSON.parse(plain) as T };
    } catch {
      throw new Error("未登录／本机无法安全保存凭证：本机凭据解密失败，请重新登录。");
    }
  }

  fillOAuthRoutes(providerId: OAuthAccountView["providerId"], models: string[]): void {
    const snap = this.getSnapshot();
    if (!snap.oauthAccounts.some(a => a.providerId === providerId && a.status === "connected")) return;
    const { next, filledCaps } = computeAutoFillOAuthRouting(snap.routing, providerId, models);
    // Keep even the hidden legacy rows. A catalog refresh may never rewrite an existing route.
    this.db.transaction(() => {
      for (const cap of filledCaps) this.db.run(
        "INSERT OR IGNORE INTO model_routing(capability,source,source_id,model_id,updated_at) VALUES(?,'oauth',?,?,?)",
        cap, providerId, next[cap]!.modelId, new Date().toISOString());
    });
  }

  updateOAuthModels(
    providerId: OAuthAccountView["providerId"],
    models: string[],
    catalog?: AccountCatalog,
  ): ModelCenterSnapshot {
    const cleaned = [...new Set(models.map((m) => m.trim()).filter(Boolean))];
    const now = new Date().toISOString();
    this.db.run(
      `UPDATE oauth_accounts SET models_json = ?, model_catalog_json = ?, updated_at = ? WHERE provider_id = ?`,
      JSON.stringify(cleaned),
      catalog ? JSON.stringify(catalog) : null,
      now,
      providerId,
    );
    this.fillOAuthRoutes(providerId, catalog && providerId === "grok-web" ? Object.keys(catalog.names) : cleaned);
    return this.getSnapshot();
  }

  clearOAuthSession(providerId: OAuthAccountView["providerId"]): void {
    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.identity.rotate("oauth", providerId);
      this.db.run(
        `UPDATE oauth_accounts SET status = 'disconnected', account_label = NULL, models_json = '[]', model_catalog_json = NULL, session_cipher_b64 = NULL, updated_at = ?
         WHERE provider_id = ?`,
        now,
        providerId,
      );
      this.db.run(`DELETE FROM model_routing WHERE source = 'oauth' AND source_id = ?`, providerId);
    });
  }

  close(): void {
    this.db.close();
  }

  private toProviderView(row: ProviderRow): ProviderConfigView {
    const rawProto = String(row.protocol);
    const protocol: ProviderConfigView["protocol"] =
      rawProto === "video-async-experimental"
        ? "comfy-worker"
        : (rawProto as ProviderConfigView["protocol"]);
    const storedModels = JSON.parse(row.models_json) as string[];
    const models = row.purpose === "video-only" && protocol === "gemini-official" &&
      row.name === "Google Gemini · Omni 视频" && storedModels.includes("gemini-nano-banana-2.1") &&
      storedModels.includes("gemini-3.8-flash-tts")
      ? storedModels.filter((id) => id === GEMINI_OMNI_VIDEO_MODEL) : storedModels;
    const workerCapabilities: NonNullable<ProviderConfigView["workerCapabilities"]> = {};
    const address = HttpBaseUrlSchema.safeParse(row.base_url);
    if (address.success && protocol === "comfy-worker" && row.secret_cipher_b64 && this.vault.isAvailable()) {
      try {
        const apiKey = this.vault.decryptFromBase64(row.secret_cipher_b64);
        for (const model of models) {
          const capability = getWorkerCapabilities(row.base_url, apiKey, model);
          if (capability) workerCapabilities[model] = capability;
        }
      } catch { /* unavailable credentials never imply available capabilities */ }
    }
    return {
      id: row.id,
      name: row.name,
      protocol,
      purpose: row.purpose ?? "general",
      baseUrl: address.success ? address.data : BLOCKED_BASE_URL,
      models,
      ...(Object.keys(workerCapabilities).length ? { workerCapabilities } : {}),
      hasSecret: address.success && Boolean(row.secret_cipher_b64),
      keyHint: !address.success || protocol === "gemini-official" ? null : row.key_hint,
      enabled: address.success && row.enabled === 1,
      lastTestOk: !address.success || row.last_test_ok === null ? null : row.last_test_ok === 1,
      lastTestMessage: address.success ? row.last_test_message : "旧接口地址已隐藏，请重新填写安全地址和密钥。",
      updatedAt: row.updated_at,
    };
  }
}
