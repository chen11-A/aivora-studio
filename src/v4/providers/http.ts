export type ProviderTransport = (url: string, init: RequestInit) => Promise<Response>;
export interface NetworkDependencies {
  readonly transport: ProviderTransport;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}
export async function bounded<T>(deps: NetworkDependencies, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (!Number.isSafeInteger(deps.timeoutMs) || deps.timeoutMs <= 0 || deps.timeoutMs > 2_147_483_647) throw new Error("请求超时设置无效。");
  if (deps.signal?.aborted) throw new Error("请求已取消。");
  const own = new AbortController();
  const signal = deps.signal ? AbortSignal.any([deps.signal, own.signal]) : own.signal;
  const timer = setTimeout(() => own.abort(), deps.timeoutMs);
  let listener: (() => void) | undefined;
  try {
    const interruption = new Promise<never>((_resolve, reject) => {
      listener = () => reject(new Error("请求已取消或超时；是否受理需核实。"));
      signal.addEventListener("abort", listener, { once: true });
      if (signal.aborted) listener();
    });
    return await Promise.race([interruption, fn(signal)]);
  } finally {
    clearTimeout(timer);
    if (listener) signal.removeEventListener("abort", listener);
  }
}
export async function transportOnce(
  deps: NetworkDependencies, signal: AbortSignal, url: string, headers: Record<string, string>, method: "GET" | "POST" | "DELETE", body?: string,
): Promise<Response> {
  if (signal.aborted) throw new Error("请求已取消。");
  let res: Response;
  try { res = await deps.transport(url, { method, headers, ...(body === undefined ? {} : { body }), redirect: "error", signal }); }
  catch { throw new Error("供应商通信失败；未自动重试。"); }
  if (signal.aborted) throw new Error("请求已取消。");
  if (!res.ok) throw new Error(`供应商请求失败（HTTP ${res.status}），未自动重试。`);
  return res;
}
