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
  cancel: (err: Error) => void;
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

  activeCount(key: string): number {
    return this.activeByKey.get(key) ?? 0;
  }

  async acquire(key: string, limit: number, signal?: AbortSignal, scope?: Scope): Promise<() => void> {
    const cap = Math.max(1, Math.floor(limit));
    if (signal?.aborted) {
      throw new Error("任务在排队等待发送前已取消（未发起远端请求、未扣费）");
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
        reject(new Error("任务在排队等待发送前已取消（未发起远端请求、未扣费）"));
        this.grantAvailable(key);
      };

      const waiter: Waiter = {
        cap,
        scope,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.releaseOne(key, scope);
          });
        },
        cancel: (err) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      waiterList.push(waiter);
    });
  }

  private canGrant(key: string, cap: number, scope?: Scope): boolean {
    const total = this.activeByKey.get(key) ?? 0;
    if (!scope) return total < cap;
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
    const list = this.queueByKey.get(key);
    while (list && list.length > 0 && this.canGrant(key, list[0]!.cap, list[0]!.scope)) {
      const next = list.shift()!;
      if (list.length === 0) this.queueByKey.delete(key);
      this.recordGrant(key, next.scope);
      next.grant();
    }
  }
}

export const defaultProviderRateLimiter = new ProviderRateLimiter();
