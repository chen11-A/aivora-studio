import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createSecretVault } from "../auth/secret-vault";
import { OAuthManager } from "../auth/auth-manager";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";

it.each([
  { protocol: "fish-tts", baseUrl: "https://api.fish.audio", model: "s3-pro", voice: "fish-voice-id", path: "/v1/tts", auth: "Authorization" },
  { protocol: "elevenlabs-tts", baseUrl: "https://api.elevenlabs.io", model: "eleven_v3", voice: "voice-123", path: "/v1/text-to-speech/voice-123", auth: "xi-api-key" },
] as const)("dispatches $protocol using the provider's actual path and authentication", async (testCase) => {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-tts-contract-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
  const config = new GlobalConfigStore(path.join(root, "config"), vault);
  try {
    const provider = config.saveProvider({ name: "mock", ...testCase, models: [testCase.model], apiKey: "secret", enabled: true });
    const creds = config.getProviderCredentials(provider.id, "catalog")!;
    expect(config.saveProviderModelsIfUnchanged(creds, [testCase.model], [testCase.voice])).toBe(true);
    config.updateRouting({ script: null, image: null, video: null, tts: { source: "provider", sourceId: provider.id, modelId: testCase.model } });
    const ws = projects.createProject({ name: "配音协议", aspectRatio: "16:9" });
    const actor = projects.createAsset({ projectId: ws.project.id, kind: "character", name: "林晚", voiceId: testCase.voice });
    projects.updateShot({ projectId: ws.project.id, shotId: ws.shots[0]!.id, dialogue: "你好。", speaker: "林晚", speakerAssetId: actor.id, speakerStatus: "confirmed" });
    const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const fetcher: typeof fetch = async (url, init) => { calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) }); return new Response(Buffer.concat([Buffer.from("ID3"), Buffer.alloc(256, 1)])); };
    const queue = new GenerationJobQueue(projects, config, new OAuthManager(config, async () => undefined), fetcher);
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId: ws.shots[0]!.id, kind: "speech" });
    expect(plan.canRun).toBe(true);
    await queue.confirmAndRun(plan);
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).pathname).toBe(testCase.path);
    expect(calls[0]!.headers.get(testCase.auth)).toBe(testCase.protocol === "fish-tts" ? "Bearer secret" : "secret");
    expect(calls[0]!.body.text).toBe("你好。");
    expect(testCase.protocol === "fish-tts" ? calls[0]!.body.reference_id : calls[0]!.body.model_id).toBe(testCase.protocol === "fish-tts" ? testCase.voice : testCase.model);
  } finally { projects.closeAll(); config.close(); rmSync(root, { recursive: true, force: true }); }
});
