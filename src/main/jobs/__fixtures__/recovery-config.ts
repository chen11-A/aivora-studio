import path from "node:path";
import { createSecretVault } from "../../auth/secret-vault";
import { GlobalConfigStore } from "../../storage/global-store";

// The child and the process recovering its ledger must see the same persisted
// connection generation. No account or operating-system vault is involved.
export function openRecoveryConfig(root: string) {
  return new GlobalConfigStore(path.join(root, "fixture-config"), createSecretVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "fixture",
    encryptString: text => Buffer.from(text),
    decryptString: bytes => bytes.toString(),
  }));
}

export function seedRecoveryProvider(config: GlobalConfigStore, video: boolean) {
  const modelId = video ? "kling-v2-master" : "gpt-image-1";
  const provider = config.saveProvider({
    name: "offline fixture", enabled: true, models: [modelId],
    protocol: video ? "kling-video" : "openai-image",
    baseUrl: video ? "https://api-beijing.klingai.com" : "https://mock.invalid/v1",
    apiKey: "fake", ...(video ? { secondaryKey: "fake-secondary" } : {}),
  });
  const requested = config.getProviderCredentials(provider.id, "catalog");
  if (!requested || !config.saveProviderModelsIfUnchanged(requested, [modelId]))
    throw Error("Fixture catalogue changed while setting up the recovery test");
  const route = { source: "provider" as const, sourceId: provider.id, modelId };
  config.updateRouting({ script: null, image: video ? null : route, video: video ? route : null, tts: null });
  return provider.id;
}
