import { createHash } from "node:crypto";

type SeedVcProof = { identity: string; modelId: string; expiresAt: number };
const identity = (baseUrl: string, apiKey: string) => createHash("sha256").update(JSON.stringify([baseUrl.trim().replace(/\/+$/, ""), apiKey])).digest("hex");

/** AIVORA extension: a declaration only, not evidence that inference used the fields. */
export async function probeSeedVcCapabilities(input: { baseUrl: string; apiKey: string; modelId: string }, fetcher: typeof fetch = fetch): Promise<SeedVcProof> {
  const res = await fetcher(`${input.baseUrl.trim().replace(/\/+$/, "")}/health`, {
    method: "GET", headers: input.apiKey.trim() ? { Authorization: `Bearer ${input.apiKey.trim()}` } : {}, signal: AbortSignal.timeout(10_000), redirect: "error",
  });
  if (!res.ok) throw new Error("Seed-VC 能力检查失败，请检查 Worker 后重新确认。");
  const data = await res.json().catch(() => null) as { aivora_sts_capabilities?: { version?: unknown; models?: unknown } } | null;
  const capabilities = data?.aivora_sts_capabilities;
  const models = capabilities?.models;
  if (capabilities?.version !== "aivora-sts-capabilities-v1" || !Array.isArray(models) || !models.some((item: unknown) => {
    if (!item || typeof item !== "object") return false;
    const model = item as { id?: unknown; endpoint?: unknown; inputs?: unknown };
    return model.id === input.modelId && model.endpoint === "/v1/voice-swap" && Array.isArray(model.inputs) && ["model_id", "source_wav_base64", "ref_wav_base64"].every((key) => (model.inputs as unknown[]).includes(key));
  })) throw new Error("Seed-VC Worker 未声明 AIVORA 换声扩展能力；请换用支持该扩展的服务，或选择其他供应商。声明不代表实际推理已验证。");
  return { identity: identity(input.baseUrl, input.apiKey), modelId: input.modelId, expiresAt: Date.now() + 5 * 60_000 };
}

export function assertSeedVcCapability(proof: SeedVcProof, input: { baseUrl: string; apiKey: string; modelId: string }): void {
  if (proof.expiresAt <= Date.now() || proof.identity !== identity(input.baseUrl, input.apiKey) || proof.modelId !== input.modelId) throw new Error("Seed-VC 能力声明已过期或服务、凭据、模型已变化，请重新确认。");
}
