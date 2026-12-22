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

type Waiter = {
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
  private readonly queueByKey = new Map<string, Waiter[]>();

  activeCount(key: string): number {
    return this.activeByKey.get(key) ?? 0;
  }

  async acquire(key: string, limit: number, signal?: AbortSignal): Promise<() => void> {
    const cap = Math.max(1, Math.floor(limit));
    if (signal?.aborted) {
      throw new Error("任务在排队等待发送前已取消（未发起远端请求、未扣费）");
    }

    const cur = this.activeByKey.get(key) ?? 0;
    if (cur < cap) {
      this.activeByKey.set(key, cur + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.releaseOne(key, cap);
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
        }
        reject(new Error("任务在排队等待发送前已取消（未发起远端请求、未扣费）"));
      };

      const waiter: Waiter = {
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.releaseOne(key, cap);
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

  private releaseOne(key: string, cap: number): void {
    const cur = Math.max(0, (this.activeByKey.get(key) ?? 1) - 1);
    const list = this.queueByKey.get(key);
    if (list && list.length > 0 && cur < cap) {
      const next = list.shift()!;
      if (list.length === 0) this.queueByKey.delete(key);
      this.activeByKey.set(key, cur + 1);
      next.grant();
      return;
    }
    if (cur <= 0) this.activeByKey.delete(key);
    else this.activeByKey.set(key, cur);
  }
}

export const defaultProviderRateLimiter = new ProviderRateLimiter();
