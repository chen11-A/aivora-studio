import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";
import type { LockedProviderSnapshot } from "./job-persistence";
import { runMultiSpeechJob } from "./multi-speech-job";
import {
  applyPerformanceContractV2ToPlan,
  createPerformanceContractV2Extension,
} from "./performance-contract-v2";

it("executes locked turns with the actual paid adapters and combines the results", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-multi-speech-"));
  const projects = new ProjectStore(path.join(base, "ws"));
  const vault = createSecretVault({
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "dpapi",
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  });
  const config = new GlobalConfigStore(path.join(base, "config"), vault);
  try {
    const provider = config.saveProvider({
      name: "mock",
      protocol: "openai-tts",
      baseUrl: "https://api.openai.com/v1",
      models: ["tts-1"],
      apiKey: "key",
      enabled: true,
    });
    const catalog = config.getProviderCredentials(provider.id, "catalog")!;
    expect(config.saveProviderModelsIfUnchanged(catalog, provider.models, ["nova", "onyx"])).toBe(true);
    config.updateRouting({
      script: null,
      image: null,
      video: null,
      tts: { source: "provider", sourceId: provider.id, modelId: "tts-1" },
    });
    const ws = projects.createProject({ name: "逐句测试", aspectRatio: "16:9" });
    const a = projects.createAsset({
      projectId: ws.project.id,
      kind: "character",
      name: "林晚",
      voiceId: "nova",
    });
    const b = projects.createAsset({
      projectId: ws.project.id,
      kind: "character",
      name: "沈砚",
      voiceId: "onyx",
    });
    const shotId = ws.shots[0]!.id;
    projects.updateShot({
      projectId: ws.project.id,
      shotId,
      dialogue: "灯亮吗？灭了。",
      speaker: "林晚",
      speakerAssetId: a.id,
      speakerStatus: "confirmed",
      dialogueTurns: [
        { id: "t1", speaker: "林晚", speakerAssetId: a.id, text: "灯亮吗？" },
        { id: "t2", speaker: "沈砚", speakerAssetId: b.id, text: "灭了。" },
      ],
    });
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath).toBeTruthy();
    const fixture = path.join(base, "line.wav");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner",
      "-nostdin",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=0.3",
      "-c:a",
      "pcm_s16le",
      fixture,
    ]);
    const requests: Array<{ input: string; voice: string }> = [];
    const fetcher: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return new Response(readFileSync(fixture));
    };
    const queue = new GenerationJobQueue(
      projects,
      config,
      new OAuthManager(config, async () => undefined),
      fetcher,
    );
    const ext = createPerformanceContractV2Extension();
    const rawPlan = queue.preparePlan(
      { projectId: ws.project.id, shotId, kind: "speech" },
      undefined,
      [ext],
    );
    const plan = applyPerformanceContractV2ToPlan(projects, projects.openProject(ws.project.id), rawPlan);
    expect(plan.canRun).toBe(true);
    expect(plan.lockedInput.speechTurns?.map((t) => t.voiceId)).toEqual(["nova", "onyx"]);
    const snapshot = JSON.parse(plan.providerSnapshotJson) as LockedProviderSnapshot;
    const credentials = config.getProviderCredentials(provider.id)!;
    const result = await runMultiSpeechJob({
      projects,
      globalConfig: config,
      plan,
      snapshot,
      creds: {
        apiKey: credentials.apiKey,
        secondaryKey: credentials.secondaryKey,
        trustedBaseUrl: credentials.view.baseUrl,
      },
      fetcher,
    });
    expect(result.ok).toBe(true);
    expect(requests.map(({ input, voice }) => ({ input, voice }))).toEqual([
      { input: "灯亮吗？", voice: "nova" },
      { input: "灭了。", voice: "onyx" },
    ]);
    expect(
      projects
        .openProject(ws.project.id)
        .takes.filter((take) => take.shotId === shotId && take.kind === "speech"),
    ).toHaveLength(1);
  } finally {
    projects.closeAll();
    config.close();
    rmSync(base, { recursive: true, force: true });
  }
});
