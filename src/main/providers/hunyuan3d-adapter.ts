import { createHash, createHmac } from "node:crypto";
import { AmbiguousRemoteError } from "./video-task-runtime";

/**
 * 腾讯混元 3D（腾讯云 API 3.0）——TC3-HMAC-SHA256 签名 + 异步任务。
 * - 国内站：ai3d.tencentcloudapi.com，Version 2025-05-13，Region ap-guangzhou
 * - 国际站：hunyuan.intl.tencentcloudapi.com，Version 2023-09-01，Region ap-singapore
 * Submit 为计费操作：网络异常一律抛 AmbiguousRemoteError，绝不自动重发。
 * Query 为只读操作（腾讯云 API 统一用 POST 承载，但不产生费用）。
 */
export type HunyuanEndpoint = {
  host: string;
  origin: string;
  version: string;
  region: string;
  service: string;
};

export function resolveHunyuanEndpoint(baseUrl: string): HunyuanEndpoint {
  const url = new URL(baseUrl.trim());
  const host = url.host.toLowerCase();
  const intl = host.includes(".intl.");
  return {
    host,
    origin: `${url.protocol}//${url.host}`,
    version: intl ? "2023-09-01" : "2025-05-13",
    region: intl ? "ap-singapore" : "ap-guangzhou",
    service: host.split(".")[0] || "ai3d",
  };
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

export function signTc3Request(input: {
  endpoint: HunyuanEndpoint;
  action: string;
  payload: string;
  secretId: string;
  secretKey: string;
  timestampSec: number;
}): Record<string, string> {
  const { endpoint, action, payload, secretId, secretKey, timestampSec } = input;
  const date = new Date(timestampSec * 1000).toISOString().slice(0, 10);
  const contentType = "application/json; charset=utf-8";
  const canonicalHeaders = `content-type:${contentType}\nhost:${endpoint.host}\nx-tc-action:${action.toLowerCase()}\n`;
  const signedHeaders = "content-type;host;x-tc-action";
  const canonicalRequest = [
    "POST",
    "/",
    "",
    canonicalHeaders,
    signedHeaders,
    sha256Hex(payload),
  ].join("\n");
  const scope = `${date}/${endpoint.service}/tc3_request`;
  const stringToSign = ["TC3-HMAC-SHA256", String(timestampSec), scope, sha256Hex(canonicalRequest)].join("\n");
  const kDate = hmac(`TC3${secretKey}`, date);
  const kService = hmac(kDate, endpoint.service);
  const kSigning = hmac(kService, "tc3_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  return {
    Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "Content-Type": contentType,
    Host: endpoint.host,
    "X-TC-Action": action,
    "X-TC-Timestamp": String(timestampSec),
    "X-TC-Version": endpoint.version,
    "X-TC-Region": endpoint.region,
  };
}

export function splitHunyuanCredentials(apiKey: string, secondaryKey: string | null): {
  secretId: string;
  secretKey: string;
} {
  const id = apiKey.trim();
  const key = (secondaryKey ?? "").trim();
  if (key) return { secretId: id, secretKey: key };
  const idx = id.indexOf(":");
  if (idx > 0) return { secretId: id.slice(0, idx), secretKey: id.slice(idx + 1) };
  throw new Error("混元 3D 需要同时配置腾讯云 SecretId 与 SecretKey");
}

type TcResponse = {
  Response?: {
    JobId?: string;
    Status?: string;
    ErrorCode?: string;
    ErrorMessage?: string;
    ResultFile3Ds?: Array<{ Type?: string; Url?: string }>;
    Error?: { Code?: string; Message?: string };
  };
};

async function callTc(
  endpoint: HunyuanEndpoint,
  creds: { secretId: string; secretKey: string },
  action: string,
  body: Record<string, unknown>,
  fetcher: typeof fetch,
  timeoutMs: number,
): Promise<TcResponse["Response"]> {
  const payload = JSON.stringify(body);
  const headers = signTc3Request({
    endpoint,
    action,
    payload,
    secretId: creds.secretId,
    secretKey: creds.secretKey,
    timestampSec: Math.floor(Date.now() / 1000),
  });
  const res = await fetcher(`${endpoint.origin}/`, {
    method: "POST",
    headers,
    body: payload,
    signal: AbortSignal.timeout(timeoutMs),
  });
  // 5xx：服务端状态未知（对计费 Submit 视为不确定，由调用方转成 AmbiguousRemoteError）
  if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
  const json = (await res.json().catch(() => ({}))) as TcResponse;
  const err = json.Response?.Error;
  if (!res.ok || err) {
    throw new Error(`混元 3D ${action} 失败：${err?.Code ?? `HTTP ${res.status}`} ${err?.Message ?? ""}`.trim());
  }
  return json.Response;
}

export async function submitHunyuan3dJob(
  input: { baseUrl: string; apiKey: string; secondaryKey: string | null; imageBase64: string },
  fetcher: typeof fetch,
): Promise<string> {
  const endpoint = resolveHunyuanEndpoint(input.baseUrl);
  const creds = splitHunyuanCredentials(input.apiKey, input.secondaryKey);
  let resp: TcResponse["Response"];
  try {
    resp = await callTc(endpoint, creds, "SubmitHunyuanTo3DProJob", { ImageBase64: input.imageBase64 }, fetcher, 40_000);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("混元 3D")) throw err;
    throw new AmbiguousRemoteError(
      `提交混元 3D 任务时网络中断或超时（${err instanceof Error ? err.message : String(err)}），为防重复扣费已停止自动重试，请到腾讯云控制台核对。`,
    );
  }
  if (!resp?.JobId) {
    throw new AmbiguousRemoteError("混元 3D 提交成功但未返回 JobId，为防重复扣费已标记为状态未知。");
  }
  return resp.JobId;
}

export async function queryHunyuan3dJob(
  input: { baseUrl: string; apiKey: string; secondaryKey: string | null; jobId: string },
  fetcher: typeof fetch,
): Promise<{ state: "pending" } | { state: "failed"; errorMessage: string } | { state: "succeeded"; url: string; type: string }> {
  const endpoint = resolveHunyuanEndpoint(input.baseUrl);
  const creds = splitHunyuanCredentials(input.apiKey, input.secondaryKey);
  const resp = await callTc(endpoint, creds, "QueryHunyuanTo3DProJob", { JobId: input.jobId }, fetcher, 20_000);
  const status = (resp?.Status ?? "").toUpperCase();
  if (status === "FAIL") {
    return { state: "failed", errorMessage: `混元 3D 生成失败：${resp?.ErrorMessage || resp?.ErrorCode || "未知原因"}` };
  }
  if (status !== "DONE") return { state: "pending" };
  const files = resp?.ResultFile3Ds ?? [];
  const pick =
    files.find((f) => (f.Type ?? "").toUpperCase() === "GLB" && f.Url) ??
    files.find((f) => /\.glb(\?|$)/i.test(f.Url ?? ""));
  if (!pick?.Url) {
    return { state: "failed", errorMessage: "混元 3D 任务完成但未返回 GLB 文件（仅支持 .glb 入库）" };
  }
  return { state: "succeeded", url: pick.Url, type: "GLB" };
}
