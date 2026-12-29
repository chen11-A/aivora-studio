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
import { buildShotSubtitleCues } from "../media/episode-timeline-plan";


it("confirms and generates A/B/A attributed lines as one recoverable candidate", async () => {
  const base = mkdtempSync(path.join(tmpdir(), "aivora-multi-speech-"));
  let projects = new ProjectStore(path.join(base, "ws"));
  const vault = createSecretVault({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "dpapi", encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() });
  const config = new GlobalConfigStore(path.join(base, "config"), vault);
  try {
    const provider = config.saveProvider({ name: "mock", protocol: "openai-tts", baseUrl: "https://mock.invalid/v1", models: ["tts-1"], apiKey: "key", enabled: true });
    const catalog = config.getProviderCredentials(provider.id, "catalog")!;
    expect(config.saveProviderModelsIfUnchanged(catalog, provider.models, ["nova", "onyx"])).toBe(true);
    config.updateRouting({ script: null, image: null, video: null, tts: { source: "provider", sourceId: provider.id, modelId: "tts-1" } });
    const ws = projects.createProject({ name: "逐句测试", aspectRatio: "16:9", initialScript: "第一场 · 旧灯塔 · 夜\n人物：林晚、沈砚\n林晚问：“灯亮吗？”沈砚答：“灭了。”林晚又问：“谁关的？”\n海面上只剩一片漆黑。" });
    const a = projects.createAsset({ projectId: ws.project.id, kind: "character", name: "林晚", voiceId: "nova" });
    const b = projects.createAsset({ projectId: ws.project.id, kind: "character", name: "沈砚", voiceId: "onyx" });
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
    const fixture = path.join(base, "line.wav");
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.3", "-c:a", "pcm_s16le", fixture]);
    const requests: Array<{ input: string; voice: string }> = [];
    let failSecond = false;
    let editAfterLast = false;
    const fetcher: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      if (failSecond && requests.length === 5) throw new Error("connection lost");
      if (editAfterLast && requests.length === 7) projects.updateShot({ projectId: ws.project.id, shotId, dialogue: "已变更" });
      return new Response(readFileSync(fixture));
    };
    let queue = new GenerationJobQueue(projects, config, oauth, fetcher);
    const plan = queue.preparePlan({ projectId: ws.project.id, shotId, kind: "speech" });
    expect(plan.canRun).toBe(true);
    expect(plan.lockedInput.speechTurns?.map((t) => t.voiceId)).toEqual(["nova", "onyx", "nova"]);
    const result = await queue.confirmAndRun(plan);
    expect(result.ok).toBe(true);
    expect(requests.map(({ input, voice }) => ({ input, voice }))).toEqual([{ input: "灯亮吗？", voice: "nova" }, { input: "灭了。", voice: "onyx" }, { input: "谁关的？", voice: "nova" }]);
    const after = projects.openProject(ws.project.id);
    const takes = after.takes.filter((take) => take.shotId === shotId && take.kind === "speech");
    expect(takes).toHaveLength(1);
    const shotAfter = after.shots.find((item) => item.id === shotId)!;
    const cues = buildShotSubtitleCues(shotAfter, 0, 1, takes[0]);
    expect(cues.map((cue) => [cue.speaker, cue.text])).toEqual([["林晚", "灯亮吗？"], ["沈砚", "灭了。"], ["林晚", "谁关的？"]]);
    expect(cues[0]!.end).toBeCloseTo(0.3, 2);
    expect(cues[1]!.start).toBeCloseTo(0.3, 2);
    const entries = () => projects.withProjectDb(ws.project.id, db => db.all(
      "SELECT status, dispatched_to_network FROM budget_ledger WHERE kind = 'speech' ORDER BY rowid",
    ));
    expect(entries()).toEqual(Array(3).fill({ status: "settled_estimated", dispatched_to_network: 1 }));
    expect(cues[2]!.start).toBeCloseTo(0.6, 2);
    expect(cues[2]!.end).toBeCloseTo(0.9, 2);
    const trimmed = buildShotSubtitleCues({ ...shotAfter, speechOffsetSec: 0.15, speechTrimEndSec: 0.45 }, 0, 1, takes[0]);
    expect(trimmed[0]!.start).toBe(0);
    expect(trimmed[1]!.end).toBeCloseTo(0.3, 2);
    projects.updateShot({ projectId: ws.project.id, shotId, sourceSpan: null, dialogue: "天亮吗？没有。再等会。", dialogueTurns: [{ id: "t1", speaker: "林晚", speakerAssetId: a.id, text: "天亮吗？" }, { id: "t2", speaker: "沈砚", speakerAssetId: b.id, text: "没有。" }, { id: "t3", speaker: "林晚", speakerAssetId: a.id, text: "再等会。" }] });
    failSecond = true;
    const second = await queue.confirmAndRun(queue.preparePlan({ projectId: ws.project.id, shotId, kind: "speech" }));
    expect(second.job.status).toBe("unknown");
    expect(requests).toHaveLength(5);
    projects.closeAll();
    projects = new ProjectStore(path.join(base, "ws"));
    queue = new GenerationJobQueue(projects, config, oauth, fetcher);
    expect((await queue.recoverUnknownJob({ projectId: ws.project.id, jobId: second.job.id })).ok).toBe(false);
    expect(requests).toHaveLength(5);
    expect(entries().slice(3)).toEqual([
      { status: "settled_estimated", dispatched_to_network: 1 },
      { status: "unknown_hold", dispatched_to_network: 1 },
      { status: "released", dispatched_to_network: 0 },
    ]);
    const thirdTurns = [{ id: "t1", speaker: "林晚", speakerAssetId: a.id, text: "门开了吗？" }, { id: "t2", speaker: "沈砚", speakerAssetId: b.id, text: "开了。" }];
    projects.updateShot({ projectId: ws.project.id, shotId, dialogue: "门开了吗？开了。", dialogueTurns: thirdTurns });
    failSecond = false;
    editAfterLast = true;
    const third = await queue.confirmAndRun(queue.preparePlan({ projectId: ws.project.id, shotId, kind: "speech" }));
    expect(third.job.status).toBe("unknown");
    projects.updateShot({ projectId: ws.project.id, shotId, dialogue: "门开了吗？开了。", dialogueTurns: thirdTurns });
    projects.closeAll();
    projects = new ProjectStore(path.join(base, "ws"));
    queue = new GenerationJobQueue(projects, config, oauth, fetcher);
    expect((await queue.recoverUnknownJob({ projectId: ws.project.id, jobId: third.job.id })).ok).toBe(true);
    expect(requests).toHaveLength(7);
  } finally { projects.closeAll(); config.close(); rmSync(base, { recursive: true, force: true }); }
});
