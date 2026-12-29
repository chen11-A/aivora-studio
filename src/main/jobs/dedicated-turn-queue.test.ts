import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createSecretVault } from "../auth/secret-vault";
import { OAuthManager } from "../auth/auth-manager";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";
import { DirectorService } from "../skills/director-service";


it.each(["fish-tts", "elevenlabs-tts", "cosyvoice-worker"] as const)("checks %s per-turn requests", async (protocol) => {
  const model = protocol === "fish-tts" ? "s3-pro" : protocol === "elevenlabs-tts" ? "eleven_v3" : "cosyvoice";
  const base = mkdtempSync(path.join(tmpdir(), "aivora-multi-speech-"));
  const projects = new ProjectStore(path.join(base, "ws"));
  const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
  const config = new GlobalConfigStore(path.join(base, "config"), vault);
  try {
    const provider = config.saveProvider({ name: "mock", protocol, baseUrl: "https://mock.invalid", models: [model], apiKey: "key", enabled: true });
    const creds = config.getProviderCredentials(provider.id, "catalog")!;
    expect(config.saveProviderModelsIfUnchanged(creds, [model], ["nova", "onyx"])).toBe(true);
    if (protocol === "cosyvoice-worker") {
      expect(() => config.updateRouting({ tts: { source: "provider", sourceId: provider.id, modelId: model } })).toThrow(/CosyVoice|不支持/);
      return;
    }
    config.updateRouting({ script: null, image: null, video: null, tts: { source: "provider", sourceId: provider.id, modelId: model } });
    const ws = projects.createProject({ name: "逐句测试", aspectRatio: "16:9", initialScript: "第一场 · 旧灯塔 · 夜\n人物：林晚、沈砚\n林晚问：“灯亮吗？”沈砚答：“灭了。”林晚又问：“谁关的？”\n海面上只剩一片漆黑。" });
    projects.createAsset({ projectId: ws.project.id, kind: "character", name: "林晚", voiceId: "nova" });
    projects.createAsset({ projectId: ws.project.id, kind: "character", name: "沈砚", voiceId: "onyx" });
    const oauth = new OAuthManager(config, async () => undefined);
    const director = new DirectorService(projects, config, oauth, async () => { throw new Error('offline only'); });
    const proposed = await director.proposeSplit({ projectId: ws.project.id, episodeId: ws.episodes[0]!.id, mode: "offline" });
    expect(proposed.ok && proposed.proposal).toBeTruthy();
    const applied = director.applyProposal({ projectId: ws.project.id, episodeId: ws.episodes[0]!.id, proposal: proposed.proposal! });
    expect(applied.ok).toBe(true);
    const shot = applied.workspace!.shots.find((item) => item.dialogueTurns?.length === 3)!;
    expect(shot).toBeTruthy();
    const shotId = shot.id;
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath).toBeTruthy();
    const fixture = path.join(base, "line.mp3");
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.3", "-c:a", "libmp3lame", fixture]);

    const requests: {path: string; auth: string|null; text: string; voice: string; model: string}[] = [];
    const fish = protocol === "fish-tts";
    const fetcher: typeof fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body));
      const target = new URL(String(url)).pathname;
      requests.push({path: target, auth: new Headers(init?.headers).get(fish ? "Authorization" : "xi-api-key"),
        text: body.text, voice: fish ? body.reference_id : target.split("/").at(-1), model: fish ? new Headers(init?.headers).get("model") : body.model_id });
      return new Response(readFileSync(fixture));
    };
    const queue = new GenerationJobQueue(projects, config, oauth, fetcher);
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId, kind: "speech" });
    expect(plan.canRun, plan.blockingReason ?? "").toBe(true);
    const result = await queue.confirmAndRun(plan);
    expect(result.ok, result.message).toBe(true);
    expect(requests).toEqual(["nova","onyx","nova"].map((voice,i) => ({
      path: fish ? "/v1/tts" : "/v1/text-to-speech/" + voice, auth: fish ? "Bearer key" : "key",
      text: ["灯亮吗？","灭了。","谁关的？"][i], voice, model,
    })));
  } finally { projects.closeAll(); config.close(); rmSync(base, {recursive:true,force:true}); }
}, 60000);
