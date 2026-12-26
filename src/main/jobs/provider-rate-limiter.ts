function isLocalLoopbackUrl(baseUrl?: string): boolean {
  if (!baseUrl) return true;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "0.0.0.0";
  } catch {
    return true;
  }
}

export function resolveProviderConcurrencyLimit(
  protocol: string,
  kind: "image" | "video" | "speech" | "lipsync" | "visual_qc",
  baseUrl?: string,
): number {
  if (protocol === "comfy-worker" && isLocalLoopbackUrl(baseUrl)) return 1;
  if (kind === "video" || kind === "lipsync") return 2;
  return 4;
}

export function resolveProviderGlobalConcurrencyLimit(protocol: string, baseUrl?: string): number {
  return protocol === "comfy-worker" && isLocalLoopbackUrl(baseUrl) ? 1 : 4;
}

type Scope = { capability: string; globalLimit: number };

type Waiter = {
  cap: number;
  scope?: Scope;
  grant: () => void;
  defer: () => void;
};

/**
 * Provider-keyed concurrency semaphore shared across single-shot and batch dispatches.
 * - `comfy-worker`: max 1 in-flight job (protects single local/Colab GPU from VRAM OOM)
 * - Cloud video APIs (`seedance-video`, `kling-video`, `gemini-official`, `oauth-grok`): max 2
 * - Image / TTS APIs: max 4
 * Supports `AbortSignal` so queued jobs cancelled BEFORE acquiring a slot abort cleanly with 0 network calls.
 */
export class ProviderRateLimiter {
  private readonly activeByKey = new Map<string, number>();
  private readonly activeScopes = new Map<string, Map<string, number>>();
  private readonly queueByKey = new Map<string, Waiter[]>();

  private readonly cooldowns = new Map<string, Map<string, number>>();
  private readonly wakeups = new Map<string, ReturnType<typeof setTimeout>>();

  /** Throttle subsequent jobs only. A response is never permission to repeat a POST. */
  monitor(key: string, capability: string, send: typeof fetch): typeof fetch {
    return async (input, init) => {
      const response = await send(input, init);
      if (response.status === 429) {
        const now = Date.now();
        const hint = response.headers?.get?.("retry-after")?.trim();
        const until = hint && /^\d+$/.test(hint) ? now + Number(hint) * 1000
          : hint ? Date.parse(hint) : NaN;
        const resumeAt = Number.isSafeInteger(until) && until > now ? until : now + 5000;
        const group = this.cooldowns.get(key) ?? new Map<string, number>();
        group.set(capability, Math.max(group.get(capability) ?? 0, resumeAt));
        this.cooldowns.set(key, group);
        this.grantAvailable(key);
      }
      return response;
    };
  }

  private resumeAt(key: string, scope: Scope | undefined, now: number): number {
    const group = this.cooldowns.get(key);
    if (!group || !scope) return 0;
    const until = group.get(scope.capability) ?? 0;
    if (until > now) return until;
    group.delete(scope.capability);
    if (!group.size) this.cooldowns.delete(key);
    return 0;
  }

  activeCount(key: string): number {
    return this.activeByKey.get(key) ?? 0;
  }

  async acquire(key: string, limit: number, signal?: AbortSignal, scope?: Scope): Promise<() => void> {
    const cap = Math.max(1, Math.floor(limit));
    if (signal?.aborted) {
      throw new Error("任务在排队等待发送前已取消（本次未发送）");
    }

    if (this.canGrant(key, cap, scope) && !this.queueByKey.get(key)?.length) {
      this.recordGrant(key, scope);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.releaseOne(key, scope);
      };
    }

    return new Promise<() => void>((resolve, reject) => {
      let waiterList = this.queueByKey.get(key);
      if (!waiterList) {
        waiterList = [];
        this.queueByKey.set(key, waiterList);
      }

      const onAbort = () => {
        const list = this.queueByKey.get(key);
        if (list) {
          const idx = list.indexOf(waiter);
          if (idx >= 0) list.splice(idx, 1);
          if (list.length === 0) this.queueByKey.delete(key);
        }
        reject(new Error("任务在排队等待发送前已取消（本次未发送）"));
        this.grantAvailable(key);
      };

      const waiter: Waiter = {
        cap,
        scope,
        defer: () => {
          signal?.removeEventListener("abort", onAbort);
          reject(new Error("该连接的此项能力仍在限流，请稍后重新确认。本次未发送。"));
        },
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.releaseOne(key, scope);
          });
        },
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      waiterList.push(waiter);
      this.grantAvailable(key);
    });
  }

  private canGrant(key: string, cap: number, scope?: Scope, now = Date.now()): boolean {
    const total = this.activeByKey.get(key) ?? 0;
    if (!scope) return total < cap;
    if (this.resumeAt(key, scope, now)) return false;
    const groups = this.activeScopes.get(key);
    const grouped = [...(groups?.values() ?? [])].reduce((sum, value) => sum + value, 0);
    const unknown = Math.max(0, total - grouped);
    return total < Math.max(1, Math.floor(scope.globalLimit)) && (groups?.get(scope.capability) ?? 0) + unknown < cap;
  }

  private recordGrant(key: string, scope?: Scope): void {
    this.activeByKey.set(key, (this.activeByKey.get(key) ?? 0) + 1);
    if (scope) {
      const groups = this.activeScopes.get(key) ?? new Map<string, number>();
      groups.set(scope.capability, (groups.get(scope.capability) ?? 0) + 1);
      this.activeScopes.set(key, groups);
    }
  }

  private releaseOne(key: string, scope?: Scope): void {
    const cur = Math.max(0, (this.activeByKey.get(key) ?? 1) - 1);
    if (scope) {
      const groups = this.activeScopes.get(key);
      const count = Math.max(0, (groups?.get(scope.capability) ?? 1) - 1);
      if (count) groups?.set(scope.capability, count); else groups?.delete(scope.capability);
      if (!groups?.size) this.activeScopes.delete(key);
    }
    if (cur <= 0) this.activeByKey.delete(key);
    else this.activeByKey.set(key, cur);
    this.grantAvailable(key);
  }

  private grantAvailable(key: string): void {
    const timer = this.wakeups.get(key);
    if (timer) clearTimeout(timer);
    this.wakeups.delete(key);
    const list = this.queueByKey.get(key);
    if (!list) return;

    // FIFO within a capability. A throttled video must not strand an eligible image.
    const now = Date.now();
    const waiting = new Set<string>();
    let wakeAt = Infinity;
    let retained = 0;
    for (const next of list) {
      const capability = next.scope?.capability ?? "";
      if (!waiting.has(capability) && this.canGrant(key, next.cap, next.scope, now)) {
        this.recordGrant(key, next.scope);
        next.grant();
      } else {
        const until = this.resumeAt(key, next.scope, now);
        // A long Retry-After must not silently hold an approval or its budget.
        if (until - now > 60_000) {
          next.defer();
          continue;
        }
        list[retained++] = next;
        waiting.add(capability);
        if (until) wakeAt = Math.min(wakeAt, until);
      }
    }
    list.length = retained;
    if (!retained) this.queueByKey.delete(key);
    if (Number.isFinite(wakeAt)) {
      const delay = Math.max(1, Math.min(wakeAt - Date.now(), 2_147_483_647));
      this.wakeups.set(key, setTimeout(() => this.grantAvailable(key), delay));
    }
  }
}

export const defaultProviderRateLimiter = new ProviderRateLimiter();
