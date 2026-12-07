type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;

export interface ElectronNetLike {
  fetch(input: string, init?: FetchInit & { bypassCustomProtocolHandlers?: boolean }): Promise<Response>;
}

export function isLoopbackHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    clean === "localhost" ||
    clean === "127.0.0.1" ||
    clean === "::1" ||
    clean === "0:0:0:0:0:0:0:1" ||
    clean.startsWith("127.")
  );
}

function extractTargetUrl(input: FetchInput): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/**
 * Normalizes `RequestInit` across Node.js `undici` and Electron Chromium `net.fetch` realms.
 * Specifically, Node `FormData` instances (e.g. `/v1/images/edits` reference image uploads)
 * are serialized into a deterministic `ArrayBuffer` + `multipart/form-data; boundary=...` header
 * via standard `Request`, avoiding cross-realm `[object FormData]` serialization issues.
 */
export async function normalizeCrossRealmFetchInit(
  targetUrl: string,
  input: FetchInput,
  init?: FetchInit,
): Promise<FetchInit> {
  const baseInit: FetchInit =
    typeof input === "object" && !(input instanceof URL)
      ? {
          method: input.method,
          headers: input.headers,
          redirect: input.redirect,
          signal: input.signal,
          ...init,
        }
      : { ...init };

  if (baseInit.body instanceof FormData) {
    const method = baseInit.method ?? "POST";
    const headers = new Headers(baseInit.headers);
    headers.delete("content-type");
    const serializer = new Request(targetUrl, {
      method,
      headers,
      body: baseInit.body,
    });
    const contentType = serializer.headers.get("content-type");
    if (contentType) {
      headers.set("Content-Type", contentType);
    }
    const serializedBytes = await serializer.arrayBuffer();
    return {
      ...baseInit,
      method,
      headers,
      body: serializedBytes,
    };
  }

  return baseInit;
}

/**
 * Creates the production outbound HTTP fetcher for the Electron desktop main process.
 *
 * Why this matters on Cloud PCs / Windows / macOS:
 * - Raw Node.js `globalThis.fetch` (`undici`) ignores OS system proxy settings (WinINET / PAC / TUN /
 *   macOS SystemConfiguration / Linux GSettings), ignores `HTTPS_PROXY` / `HTTP_PROXY`, ignores the
 *   OS Trusted Root CA store, and can stall on broken cloud-VM IPv6 routes.
 * - Electron's `net.fetch` uses Chromium's native network stack (OS system proxy, OS certificate store,
 *   Happy Eyeballs v2 IPv4/IPv6 racing, HTTP/2).
 * - Loopback addresses (`127.0.0.1` / `localhost` / `::1`) always use direct loopback `fallbackFetch`
 *   so local ComfyUI workers or local gateways are never hijacked by an external cloud HTTP proxy.
 * - Non-idempotent requests (`POST` / `PUT` / `PATCH` / `DELETE`) are NEVER retried across transports
 *   to guarantee zero duplicate billing.
 */
export function createDesktopFetcher(options?: {
  electronNet?: ElectronNetLike | null;
  isElectronReady?: () => boolean;
  fallbackFetch?: typeof fetch;
}): typeof fetch {
  const fallback = options?.fallbackFetch ?? globalThis.fetch;

  return (async (input: FetchInput, init?: FetchInit): Promise<Response> => {
    const targetUrl = extractTargetUrl(input);
    let parsed: URL | null = null;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return fallback(input, init);
    }

    if (isLoopbackHostname(parsed.hostname)) {
      return fallback(input, init);
    }

    const electronNet = options?.electronNet ?? null;
    const ready = options?.isElectronReady ? options.isElectronReady() : Boolean(electronNet);
    if (!electronNet || !ready || typeof electronNet.fetch !== "function") {
      return fallback(input, init);
    }

    const normalizedInit = await normalizeCrossRealmFetchInit(targetUrl, input, init);
    const method = (normalizedInit.method ?? "GET").toUpperCase();
    const isIdempotentRead = method === "GET" || method === "HEAD";

    try {
      return await electronNet.fetch(targetUrl, {
        ...normalizedInit,
        bypassCustomProtocolHandlers: true,
      });
    } catch (err) {
      if (isIdempotentRead && !normalizedInit.signal?.aborted) {
        return fallback(targetUrl, normalizedInit);
      }
      throw err;
    }
  }) as typeof fetch;
}
