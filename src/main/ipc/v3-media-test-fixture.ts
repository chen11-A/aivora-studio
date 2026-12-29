import { join } from "node:path";
import { strictEqual } from "node:assert";
import { GlobalConfigStore } from "../storage/global-store";

/** Synthetic providers, real per-connection identities, directory evidence and explicit routes. */
export function mediaTestConfig(base: string, lipProtocol: "lipsync-worker" | "comfy-worker" = "lipsync-worker") {
  const config = new GlobalConfigStore(join(base, "config"), {
    isAvailable: () => true,
    encryptToBase64: value => Buffer.from(value).toString("base64"),
    decryptFromBase64: value => Buffer.from(value, "base64").toString(),
  });
  try {
    const bind = (protocol: "lipsync-worker" | "comfy-worker" | "openai-image" | "sts-elevenlabs") => {
      const modelId = protocol === "comfy-worker" ? "latentsync" : "test";
      const provider = config.saveProvider({
        name: protocol, protocol, baseUrl: "https://mock.invalid", enabled: true,
        apiKey: "fixture", models: [modelId],
      });
      const catalog = config.getProviderCredentials(provider.id, "catalog")!;
      strictEqual(config.saveProviderModelsIfUnchanged(catalog, provider.models), true);
      return { source: "provider" as const, sourceId: provider.id, modelId };
    };
    config.updateRouting({ lipsync: bind(lipProtocol), sts: bind("sts-elevenlabs"), image: bind("openai-image") });
    return config;
  } catch (error) {
    config.close();
    throw error;
  }
}
