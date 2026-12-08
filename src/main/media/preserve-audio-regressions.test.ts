import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateEpisodeExportReadiness,
  evaluateShotSpeechStatus,
  isAmbientOnlyPreservedAudioTake,
  resolveEffectiveSpeechTake,
} from "../../shared/media-selection";
import { OAuthManager } from "../auth/auth-manager";
import { BatchJobScheduler } from "../jobs/batch-scheduler";
import { recordSuccessfulTakeInDb } from "../jobs/job-persistence";
import { GenerationJobQueue } from "../jobs/job-queue";
import { sampleCenterRgb } from "../jobs/last-ferry-e2e-fixture";
import { GlobalConfigStore } from "../storage/global-store";
import { ProjectStore } from "../storage/project-store";
import { runEpisodeContentAndSubtitleQc } from "./content-qc";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import {
  preserveShotOriginalAudioBeforeVideoSwap,
  restoreShotNativeAudioOnVideoSwap,
} from "./preserve-original-audio";
import { renderSeamCandidateComparisonPreview } from "./seam-clip-extractor";
import {
  adoptSeamContinuationCandidate,
  importSeamContinuationCandidate,
} from "./seam-continuation-service";
import { detectShotLocalSpeechWindows } from "./subtitle-align";

const tempDirs: string[] = [];

const mockVault = {
  isAvailable: () => true,
  encryptToBase64: (plain: string) => Buffer.from(plain, "utf8").toString("base64"),
  decryptFromBase64: (b64: string) => Buffer.from(b64, "base64").toString("utf8"),
};

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function makeToneMp4(
  ffmpegPath: string,
  outPath: string,
  hexColor: string,
  freqHz: number | null,
  durationSec = 2.4,
): Promise<void> {
  if (freqHz === null) {
    await runMediaBinary(ffmpegPath, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", `color=c=${hexColor}:s=320x180:r=24:d=${durationSec}`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", outPath,
    ]);
    return;
  }
  await runMediaBinary(ffmpegPath, [
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", `color=c=${hexColor}:s=320x180:r=24:d=${durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:duration=${durationSec}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-ar", "48000", "-ac", "2", "-shortest", outPath,
  ]);
}

