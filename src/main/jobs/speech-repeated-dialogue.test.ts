import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createSecretVault } from "../auth/secret-vault";
import { OAuthManager } from "../auth/auth-manager";
import { probeFfmpegStatus, runMediaBinary } from "../media/ffmpeg-locator";
import { DirectorService } from "../skills/director-service";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { GenerationJobQueue } from "./job-queue";

it.each([
  { text: "林晚说：“别开门。”沈砚说：“别开门。”", expected: ["nova", "onyx"], flip: false },
  { text: "林晚说：“我在。”林晚又说：“我在。”", expected: ["nova", "nova"], flip: false },
  { text: "林晚说：“门没有开。”沈砚说：“别进去。”", expected: [], flip: true },
])("preserves repeated lines and blocks reversed meaning through the actual director and queue", async ({ text, expected, flip }) => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-repeated-lines-"));
  const projects = new ProjectStore(path.join(base, "ws"));
  const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
  const config = new GlobalConfigStore(path.join(base, "config"), vault);
  try {
    const provider = config.saveProvider({ name: "mock", protocol: "openai-tts", baseUrl: "https://mock.invalid/v1", models: ["tts-1"], apiKey: "key", enabled: true });
    const catalog = config.getProviderCredentials(provider.id, "catalog")!;
    expect(config.saveProviderModelsIfUnchanged(catalog, provider.models, ["nova", "onyx"])).toBe(true);
    config.updateRouting({ script: null, image: null, video: null, tts: { source: "provider", sourceId: provider.id, modelId: "tts-1" } });
    const ws = projects.createProject({ name: "复说", aspectRatio: "16:9", initialScript: `第一场 · 夜\n人物：林晚、沈砚\n${text}\n雨点敲打着玻璃。` });
    projects.createAsset({ projectId: ws.project.id, kind: "character", name: "林晚", voiceId: "nova" });
    projects.createAsset({ projectId: ws.project.id, kind: "character", name: "沈砚", voiceId: "onyx" });
    const oauth = new OAuthManager(config, async () => undefined);
    const director = new DirectorService(projects, config, oauth, async () => { throw new Error('offline only'); });
    const proposal = await director.proposeSplit({ projectId: ws.project.id, episodeId: ws.episodes[0]!.id, mode: "offline" });
    expect(proposal.ok && proposal.proposal).toBeTruthy();
    const applied = director.applyProposal({ projectId: ws.project.id, episodeId: ws.episodes[0]!.id, proposal: proposal.proposal! });
    expect(applied.ok).toBe(true);
    const shot = applied.workspace!.shots.find((item) => item.dialogueTurns?.length === 2)!;
    expect(new Set(shot.dialogueTurns!.map((turn) => turn.id)).size).toBe(2);
    if (flip) projects.updateShot({ projectId: ws.project.id, shotId: shot.id, dialogue: "门已经开。别进去。", dialogueTurns: [{ ...shot.dialogueTurns![0]!, text: "门已经开。" }, shot.dialogueTurns![1]!] });
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath).toBeTruthy();
    const audio = path.join(base, "line.wav");
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.2", "-c:a", "pcm_s16le", audio]);
    const requests: Array<{ input: string; voice: string }> = [];
    const queue = new GenerationJobQueue(projects, config, oauth, async (_url, init) => { requests.push(JSON.parse(String(init?.body))); return new Response(readFileSync(audio)); });
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId: shot.id, kind: "speech" });
    if (flip) {
      expect(plan.canRun).toBe(false);
      await expect(queue.confirmAndRun(plan)).rejects.toThrow();
      expect(requests).toHaveLength(0);
      return;
    }
    expect(plan.blockingReason).toBeNull();
    expect((await queue.confirmAndRun(plan)).ok).toBe(true);
    expect(requests.map((request) => request.voice)).toEqual(expected);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.input).toBe(requests[1]!.input);
  } finally { projects.closeAll(); config.close(); rmSync(base, { recursive: true, force: true }); }
});
