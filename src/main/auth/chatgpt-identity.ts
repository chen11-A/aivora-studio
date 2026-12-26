import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";

const issuer = "https://auth.openai.com";
const identifier = z.string().min(1).max(512);
const keySchema = z.object({
  kty: z.literal("RSA"), kid: identifier, alg: z.literal("RS256").optional(),
  use: z.literal("sig").optional(), n: identifier.max(2048), e: identifier,
});
const claimsSchema = z.object({
  iss: z.literal(issuer), sub: identifier, aud: z.union([identifier, z.array(identifier).nonempty()]),
  azp: identifier.optional(), exp: z.number().finite(), iat: z.number().finite(), nbf: z.number().finite().optional(),
  "https://api.openai.com/auth": z.object({ chatgpt_account_id: identifier.optional() }).optional(),
  nonce: identifier.optional(), email: z.string().max(320).optional(), email_verified: z.boolean().optional(),
});
function segment(encoded: string): unknown {
  return JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
}

// Only the issuer's fixed public key endpoint can supply verification keys.
// No bearer, callback parameters, token header URLs or user-provided URLs are sent to it.
export async function validateChatGptIdentity(
  token: unknown, clientId: string, fetcher: typeof fetch,
  check: { nonce: string; subject?: string } | { subject: string; nonce?: undefined },
) {
  const invalid = new Error("无法验证 ChatGPT 登录身份或工作区，请重新授权。原有账号未被替换。");
  try {
    if (typeof token !== "string" || token.length > 65536) throw invalid;
    const parts = token.split(".");
    if (parts.length !== 3 || !parts.every(p => /^[A-Za-z0-9_-]+$/.test(p))) throw invalid;
    const header = z.object({ alg: z.literal("RS256"), kid: identifier, crit: z.never().optional() }).parse(segment(parts[0]!));
    const response = await fetcher(issuer + "/.well-known/jwks.json", {
      redirect: "error", credentials: "omit", signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw invalid;
    const keys = z.object({ keys: z.array(z.unknown()).max(100) }).parse(await response.json()).keys;
    const candidates = keys.flatMap(raw => {
      const parsed = keySchema.safeParse(raw);
      return parsed.success && parsed.data.kid === header.kid ? [parsed.data] : [];
    });
    if (candidates.length !== 1) throw invalid;
    const { n, e } = candidates[0]!;
    const publicKey = createPublicKey({ format: "jwk", key: { kty: "RSA", n, e } });
    if (!verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]), publicKey, Buffer.from(parts[2]!, "base64url"))) throw invalid;
    const claims = claimsSchema.parse(segment(parts[1]!));
    const now = Date.now() / 1000;
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audiences.includes(clientId) || ((audiences.length > 1 || claims.azp) && claims.azp !== clientId) ||
        claims.exp <= now || claims.iat > now + 60 || claims.exp <= claims.iat || (claims.nbf ?? 0) > now + 60 ||
        (check.nonce !== undefined && claims.nonce !== check.nonce) ||
        (check.subject !== undefined && claims.sub !== check.subject)) throw invalid;
    // Optional signed account marker only. It is neither a media entitlement nor proof of a workspace.
    const planAccount = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
    return { ...(planAccount ? { planAccount } : {}), subject: claims.sub, email: claims.email_verified === true ? claims.email ?? null : null };
  } catch {
    // Never include the token, decoded claims or a validation payload in diagnostics.
    throw invalid;
  }
}

export function checkedPlanScopes(raw: unknown): string[] {
  const scopes = typeof raw === "string" ? raw.trim().split(/\s+/) : [];
  if (!["openid", "resource.invoke", "chatgpt.tokens.use.direct"].every(s => scopes.includes(s))) {
    throw new Error("本次登录没有授予 ChatGPT 模型使用权限，请重新授权。");
  }
  return scopes;
}