async function makeToneAudioM4a(
  ffmpegPath: string,
  outPath: string,
  freqHz: number,
  durationSec = 2.2,
): Promise<void> {
  await runMediaBinary(ffmpegPath, [
    "-hide_banner", "-nostdin", "-y",
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:duration=${durationSec}`,
    "-c:a", "aac", "-ar", "48000", "-ac", "2", outPath,
  ]);
}

async function probeBandMeanDb(
  ffmpegPath: string,
  fileAbs: string,
  hz: number,
  startSec = 2.1,
  durSec = 1.4,
): Promise<number> {
  const bp = `bandpass=f=${hz}:width_type=h:w=120`;
  const out = await runMediaBinary(ffmpegPath, [
    "-hide_banner", "-nostdin", "-ss", String(startSec), "-t", String(durSec), "-i", fileAbs,
    "-af", `${bp},${bp},volumedetect`, "-f", "null", "-",
  ]);
  const raw = /mean_volume:\s*([-\d.]+|-inf)/.exec(out.stderr)?.[1] ?? "-99";
  return raw === "-inf" ? -99 : Number(raw);
}

describe("preserve-original-audio & ambient rain speech-status regressions", () => {
  it("Test 1 (voice + rain composite): preserves BOTH standalone TTS voice (1200Hz) and old video rain (300Hz), mutes new clip noise (1970Hz), and restores standalone speech on uncheck", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const base = mkdtempSync(path.join(tmpdir(), "aivora-pres-audio-mix-"));
    tempDirs.push(base);

    const projects = new ProjectStore(path.join(base, "ws"));
    const created = projects.createProject({ name: "人声加雨声合并保留", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const episodeId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;
    const shot15 = created.shots[0]!;
    const shot16 = projects.createShot({ projectId, episodeId, sceneId });

    const s15Mp4 = path.join(base, "s15.mp4");
    const s16V1RainMp4 = path.join(base, "s16_v1_rain_300hz.mp4");
    const s16TtsVoiceM4a = path.join(base, "s16_tts_voice_1200hz.m4a");
    const s16V2NoiseMp4 = path.join(base, "s16_v2_blue_1970hz.mp4");
    const s16V3GoldMp4 = path.join(base, "s16_v3_gold.mp4");

    await Promise.all([
      makeToneMp4(ff.ffmpegPath!, s15Mp4, "0xcc2222", null, 2.0),
      makeToneMp4(ff.ffmpegPath!, s16V1RainMp4, "0x11aa33", 300, 2.4),
      makeToneAudioM4a(ff.ffmpegPath!, s16TtsVoiceM4a, 1200, 2.2),
      makeToneMp4(ff.ffmpegPath!, s16V2NoiseMp4, "0x1155ee", 1970, 2.4),
      makeToneMp4(ff.ffmpegPath!, s16V3GoldMp4, "0xddaa11", null, 2.4),
    ]);

    projects.updateShot({ projectId, shotId: shot15.id, title: "镜 15", durationSec: 2.0 });
    projects.updateShot({
      projectId, shotId: shot16.id, title: "镜 16 · 雨夜道谢", durationSec: 2.4,
      speaker: "沈叔", speakerStatus: "confirmed", dialogue: "谢谢。", subtitle: "谢谢。", nativeAudioEnabled: true,
    });
    projects.importShotTakeFromPath({ projectId, shotId: shot15.id, kind: "video", sourceFilePath: s15Mp4, durationSec: 2.0 });
    projects.importShotTakeFromPath({ projectId, shotId: shot16.id, kind: "video", sourceFilePath: s16V1RainMp4, durationSec: 2.4 });
    projects.importShotTakeFromPath({ projectId, shotId: shot16.id, kind: "speech", sourceFilePath: s16TtsVoiceM4a, durationSec: 2.2 });

    const ttsTake = projects.openProject(projectId).shots.find((s) => s.id === shot16.id)!.selectedSpeechTakeId!;
    const imp = await importSeamContinuationCandidate(
      { projects },
      { projectId, episodeId, prevShotId: shot15.id, nextShotId: shot16.id, strategy: "new_angle", placement: "replace_next", handoffTarget: "flow_ingredients", sourceFilePath: s16V2NoiseMp4 },
    );
    expect(imp.ok).toBe(true);

    // A/B preview with keepOriginalAudio: true MUST contain BOTH 1200Hz voice AND 300Hz rain, and mute 1970Hz noise!
    const prevAb = await renderSeamCandidateComparisonPreview({
      workspace: projects.openProject(projectId), projectDir: projects.openProject(projectId).dirPath,
      episodeId, prevShotId: shot15.id, nextShotId: shot16.id, placement: "replace_next",
      candidateMediaPath: imp.candidate!.mediaPath!, candidateDurationSec: imp.candidate!.durationSec, keepOriginalAudio: true,
    });
    expect(prevAb.ok, prevAb.message).toBe(true);
    const prevCandAbs = path.join(projects.openProject(projectId).dirPath, prevAb.candidateMediaPath!);
    expect(await probeBandMeanDb(ff.ffmpegPath!, prevCandAbs, 1200)).toBeGreaterThan(-35);
    expect(await probeBandMeanDb(ff.ffmpegPath!, prevCandAbs, 300)).toBeGreaterThan(-42);
    expect(await probeBandMeanDb(ff.ffmpegPath!, prevCandAbs, 1970)).toBeLessThan(-50);

    // Adopt v2 with keepOriginalAudio: true -> creates mixed speech take + mutes v2 native audio
    const adopted = await adoptSeamContinuationCandidate(
      { projects },
      { projectId, episodeId, nextShotId: shot16.id, candidateId: imp.candidate!.id, keepOriginalAudio: true },
    );
    expect(adopted.ok, adopted.message).toBe(true);
    expect(adopted.message).toContain("合并保留");
    const wsAfterV2 = projects.openProject(projectId);
    const s16V2 = wsAfterV2.shots.find((s) => s.id === shot16.id)!;
    expect(s16V2.nativeAudioEnabled).toBe(false);
    expect(s16V2.selectedSpeechTakeId).not.toBe(ttsTake);
    expect(evaluateShotSpeechStatus(s16V2, wsAfterV2.takes, wsAfterV2.assets).state).toBe("ready");

    // Export MP4 and assert v2 blue frame + 1200Hz voice + 300Hz rain + muted 1970Hz noise
    const outMp4 = path.join(base, "composite_export.mp4");
    const exp = await exportEpisodeToMp4({ workspace: wsAfterV2, projectDir: wsAfterV2.dirPath, episodeId, outputPath: outMp4, exportMode: "preview" });
    expect(exp.ok, exp.message).toBe(true);
    const framePng = path.join(base, "shot16.png");
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-ss", "3.0", "-i", outMp4, "-frames:v", "1", framePng]);
    const [r, g, b] = await sampleCenterRgb(ff.ffmpegPath!, framePng);
    expect(b).toBeGreaterThan(170);
    expect(r).toBeLessThan(80);
    expect(g).toBeLessThan(130);
    expect(await probeBandMeanDb(ff.ffmpegPath!, outMp4, 1200)).toBeGreaterThan(-35);
    expect(await probeBandMeanDb(ff.ffmpegPath!, outMp4, 300)).toBeGreaterThan(-42);
    expect(await probeBandMeanDb(ff.ffmpegPath!, outMp4, 1970)).toBeLessThan(-50);

    // Second swap v2 -> v3 preserves the composite speech take (does not fail or drop rain)
    const wsWithV3 = projects.importShotTakeFromPath({ projectId, shotId: shot16.id, kind: "video", sourceFilePath: s16V3GoldMp4, durationSec: 2.4, preserveExistingSelection: true });
    const v3Take = wsWithV3.takes.filter((t) => t.shotId === shot16.id && t.kind === "video").sort((x, y) => y.versionNumber - x.versionNumber)[0]!;
    const second = await preserveShotOriginalAudioBeforeVideoSwap({ projects, projectId, shotId: shot16.id, incomingVideoTakeId: v3Take.id });
    expect(second.mode).toBe("kept_speech_take");
    expect(second.speechTakeId).toBe(s16V2.selectedSpeechTakeId);

    // Explicit uncheck restores standalone ttsTake + nativeAudioEnabled = true
    restoreShotNativeAudioOnVideoSwap({ projects, projectId, shotId: shot16.id });
    const restoredShot = projects.openProject(projectId).shots.find((s) => s.id === shot16.id)!;
    expect(restoredShot.nativeAudioEnabled).toBe(true);
    expect(restoredShot.selectedSpeechTakeId).toBe(ttsTake);

    projects.closeAll();
  }, 120_000);

  it("Test 2 (dialogue added after ambient rain swap): keeps rain audio without stretching duration, flags missing voiceover once dialogue is added, queues batch speech, and auto-adopts new TTS", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const base = mkdtempSync(path.join(tmpdir(), "aivora-ambient-rain-"));
    tempDirs.push(base);

    const projects = new ProjectStore(path.join(base, "ws"));
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    const prov = globalConfig.saveProvider({
      name: "Test TTS", protocol: "openai-tts", baseUrl: "https://api.example.com/v1", models: ["gpt-4o-mini-tts"], apiKey: "k_test", enabled: true,
    });
    globalConfig.updateRouting({ script: null, image: null, video: null, tts: { source: "provider", sourceId: prov.id, modelId: "gpt-4o-mini-tts" } });

    const created = projects.createProject({ name: "无对白保雨声后补台词", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const episodeId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;
    const linwan = projects.createAsset({ projectId, kind: "character", name: "林晚" });
    const shot15 = created.shots[0]!;
    const shot16 = projects.createShot({ projectId, episodeId, sceneId });

    const s15Mp4 = path.join(base, "s15.mp4");
    const s16V1RainMp4 = path.join(base, "s16_v1_rain_300hz.mp4");
    const s16V2SilentMp4 = path.join(base, "s16_v2_silent_blue.mp4");
    const ttsNewM4a = path.join(base, "tts_new_880hz.m4a");
    await Promise.all([
      makeToneMp4(ff.ffmpegPath!, s15Mp4, "0xcc2222", null, 2.0),
      makeToneMp4(ff.ffmpegPath!, s16V1RainMp4, "0x11aa33", 300, 2.4),
      makeToneMp4(ff.ffmpegPath!, s16V2SilentMp4, "0x1155ee", null, 2.4),
      makeToneAudioM4a(ff.ffmpegPath!, ttsNewM4a, 880, 1.5),
    ]);

    projects.updateShot({ projectId, shotId: shot15.id, title: "镜 15", durationSec: 2.0 });
    projects.updateShot({ projectId, shotId: shot16.id, title: "镜 16 · 雨夜空镜", durationSec: 2.4, dialogue: "", subtitle: "", nativeAudioEnabled: true });
    projects.importShotTakeFromPath({ projectId, shotId: shot15.id, kind: "video", sourceFilePath: s15Mp4, durationSec: 2.0 });
    projects.importShotTakeFromPath({ projectId, shotId: shot16.id, kind: "video", sourceFilePath: s16V1RainMp4, durationSec: 2.4 });

    const imp = await importSeamContinuationCandidate(
      { projects },
      { projectId, episodeId, prevShotId: shot15.id, nextShotId: shot16.id, strategy: "new_angle", placement: "replace_next", handoffTarget: "flow_ingredients", sourceFilePath: s16V2SilentMp4 },
    );
    expect(imp.ok).toBe(true);
    const adopted = await adoptSeamContinuationCandidate(
      { projects },
      { projectId, episodeId, nextShotId: shot16.id, candidateId: imp.candidate!.id, keepOriginalAudio: true },
    );
    expect(adopted.ok, adopted.message).toBe(true);

    // Phase A: while dialogue is still "", preserved ambient rain has state="none" / "已保留环境声", exports rain, and speechCount === 0
    const wsAmbient = projects.openProject(projectId);
    const shotAmbient = wsAmbient.shots.find((s) => s.id === shot16.id)!;
    expect(evaluateShotSpeechStatus(shotAmbient, wsAmbient.takes, wsAmbient.assets)).toEqual({ state: "none", label: "已保留环境声" });
    const effAmbient = resolveEffectiveSpeechTake(shotAmbient, wsAmbient.takes, wsAmbient.assets);
    expect(isAmbientOnlyPreservedAudioTake(effAmbient.take)).toBe(true);
    const readinessAmbient = evaluateEpisodeExportReadiness(wsAmbient, episodeId);
    expect(readinessAmbient.speechCount).toBe(0);
    expect(readinessAmbient.canFormalExport).toBe(true);

    const ambientMp4 = path.join(base, "ambient_rain_export.mp4");
    const expAmb = await exportEpisodeToMp4({ workspace: wsAmbient, projectDir: wsAmbient.dirPath, episodeId, outputPath: ambientMp4, exportMode: "preview" });
    expect(expAmb.ok, expAmb.message).toBe(true);
    expect(await probeBandMeanDb(ff.ffmpegPath!, ambientMp4, 300)).toBeGreaterThan(-38);

    // Phase B: user now adds dialogue to Shot 16 -> rain MUST NOT count as ready voiceover!
    projects.updateShot({
      projectId, shotId: shot16.id,
      dialogue: "小心脚下。", subtitle: "小心脚下。", speaker: "林晚", speakerAssetId: linwan.id, speakerStatus: "confirmed",
    });
    const wsWithLine = projects.openProject(projectId);
    const shotWithLine = wsWithLine.shots.find((s) => s.id === shot16.id)!;
    expect(evaluateShotSpeechStatus(shotWithLine, wsWithLine.takes, wsWithLine.assets)).toEqual({ state: "missing", label: "缺配音" });
    expect(resolveEffectiveSpeechTake(shotWithLine, wsWithLine.takes, wsWithLine.assets).take).toBeNull();
    expect(await detectShotLocalSpeechWindows(projects, projectId, shot16.id)).toBeUndefined();

    const readinessBlocked = evaluateEpisodeExportReadiness(wsWithLine, episodeId);
    expect(readinessBlocked.speechCount).toBe(0);
    expect(readinessBlocked.canFormalExport).toBe(false);
    expect(readinessBlocked.formalBlockingIssues.some((iss) => iss.shotId === shot16.id && iss.reason === "有对白未配音")).toBe(true);

    const qcWithLine = runEpisodeContentAndSubtitleQc({ workspace: wsWithLine, episodeId });
    expect(qcWithLine.issues.some((iss) => iss.shotId === shot16.id && iss.message.includes("缺配音"))).toBe(true);

    const queue = new GenerationJobQueue(projects, globalConfig, new OAuthManager(globalConfig, async () => undefined), async () => new Response(new Uint8Array()));
    const scheduler = new BatchJobScheduler(projects, queue);
    const batchPlan = scheduler.prepareBatchPlan({ projectId, episodeId, mode: "speech" });
    expect(batchPlan.plans.some((p) => p.shotId === shot16.id)).toBe(true);

    // Phase C: AI generates first real speech take -> auto-adopts over the ambient-only take!
    const recorded = recordSuccessfulTakeInDb(projects, {
      projectId, shotId: shot16.id, kind: "speech",
      media: { mediaPath: projects.openProject(projectId).takes.find((t) => t.shotId === shot16.id && t.kind === "speech")!.mediaPath, mediaSha256: "sha_tts_new" },
      promptSnapshot: "[voice:alloy] 小心脚下。", providerInfo: "OpenAI TTS", durationSec: 1.5,
    });
    const wsAfterTts = projects.openProject(projectId);
    const shotAfterTts = wsAfterTts.shots.find((s) => s.id === shot16.id)!;
    expect(shotAfterTts.selectedSpeechTakeId).toBe(recorded.takeId);
    expect(evaluateShotSpeechStatus(shotAfterTts, wsAfterTts.takes, wsAfterTts.assets)).toEqual({ state: "ready", label: "已配音" });

    projects.closeAll();
    globalConfig.close();
  }, 120_000);
});
