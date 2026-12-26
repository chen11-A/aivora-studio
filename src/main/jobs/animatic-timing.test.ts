import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OAuthManager } from "../auth/auth-manager";
import { createSecretVault } from "../auth/secret-vault";
import { syncEpisodeShotDurationsToSpeech } from "../media/audio-first-sync";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import {
  computeAnimaticTargetDurationSec,
  resolveProviderLegalVideoDuration,
  resolveVideoQualityTierSpec,
} from "./animatic-timing";
import { BatchJobScheduler } from "./batch-scheduler";
import { quotePaidAction } from "./budget-pricing";
import { recordSuccessfulTakeInDb } from "./job-persistence";
import { GenerationJobQueue } from "./job-queue";

const tempDirs: string[] = [];

const mockVault = createSecretVault({
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (plain) => Buffer.from(plain, "utf8"),
  decryptString: (buf) => buf.toString("utf8"),
});

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

describe("M3 Animatic-First duration sync, provider legal bucket anti-statue trim, and Draft -> Final upgrade", () => {
  it("syncs 5.8s speech + 0.35s pad to 6.2s, maps UP to 7s Seedance / 10s Kling buckets, and auto-lands trimOutSec=6.2s on video adoption with 0s statue tail", () => {
    expect(computeAnimaticTargetDurationSec({ speechDurationSec: 5.8, tailPadSec: 0.35 })).toBe(6.2);
    expect(
      resolveProviderLegalVideoDuration({
        protocol: "seedance-video",
        modelId: "doubao-seedance-2-0-260128",
        desiredDurationSec: 6.2,
      }).providerDurationSec,
    ).toBe(7);
    expect(
      resolveProviderLegalVideoDuration({
        protocol: "kling-video",
        modelId: "kling-v2-master",
        desiredDurationSec: 6.2,
      }).providerDurationSec,
    ).toBe(10);

    const root = mkdtempSync(path.join(tmpdir(), "aivora-m3-animatic-"));
    tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "projects"));
    try {
      const ws = projects.createProject({ name: "配音定拍防雕像", aspectRatio: "16:9", stylePreset: "电影写实" });
      const projectId = ws.project.id;
      const projDir = projects.resolveProjectDir(projectId)!;
      mkdirSync(path.join(projDir, "assets"), { recursive: true });
      writeFileSync(path.join(projDir, "assets", "sp1.mp3"), Buffer.from("fake-mp3"));
      writeFileSync(path.join(projDir, "assets", "vid10s.mp4"), Buffer.from("fake-mp4"));

      const ep = ws.episodes[0]!;
      const shot = ws.shots[0]!;
      projects.updateShot({
        projectId,
        shotId: shot.id,
        durationSec: 4,
        dialogue: "今晚渡口风浪太大，最后一班船不能再等了。",
        speaker: "林晚",
        speakerStatus: "confirmed",
      });

      // Record a 5.8s speech take (auto-selected on first speech)
      recordSuccessfulTakeInDb(projects, {
        projectId,
        shotId: shot.id,
        kind: "speech",
        media: { mediaPath: "assets/sp1.mp3", mediaSha256: "sha_sp1" },
        promptSnapshot: "今晚渡口风浪太大，最后一班船不能再等了。",
        providerInfo: "OpenAI TTS",
        durationSec: 5.8,
      });

      // Run episode Animatic Duration Sync (padTailSec = 0.35 -> 6.2s)
      const synced = syncEpisodeShotDurationsToSpeech({
        projects,
        projectId,
        episodeId: ep.id,
        tailPadSec: 0.35,
      });
      expect(synced.updatedCount).toBe(1);
      expect(synced.changes[0]!.newDurationSec).toBe(6.2);

      // Now Kling returns a 10.0s bucketed video take and the user adopts it:
      const vidTake = recordSuccessfulTakeInDb(projects, {
        projectId,
        shotId: shot.id,
        kind: "video",
        media: { mediaPath: "assets/vid10s.mp4", mediaSha256: "sha_vid10" },
        promptSnapshot: "雨夜渡口",
        providerInfo: "Kling · kling-v2-master",
        durationSec: 10.0,
      });
      const afterAdopt = projects.selectTake({
        projectId,
        shotId: shot.id,
        takeId: vidTake.takeId,
        kind: "video",
      });
      const adoptedShot = afterAdopt.shots.find((s) => s.id === shot.id)!;
      expect(adoptedShot.durationSec).toBe(6.2);
      // Auto-landed trimOutSec at 6.2s -> zero truncated speech AND zero 3.8s frozen statue tail!
      expect(adoptedShot.trimOutSec).toBe(6.2);
    } finally {
      projects.closeAll();
    }
  });

  it("prices Omni video output using the requested resolution and whole-second duration", () => {
    const modelId = "gemini-omni-1.2-flash";
    const draft = resolveVideoQualityTierSpec({ modelId, protocol: "gemini-official", tier: "draft" });
    const final = resolveVideoQualityTierSpec({ modelId, protocol: "gemini-official", tier: "final" });
    expect(draft.pricingResolution).toBe("360p");
    expect(final.pricingResolution).toBe("720p");
    const quote = (durationSec: number, resolution?: string) => quotePaidAction({ kind: "video", modelId, resolution, durationSec });
    expect(quote(3, draft.pricingResolution)).toMatchObject({ quotedCents: 7, resolutionTier: "360p" });
    expect(quote(3.1, draft.pricingResolution).quotedCents).toBe(10);
    expect(quote(4, final.pricingResolution).quotedCents).toBe(28);
    expect(quote(4)).toEqual(quote(4, final.pricingResolution));
  });

  it("routes draft vs final video quality tiers honestly without fake discounts and filters only adopted draft shots on 1-click HD upgrade", () => {
    const seedanceDraft = resolveVideoQualityTierSpec({
      protocol: "seedance-video",
      modelId: "doubao-seedance-2-0-260128",
      tier: "draft",
    });
    expect(seedanceDraft.nativeDraftSupported).toBe(true);
    expect(seedanceDraft.seedanceResolution).toBe("480p");

    const grokDraft = resolveVideoQualityTierSpec({
      protocol: "oauth-grok",
      modelId: "grok-imagine-video",
      tier: "draft",
    });
    expect(grokDraft.nativeDraftSupported).toBe(false);
    expect(grokDraft.pricingResolution).toBeUndefined();
    expect(grokDraft.notice).toContain("不区分独立低清计费档");

    const root = mkdtempSync(path.join(tmpdir(), "aivora-m3-draft-upgrade-"));
    tempDirs.push(root);
    const projects = new ProjectStore(path.join(root, "projects"));
    const globalConfig = new GlobalConfigStore(path.join(root, "global"), mockVault);
    const oauth = new OAuthManager(globalConfig, async () => undefined);

    try {
      const prov = globalConfig.saveProvider({
        name: "火山方舟 Seedance",
        protocol: "seedance-video",
        baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
        apiKey: "sk-seedance",
        enabled: true,
        models: ["doubao-seedance-2-0-260128"],
      });
      const catalog = globalConfig.getProviderCredentials(prov.id, "catalog")!;
      expect(globalConfig.saveProviderModelsIfUnchanged(catalog, prov.models)).toBe(true);
      globalConfig.updateRouting({
        script: null,
        image: null,
        video: {
          source: "provider",
          sourceId: prov.id,
          modelId: "doubao-seedance-2-0-260128",
        },
        tts: null,
      });

      const ws0 = projects.createProject({ name: "样片升档成片", aspectRatio: "16:9", stylePreset: "电影写实" });
      const projectId = ws0.project.id;
      const projDir = projects.resolveProjectDir(projectId)!;
      mkdirSync(path.join(projDir, "assets"), { recursive: true });
      const imgFile = path.join(root, "ff.png");
      writeFileSync(imgFile, TINY_PNG);
      writeFileSync(path.join(projDir, "assets", "draft1.mp4"), Buffer.from("mp4-draft"));
      writeFileSync(path.join(projDir, "assets", "final2.mp4"), Buffer.from("mp4-final"));

      const ep = ws0.episodes[0]!;
      const sc = ws0.scenes[0]!;
      while (projects.openProject(projectId).shots.length < 2) {
        projects.createShot({ projectId, episodeId: ep.id, sceneId: sc.id });
      }
      const [shot1, shot2] = projects
        .openProject(projectId)
        .shots.sort((a, b) => a.orderIndex - b.orderIndex);

      // Give both shots confirmed first-frame images
      projects.importShotTakeFromPath({ projectId, shotId: shot1!.id, kind: "image", sourceFilePath: imgFile });
      projects.importShotTakeFromPath({ projectId, shotId: shot2!.id, kind: "image", sourceFilePath: imgFile });

      // Shot 1 adopts a [tier:draft] video; Shot 2 adopts a final HD video
      const tDraft = recordSuccessfulTakeInDb(projects, {
        projectId,
        shotId: shot1!.id,
        kind: "video",
        media: { mediaPath: "assets/draft1.mp4", mediaSha256: "sha_d1" },
        promptSnapshot: shot1!.visualPrompt,
        providerInfo: "火山方舟 Seedance · doubao-seedance-2-0-260128 [tier:draft]",
        durationSec: 4,
      });
      projects.selectTake({ projectId, shotId: shot1!.id, takeId: tDraft.takeId, kind: "video" });

      const tFinal = recordSuccessfulTakeInDb(projects, {
        projectId,
        shotId: shot2!.id,
        kind: "video",
        media: { mediaPath: "assets/final2.mp4", mediaSha256: "sha_f2" },
        promptSnapshot: shot2!.visualPrompt,
        providerInfo: "火山方舟 Seedance · doubao-seedance-2-0-260128",
        durationSec: 4,
      });
      projects.selectTake({ projectId, shotId: shot2!.id, takeId: tFinal.takeId, kind: "video" });

      const queue = new GenerationJobQueue(projects, globalConfig, oauth);
      const scheduler = new BatchJobScheduler(projects, queue);

      // Standard incremental video batch skips both (both have ready videos)
      const normalBatch = scheduler.prepareBatchPlan({
        projectId,
        episodeId: ep.id,
        mode: "video",
        qualityTier: "final",
      });
      expect(normalBatch.plans).toHaveLength(0);
      expect(normalBatch.draftUpgradeCandidateCount).toBe(1);

      // 1-click "onlyUpgradeDrafts" selects ONLY shot 1 and upgrades it at qualityTier = "final"!
      const upgradeBatch = scheduler.prepareBatchPlan({
        projectId,
        episodeId: ep.id,
        mode: "video",
        onlyUpgradeDrafts: true,
      });
      expect(upgradeBatch.canRun).toBe(false);
      expect(scheduler.prepareBatchPlan({
        projectId, episodeId: ep.id, mode: "video", onlyUpgradeDrafts: true, shotIds: [shot1!.id],
      }).canRun).toBe(true);
      expect(upgradeBatch.plans).toHaveLength(1);
      expect(upgradeBatch.plans[0]!.shotId).toBe(shot1!.id);
      expect(upgradeBatch.plans[0]!.qualityTier).toBe("final");
    } finally {
      projects.closeAll();
      globalConfig.close();
    }
  });
});
