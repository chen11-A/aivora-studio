import { safeStorage } from "electron";
import { readFile, writeFile, rename, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { OperatorTrust } from "../providers/operator-promo";
import {
  discoverModels,
  RuntimeStore,
  sameAccount,
  type AutonomyTier,
  type FundingTier,
  type ProviderAccountScope,
} from "../providers";
import {
  hasProviderTaskAdapter,
  isModelTask,
  isRouteDispatchReady,
  listedRouteChoices,
  type AccountView,
  type ProviderSettingsRequest,
  type ProviderSettingsView,
  type RouteView,
} from "./provider-settings-contract";

type StoredJson = {
  version: 1;
  accounts: (AccountView & { keyCipher: string })[];
  routes: RouteView[];
  grantOnlyMode?: boolean;
  autonomyTier?: AutonomyTier;
  pauseNewDispatches?: boolean;
};

export interface ProviderSettingsDependencies {
  readonly transport?: (url: string, init: RequestInit) => Promise<Response>;
  readonly secureStorageAvailable?: () => boolean;
  readonly encryptSecret?: (plain: string) => string;
  readonly decryptSecret?: (cipher: string) => string;
}

function defaultSecureStorage(): boolean {
  return safeStorage.isEncryptionAvailable() && (
    process.platform !== "linux" ||
    ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"].includes(safeStorage.getSelectedStorageBackend())
  );
}

export class ProviderSettingsStore {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly runtime: RuntimeStore | null;
  private readonly jsonPath: string | null;
  private liveJsonCache: StoredJson | null = null;
  private readonly isSecure: () => boolean;
  private readonly encrypt: (plain: string) => string;
  private readonly decrypt: (cipher: string) => string;
  private readonly transport: (url: string, init: RequestInit) => Promise<Response>;

  constructor(target: string | RuntimeStore, deps: ProviderSettingsDependencies = {}) {
    if (typeof target === "string") {
      if (target.endsWith(".sqlite") || target.endsWith(".db")) {
        this.runtime = new RuntimeStore(target);
        this.jsonPath = null;
      } else {
        this.runtime = null;
        this.jsonPath = target;
      }
    } else {
      this.runtime = target;
      this.jsonPath = null;
    }
    this.isSecure = deps.secureStorageAvailable ?? defaultSecureStorage;
    this.encrypt = deps.encryptSecret ?? ((plain) => safeStorage.encryptString(plain).toString("base64"));
    this.decrypt = deps.decryptSecret ?? ((cipher) => safeStorage.decryptString(Buffer.from(cipher, "base64")));
    this.transport = deps.transport ?? ((url, init) => fetch(url, { ...init, redirect: "error" }));
  }

  get runtimeStore(): RuntimeStore | null {
    return this.runtime;
  }

  /** Private main-only credential lookup for the one reviewed director route.
   * Never returned by the public settings view or renderer IPC. */
  operatorCredential(trust: OperatorTrust) {
    return this.enqueue(async () => {
      if (this.runtime) {
        const route = this.runtime.listRoutes().find((r) => r.task === "director");
        const account = route ? this.runtime.findAccount(route.accountId) : undefined;
        if (
          !this.isSecure() ||
          !account ||
          !route ||
          account.scope.provider !== "openai" ||
          account.scope.remoteProjectId !== trust.projectId ||
          account.scope.credentialRevision !== route.credentialRevision ||
          route.modelId !== trust.model.id
        ) {
          throw Error("当前导演账户不是独立操作员批准项目/模型，或系统密钥库不可用。");
        }
        const secret = this.decrypt(account.keyCipher);
        if (!secret.trim()) throw Error("当前批准账户没有真实密钥。");
        return { accountId: account.scope.accountId, credentialRevision: account.scope.credentialRevision, secret };
      }
      const state = await this.loadJson();
      const route = state.routes.find((r) => r.task === "director");
      const account = state.accounts.find((a) => a.scope.accountId === route?.accountId);
      if (
        !this.isSecure() ||
        !account ||
        !route ||
        account.scope.provider !== "openai" ||
        account.scope.remoteProjectId !== trust.projectId ||
        account.scope.credentialRevision !== route.credentialRevision ||
        route.modelId !== trust.model.id
      ) {
        throw Error("当前导演账户不是独立操作员批准项目/模型，或系统密钥库不可用。");
      }
      const secret = this.decrypt(account.keyCipher);
      if (!secret.trim()) throw Error("当前批准账户没有真实密钥。");
      return { accountId: account.scope.accountId, credentialRevision: account.scope.credentialRevision, secret };
    });
  }

  /** Controlled Main-process single-use credential resolution; never serialized to Renderer/MCP/SQLite. */
  resolveCredentialForScope(scope: ProviderAccountScope): string | null {
    if (!this.isSecure()) return null;
    if (this.runtime) {
      const account = this.runtime.findAccount(scope.accountId);
      if (!account || !sameAccount(account.scope, scope)) return null;
      return this.decrypt(account.keyCipher);
    }
    const account = this.liveJsonCache?.accounts.find((item) => item.scope.accountId === scope.accountId);
    if (!account || !sameAccount(account.scope, scope)) return null;
    return this.decrypt(account.keyCipher);
  }

  peekAccountScope(accountId: string): ProviderAccountScope | null {
    if (this.runtime) {
      return this.runtime.findAccount(accountId)?.scope ?? null;
    }
    return this.liveJsonCache?.accounts.find((item) => item.scope.accountId === accountId)?.scope ?? null;
  }

  private async loadJson(): Promise<StoredJson> {
    try {
      const record = JSON.parse(await readFile(this.jsonPath!, "utf8")) as StoredJson;
      if (record.version !== 1 || !Array.isArray(record.accounts) || !Array.isArray(record.routes)) {
        throw new Error("模型设置格式不支持");
      }
      this.liveJsonCache = record;
      return record;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        const empty: StoredJson = { version: 1, accounts: [], routes: [] };
        this.liveJsonCache = empty;
        return empty;
      }
      throw e;
    }
  }

  private async saveJson(state: StoredJson): Promise<void> {
    await mkdir(dirname(this.jsonPath!), { recursive: true });
    const temp = this.jsonPath! + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      await rename(temp, this.jsonPath!);
      this.liveJsonCache = state;
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  private buildRuntimeView(): ProviderSettingsView {
    const store = this.runtime!;
    const policy = store.getPolicy();
    const accounts: AccountView[] = store.listAccounts().map((acc) => {
      const usage = acc.fundingTier === "tier3_unverified" ? store.ledger.displayUsage(acc.scope.accountId) :
        store.ledger.scopeUsage(acc.scope.billingScope);
      const proof = store.verifiedFunding(acc, Date.now());
      return {
        scope: acc.scope,
        label: acc.label,
        ...(acc.videoOnly ? {videoOnly:true} : {}),
        models: acc.models,
        ...(proof ? { fundingVerifiedUntil: proof.expiresAt } : {}),
        ...(acc.checkedAt !== undefined ? { checkedAt: acc.checkedAt } : {}),
        ...(acc.baseUrl ? { baseUrl: acc.baseUrl } : {}),
        fundingTier: acc.fundingTier,
        grantCeilingMicrosUsd: acc.grantCeilingMicrosUsd,
        heldMicrosUsd: usage.heldMicrosUsd,
        settledMicrosUsd: usage.settledMicrosUsd,
        cooldownUntilMs: acc.cooldownUntilMs,
        ...(acc.lastRateLimitReason ? { lastRateLimitReason: acc.lastRateLimitReason } : {}),
      };
    });
    const routes = store.listRoutes();
    const canDispatch = routes.some((route) => isRouteDispatchReady(accounts, route, policy).ready);
    return {
      secureStorage: this.isSecure(),
      accounts,
      routes,
      ledgerTotals: store.ledger.displayUsage(),
      canDispatch,
      grantOnlyMode: policy.grantOnlyMode,
      autonomyTier: policy.autonomyTier,
      pauseNewDispatches: policy.pauseNewDispatches,
    };
  }

  private buildJsonView(state: StoredJson): ProviderSettingsView {
    const policy = {
      grantOnlyMode: state.grantOnlyMode ?? true,
      pauseNewDispatches: state.pauseNewDispatches ?? false,
    };
    const accounts: AccountView[] = state.accounts.map(({ keyCipher: _cipher, ...rest }) => rest);
    const canDispatch = state.routes.some((route) => isRouteDispatchReady(accounts, route, policy).ready);
    return {
      secureStorage: this.isSecure(),
      accounts,
      routes: state.routes,
      canDispatch,
      ...(state.grantOnlyMode !== undefined ? { grantOnlyMode: state.grantOnlyMode } : {}),
      ...(state.autonomyTier !== undefined ? { autonomyTier: state.autonomyTier } : {}),
      ...(state.pauseNewDispatches !== undefined ? { pauseNewDispatches: state.pauseNewDispatches } : {}),
    };
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const operation = this.queue.catch(() => {}).then(fn);
    this.queue = operation;
    return operation;
  }

  async request(request: ProviderSettingsRequest): Promise<ProviderSettingsView> {
    if (request.kind === "discoverProviderModels") {
      return this.discoverOutsideLock(request.accountId);
    }
    return this.enqueue(() => this.executeMutating(request));
  }

  private readonly discoveries = new Map<string, symbol>();
  private async discoverOutsideLock(accountId: string): Promise<ProviderSettingsView> {
    const ticket = Symbol();
    this.discoveries.set(accountId, ticket);
    const snapshot = await this.enqueue(async () => {
      if (!this.isSecure()) throw new Error("系统密钥库不可用，未访问服务。");
      if (this.runtime) {
        const acc = this.runtime.findAccount(accountId);
        if (!acc) throw new Error("模型账户不存在。");
        this.runtime.updateAccountModels(acc.scope, [], 0);
        return { scope: acc.scope, keyCipher: acc.keyCipher, baseUrl: acc.baseUrl };
      }
      const state = await this.loadJson();
      const acc = state.accounts.find((item) => item.scope.accountId === accountId);
      if (!acc) throw new Error("模型账户不存在。");
      return { scope: acc.scope, keyCipher: acc.keyCipher, baseUrl: acc.baseUrl };
    });

    const result = await discoverModels(snapshot.scope, {
      resolveCredential: (scope) =>
        sameAccount(scope, snapshot.scope) && this.peekAccountScope(accountId) && sameAccount(this.peekAccountScope(accountId)!, snapshot.scope)
          ? this.decrypt(snapshot.keyCipher)
          : null,
      currentAccount: () => this.peekAccountScope(accountId),
      transport: this.transport,
      timeoutMs: 20000,
      ...(snapshot.baseUrl ? { baseUrl: snapshot.baseUrl } : {}),
    });

    return this.enqueue(async () => {
      if (this.discoveries.get(accountId) !== ticket) throw Error("目录刷新已被后续请求取代。");
      if (this.runtime) {
        this.runtime.updateAccountModels(snapshot.scope, result.models, result.checkedAt);
        return this.buildRuntimeView();
      }
      const state = await this.loadJson();
      const current = state.accounts.find((item) => item.scope.accountId === accountId);
      if (!current || !sameAccount(current.scope, snapshot.scope)) {
        throw new Error("当前供应商账户已变化，发现结果失效。");
      }
      current.models = result.models;
      current.checkedAt = result.checkedAt;
      await this.saveJson(state);
      return this.buildJsonView(state);
    });
  }

  private async executeMutating(request: ProviderSettingsRequest): Promise<ProviderSettingsView> {
    if (this.runtime) return this.executeRuntime(request);
    return this.executeJson(request);
  }

  private async executeRuntime(request: ProviderSettingsRequest): Promise<ProviderSettingsView> {
    const store = this.runtime!;
    if (request.kind === "providerSettings") return this.buildRuntimeView();
    if (request.kind === "setRuntimePolicy") {
      store.setPolicy({
        ...(request.grantOnlyMode !== undefined ? { grantOnlyMode: request.grantOnlyMode } : {}),
        ...(request.autonomyTier !== undefined ? { autonomyTier: request.autonomyTier } : {}),
        ...(request.pauseNewDispatches !== undefined ? { pauseNewDispatches: request.pauseNewDispatches } : {}),
      });
      return this.buildRuntimeView();
    }
    if (request.kind === "saveProviderAccount") {
      if (!this.isSecure()) throw new Error("系统密钥库不可用，未保存 API 密钥。不会使用明文存储。");
      if (!["google", "openai", "volcengine"].includes(request.provider) ||
          typeof request.label !== "string" || !request.label.trim() ||
          typeof request.apiKey !== "string" || !request.apiKey.trim()) {
        throw new Error("请填写账户名称和 API 密钥。");
      }
      if (request.provider === "openai" && !request.remoteProjectId?.trim()) {
        throw new Error("OpenAI 官方目录查询需填写项目 ID。");
      }
      const accountId = randomUUID();
      const remoteProjectId = request.remoteProjectId?.trim() || "unverified";
      const fundingTier: FundingTier = request.fundingTier ?? "tier3_unverified";
      const grantCeilingMicrosUsd = fundingTier === "tier2_isolated_grant" ? (request.grantCeilingMicrosUsd ?? 0) : 0;
      if (fundingTier === "tier2_isolated_grant" && grantCeilingMicrosUsd <= 0) {
        throw new Error("隔离纯赠金账户必须设置大于 0 的硬性总额度上限。");
      }
      const billingScope = fundingTier === "tier3_unverified"
        ? "unverified"
        : `${request.provider}:${remoteProjectId !== "unverified" ? remoteProjectId : accountId}`;
      store.saveAccount({
        scope: {
          provider: request.provider,
          accountId,
          credentialRevision: randomUUID(),
          billingScope,
          remoteProjectId,
        },
        label: request.label.trim(),
        ...(request.baseUrl?.trim() ? { baseUrl: request.baseUrl.trim() } : {}),
        fundingTier,
        grantCeilingMicrosUsd,
        models: [],
        keyCipher: this.encrypt(request.apiKey.trim()),
      });
      return this.buildRuntimeView();
    }
    if (request.kind === "setAccountFundingPolicy") {
      store.setAccountFundingPolicy(request.accountId, request.fundingTier, request.grantCeilingMicrosUsd, request.billingScope);
      return this.buildRuntimeView();
    }
    if (request.kind === "clearProviderRoute") {
      if (!isModelTask(request.task)) throw new Error("任务类型无效");
      store.clearRoute(request.task);
      return this.buildRuntimeView();
    }
    if (request.kind === "removeProviderAccount") {
      if (!store.findAccount(request.accountId)) throw new Error("模型账户不存在。");
      store.removeAccount(request.accountId);
      return this.buildRuntimeView();
    }
    if (request.kind === "chooseProviderRoute") {
      const account = store.findAccount(request.accountId);
      if (!account) throw new Error("模型账户不存在。");
      if (!isModelTask(request.task) || !hasProviderTaskAdapter(account.scope.provider, request.task)) {
        throw new Error("此供应商尚无该任务适配器。");
      }
      const viewAcc: AccountView = { scope: account.scope, label: account.label, models: account.models, videoOnly: account.videoOnly };
      if (!listedRouteChoices([viewAcc], request.task).some((choice) => choice.model.id === request.modelId)) {
        throw new Error("请先发现此账户的官方模型列表（已过滤停用/退役型号）。");
      }
      store.setRoute({
        task: request.task,
        accountId: account.scope.accountId,
        credentialRevision: account.scope.credentialRevision,
        modelId: request.modelId,
      });
      return this.buildRuntimeView();
    }
    throw new Error("未知模型设置操作。");
  }

  private async executeJson(request: ProviderSettingsRequest): Promise<ProviderSettingsView> {
    const state = await this.loadJson();
    if (request.kind === "providerSettings") return this.buildJsonView(state);
    if (request.kind === "setRuntimePolicy") {
      if (request.grantOnlyMode !== undefined) state.grantOnlyMode = request.grantOnlyMode;
      if (request.autonomyTier !== undefined) state.autonomyTier = request.autonomyTier;
      if (request.pauseNewDispatches !== undefined) state.pauseNewDispatches = request.pauseNewDispatches;
      await this.saveJson(state);
      return this.buildJsonView(state);
    }
    if (request.kind === "saveProviderAccount") {
      if (!this.isSecure()) throw new Error("系统密钥库不可用，未保存 API 密钥。不会使用明文存储。");
      if (!["google", "openai", "volcengine"].includes(request.provider) ||
          typeof request.label !== "string" || !request.label.trim() ||
          typeof request.apiKey !== "string" || !request.apiKey.trim()) {
        throw new Error("请填写账户名称和 API 密钥。");
      }
      if (request.provider === "openai" && !request.remoteProjectId?.trim()) {
        throw new Error("OpenAI 官方目录查询需填写项目 ID。");
      }
      const accountId = randomUUID();
      const remoteProjectId = request.remoteProjectId?.trim() || "unverified";
      const fundingTier: FundingTier = request.fundingTier ?? "tier3_unverified";
      const grantCeilingMicrosUsd = fundingTier === "tier2_isolated_grant" ? (request.grantCeilingMicrosUsd ?? 0) : 0;
      const account = {
        scope: {
          provider: request.provider,
          accountId,
          credentialRevision: randomUUID(),
          billingScope: fundingTier === "tier3_unverified" ? "unverified" : `${request.provider}:${accountId}`,
          remoteProjectId,
        },
        label: request.label.trim(),
        ...(request.baseUrl?.trim() ? { baseUrl: request.baseUrl.trim() } : {}),
        ...(request.fundingTier ? { fundingTier, grantCeilingMicrosUsd } : {}),
        models: [],
        keyCipher: this.encrypt(request.apiKey.trim()),
      };
      state.accounts.push(account);
      await this.saveJson(state);
      return this.buildJsonView(state);
    }
    if (request.kind === "setAccountFundingPolicy") {
      const account = state.accounts.find((item) => item.scope.accountId === request.accountId);
      if (!account) throw new Error("模型账户不存在。");
      account.fundingTier = request.fundingTier;
      account.grantCeilingMicrosUsd = request.fundingTier === "tier2_isolated_grant" ? request.grantCeilingMicrosUsd : 0;
      await this.saveJson(state);
      return this.buildJsonView(state);
    }
    if (request.kind === "clearProviderRoute") {
      if (!isModelTask(request.task)) throw new Error("任务类型无效");
      state.routes = state.routes.filter((item) => item.task !== request.task);
      await this.saveJson(state);
      return this.buildJsonView(state);
    }
    const account = state.accounts.find((item) => item.scope.accountId === request.accountId);
    if (!account) throw new Error("模型账户不存在。");
    if (request.kind === "removeProviderAccount") {
      state.accounts = state.accounts.filter((item) => item !== account);
      state.routes = state.routes.filter((route) => route.accountId !== account.scope.accountId);
      await this.saveJson(state);
    } else if (request.kind === "chooseProviderRoute") {
      if (!isModelTask(request.task) || !hasProviderTaskAdapter(account.scope.provider, request.task)) {
        throw new Error("此供应商尚无该任务适配器。");
      }
      if (!listedRouteChoices([account], request.task).some((choice) => choice.model.id === request.modelId)) {
        throw new Error("请先发现此账户的官方模型列表。");
      }
      state.routes = state.routes.filter((route) => route.task !== request.task);
      state.routes.push({
        task: request.task,
        accountId: account.scope.accountId,
        credentialRevision: account.scope.credentialRevision,
        modelId: request.modelId,
      });
      await this.saveJson(state);
    } else {
      throw new Error("未知模型设置操作。");
    }
    return this.buildJsonView(state);
  }
}
