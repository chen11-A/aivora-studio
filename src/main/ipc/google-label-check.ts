import { isOmniVideoConfig, isVideoOnlyProvider } from "../../shared/types/provider";
import type { GlobalConfigStore } from "../storage/global-store";
import type { ProviderTestResult } from "../../shared/types/jobs";

// Compare only the already-masked label shown by AI Studio. No network access,
// persistence, key fragments in results, or provider-test state changes.
export function createGoogleLabelCheck(store: GlobalConfigStore) {
  let tries = 0;
  let resetAt = 0;
  return (providerId: string, label: unknown): ProviderTestResult => {
    const result = (ok: boolean, message: string) => ({ providerId, ok, message, latencyMs: 0 });
    if (typeof label !== "string" || !/^[a-zA-Z0-9_-]{4}$/.test(label))
      return result(false, "只填 AI Studio 列表显示的末四位。");
    if (Date.now() >= resetAt) { tries = 0; resetAt = Date.now() + 60_000; }
    if (++tries > 3) return result(false, "核对次数过多，请稍后再试。");
    try {
      const creds = store.getProviderCredentials(providerId, "catalog");
      if (creds && isVideoOnlyProvider(creds.view) && isOmniVideoConfig(creds.view) &&
          creds.apiKey.length > 8 && creds.apiKey.endsWith(label))
        return result(true, "末四位一致。请在 AI Studio 确认对应项目和赠金。");
    } catch { /* Never return credential errors. */ }
    return result(false, "未匹配，请检查所选连接和 AI Studio 项目。");
  };
}
