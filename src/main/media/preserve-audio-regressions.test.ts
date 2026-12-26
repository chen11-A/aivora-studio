import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  evaluateEpisodeExportReadiness,
  evaluateShotSpeechStatus,
  resolveActivePreservedNativeAudio,
  resolveEffectiveSpeechTake,
} from "../../shared/media-selection";
import { OAuthManager } from "../auth/auth-manager";
import { BatchJobScheduler } from "../jobs/batch-scheduler";
import { recordSuccessfulTakeInDb } from "../jobs/job-persistence";
import { GenerationJobQueue } from "../jobs/job-queue";
import { sampleCenterRgb } from "../jobs/last-ferry-e2e-fixture";
import { stageContentAddressedAsset } from "../storage/cas-file";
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
import { computeSegmentCacheKey, type SegmentCacheKeyInput } from "./segment-cache";
import { detectShotLocalSpeechWindows } from "./subtitle-align";

const tempDirs: string[] = [];

const mockVault = {
  isAvailable: () => true,
  encryptToBase64: (plain: string) => Buffer.from(plain, "utf8").toString("base64"),
  decryptFromBase64: (b64: string) => Buffer.from(b64, "base64").toString("utf8"),
};

const openProjects: ProjectStore[] = [];
const openConfigs: GlobalConfigStore[] = [];
afterEach(() => {
  for (const projects of openProjects.splice(0)) projects.closeAll();
  for (const config of openConfigs.splice(0)) config.close();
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

async function makeToneAudioM4a(ffmpegPath: string, outPath: string, freqHz: number, durationSec = 2.2): Promise<void> {
  await runMediaBinary(ffmpegPath, [
    "-hide_banner", "-nostdin", "-y", "-f", "lavfi", "-i", `sine=frequency=${freqHz}:duration=${durationSec}`,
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
  const bp = `bandpass=f=${hz}:width_type=h:w=90`;
  const out = await runMediaBinary(ffmpegPath, [
    "-hide_banner", "-nostdin", "-ss", String(startSec), "-t", String(durSec), "-i", fileAbs,
    "-af", `${bp},${bp},volumedetect`, "-f", "null", "-",
  ]);
  const raw = /mean_volume:\s*([-\d.]+|-inf)/.exec(out.stderr)?.[1] ?? "-99";
  return raw === "-inf" ? -99 : Number(raw);
}

describe("preserve-original-audio & ambient rain speech-status regressions", () => {
  it("Test 1 (240Hz rain + 620Hz standalone speech + 1050Hz new video): keeps rain level, leaves speech independently editable across SQLite reopen, and restores cleanly on uncheck", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const base = mkdtempSync(path.join(tmpdir(), "aivora-pres-audio-mix-"));
    tempDirs.push(base);

    const wsRoot = path.join(base, "ws");
    const projects = new ProjectStore(wsRoot);
    openProjects.push(projects);
    const created = projects.createProject({ name: "人声加雨声独立保留", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const episodeId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;
    const shot15 = created.shots[0]!;
    const shot16 = projects.createShot({ projectId, episodeId, sceneId });

    const s15Mp4 = path.join(base, "s15.mp4");
    const s16V1RainMp4 = path.join(base, "s16_v1_rain_240hz.mp4");
    const s16TtsVoiceM4a = path.join(base, "s16_tts_voice_620hz.m4a");
    const s16TtsV2M4a = path.join(base, "s16_tts_v2_1490hz.m4a");
    const s16V2NoiseMp4 = path.join(base, "s16_v2_blue_1050hz.mp4");

    await Promise.all([
      makeToneMp4(ff.ffmpegPath!, s15Mp4, "0xcc2222", null, 2.0),
      makeToneMp4(ff.ffmpegPath!, s16V1RainMp4, "0x11aa33", 240, 2.4),
      makeToneAudioM4a(ff.ffmpegPath!, s16TtsVoiceM4a, 620, 2.2),
      makeToneAudioM4a(ff.ffmpegPath!, s16TtsV2M4a, 1490, 2.2),
      makeToneMp4(ff.ffmpegPath!, s16V2NoiseMp4, "0x1155ee", 1050, 2.4),
    ]);

    projects.updateShot({ projectId, shotId: shot15.id, title: "镜 15", durationSec: 2.0 });
    projects.updateShot({
      projectId, shotId: shot16.id, title: "镜 16 · 雨夜道谢", durationSec: 2.4,
      speaker: "沈叔", speakerStatus: "confirmed", dialogue: "谢谢。", subtitle: "谢谢。", nativeAudioEnabled: true, audioMode: "ambient_plus_vo",
    });

    projects.importShotTakeFromPath({ projectId, shotId: shot15.id, kind: "video", sourceFilePath: s15Mp4, durationSec: 2.0 });
    projects.importShotTakeFromPath({ projectId, shotId: shot16.id, kind: "video", sourceFilePath: s16V1RainMp4, durationSec: 2.4 });
    projects.importShotTakeFromPath({ projectId, shotId: shot16.id, kind: "speech", sourceFilePath: s16TtsVoiceM4a, durationSec: 2.2 });
    projects.importShotTakeFromPath({ projectId, shotId: shot16.id, kind: "speech", sourceFilePath: s16TtsV2M4a, durationSec: 2.2, preserveExistingSelection: true });

    const ttsTakeV1 = projects.openProject(projectId).shots.find((s) => s.id === shot16.id)!.selectedSpeechTakeId!;
    const ttsTakeV2 = projects.openProject(projectId).takes.find((t) => t.shotId === shot16.id && t.kind === "speech" && t.id !== ttsTakeV1)!.id;

    // Baseline before swap: measure 240Hz rain and 620Hz speech inside Shot 16
    const beforeMp4 = path.join(base, "before_swap.mp4");
    const expBefore = await exportEpisodeToMp4({ workspace: projects.openProject(projectId), projectDir: projects.openProject(projectId).dirPath, episodeId, outputPath: beforeMp4, exportMode: "preview", runQc: false });
    expect(expBefore.ok, expBefore.message).toBe(true);
    const baseline240 = await probeBandMeanDb(ff.ffmpegPath!, beforeMp4, 240);
    const baseline620 = await probeBandMeanDb(ff.ffmpegPath!, beforeMp4, 620);
    expect(baseline240).toBeGreaterThan(-36);
    expect(baseline620).toBeGreaterThan(-30);

    // Import v2 candidate and inspect A/B B-preview BEFORE adoption: 240Hz & 620Hz preserved, 1050Hz muted, DB untouched
    const imp = await importSeamContinuationCandidate(
      { projects },
      { projectId, episodeId, prevShotId: shot15.id, nextShotId: shot16.id, strategy: "new_angle", placement: "replace_next", handoffTarget: "flow_ingredients", sourceFilePath: s16V2NoiseMp4 },
    );
    expect(imp.ok).toBe(true);
    const prevAb = await renderSeamCandidateComparisonPreview({
      workspace: projects.openProject(projectId), projectDir: projects.openProject(projectId).dirPath,
      episodeId, prevShotId: shot15.id, nextShotId: shot16.id, placement: "replace_next",
      candidateMediaPath: imp.candidate!.mediaPath!, candidateDurationSec: imp.candidate!.durationSec, keepOriginalAudio: true,
    });
    expect(prevAb.ok, prevAb.message).toBe(true);
    const prevCandAbs = path.join(projects.openProject(projectId).dirPath, prevAb.candidateMediaPath!);
    const prev240 = await probeBandMeanDb(ff.ffmpegPath!, prevCandAbs, 240);
    const prev620 = await probeBandMeanDb(ff.ffmpegPath!, prevCandAbs, 620);
    expect(prev240).toBeGreaterThan(-38);
    expect(prev620).toBeGreaterThan(-28);
    expect(Math.abs((prev240 - prev620) - (baseline240 - baseline620))).toBeLessThan(2.5);
    expect(await probeBandMeanDb(ff.ffmpegPath!, prevCandAbs, 1050)).toBeLessThan(-55);

    // Adopt v2 -> standalone selectedSpeechTakeId MUST stay ttsTakeV1, while 240Hz rain lives in preservedNativeAudio!
    const adopted = await adoptSeamContinuationCandidate(
      { projects },
      { projectId, episodeId, nextShotId: shot16.id, candidateId: imp.candidate!.id, keepOriginalAudio: true },
    );
    expect(adopted.ok, adopted.message).toBe(true);
    projects.closeAll();

    // Reopen fresh ProjectStore from SQLite to prove persistence across close/reopen
    const reopened = new ProjectStore(wsRoot);
    openProjects.push(reopened);
    const wsAfterV2 = reopened.openProject(projectId);
    const s16V2 = wsAfterV2.shots.find((s) => s.id === shot16.id)!;
    expect(s16V2.nativeAudioEnabled).toBe(false);
    expect(s16V2.selectedSpeechTakeId).toBe(ttsTakeV1);
    expect(s16V2.preservedNativeAudio).toBeTruthy();
    expect(s16V2.preservedNativeAudio?.capturedDialogue).toBe("");
    expect(resolveActivePreservedNativeAudio(s16V2, true)).toBeTruthy();
    expect(evaluateShotSpeechStatus(s16V2, wsAfterV2.takes, wsAfterV2.assets)).toEqual({ state: "ready", label: "已配音" });

    // Export after reopen -> blue v2 visual + 240Hz rain within 4dB of baseline + 620Hz speech + 1050Hz muted
    const outMp4 = path.join(base, "adopted_reopen_export.mp4");
    const exp = await exportEpisodeToMp4({ workspace: wsAfterV2, projectDir: wsAfterV2.dirPath, episodeId, outputPath: outMp4, exportMode: "preview", runQc: false });
    expect(exp.ok, exp.message).toBe(true);
    const framePng = path.join(base, "shot16.png");
    await runMediaBinary(ff.ffmpegPath!, ["-hide_banner", "-nostdin", "-y", "-ss", "3.0", "-i", outMp4, "-frames:v", "1", framePng]);
    const [r, g, b] = await sampleCenterRgb(ff.ffmpegPath!, framePng);
    expect(b).toBeGreaterThan(170);
    expect(r).toBeLessThan(80);
    expect(g).toBeLessThan(130);
    expect(await probeBandMeanDb(ff.ffmpegPath!, outMp4, 240)).toBeGreaterThan(baseline240 - 4);
    expect(await probeBandMeanDb(ff.ffmpegPath!, outMp4, 620)).toBeGreaterThan(baseline620 - 4);
    expect(await probeBandMeanDb(ff.ffmpegPath!, outMp4, 1050)).toBeLessThan(-55);

    // Edit standalone speech take & offset independently -> 240Hz rain MUST survive alongside new 1490Hz speech!
    reopened.selectTake({ projectId, shotId: shot16.id, takeId: ttsTakeV2, kind: "speech" });
    reopened.updateShot({ projectId, shotId: shot16.id, speechOffsetSec: 0.25 });
    const editedSpeechMp4 = path.join(base, "edited_standalone_speech.mp4");
    const expEdited = await exportEpisodeToMp4({ workspace: reopened.openProject(projectId), projectDir: wsAfterV2.dirPath, episodeId, outputPath: editedSpeechMp4, exportMode: "preview", runQc: false });
    expect(expEdited.ok, expEdited.message).toBe(true);
    expect(await probeBandMeanDb(ff.ffmpegPath!, editedSpeechMp4, 240)).toBeGreaterThan(baseline240 - 4);
    expect(await probeBandMeanDb(ff.ffmpegPath!, editedSpeechMp4, 1490)).toBeGreaterThan(-30);
    expect(await probeBandMeanDb(ff.ffmpegPath!, editedSpeechMp4, 1050)).toBeLessThan(-55);

    // Explicit uncheck restores nativeAudioEnabled=true and clears preservedNativeAudio without losing standalone speech
    restoreShotNativeAudioOnVideoSwap({ projects: reopened, projectId, shotId: shot16.id });
    const restoredShot = reopened.openProject(projectId).shots.find((s) => s.id === shot16.id)!;
    expect(restoredShot.nativeAudioEnabled).toBe(true);
    expect(restoredShot.preservedNativeAudio).toBeNull();
    expect(restoredShot.selectedSpeechTakeId).toBe(ttsTakeV2);

    reopened.closeAll();
  }, 120_000);

  it("Test 1b (muted guard & cache key coverage): never re-enables originally muted native audio and invalidates segment cache on all preservedNativeAudio params", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const base = mkdtempSync(path.join(tmpdir(), "aivora-pres-muted-cache-"));
    tempDirs.push(base);

    const baseKeyInput: SegmentCacheKeyInput = {
      sourceSha256: "src", trimInSec: 0, trimOutSec: 2.4, effectiveDurationSec: 2.4,
      aspectRatio: "16:9", fps: "30", cameraMove: "固定", speechSha256: "sp", audioContract: "env_plus_tts",
      preservedNativeAudio: { mediaSha256: "sha_a", trimInSec: 0, trimOutSec: 2.4, offsetSec: 0, playbackRate: 1, gainDb: 0 },
      subtitleText: "", subtitleStyle: "seg-v3",
    };
    const kBase = computeSegmentCacheKey(baseKeyInput);
    const withClip = { ...baseKeyInput, useClipAudio: true };
    const withoutClip = { ...baseKeyInput, useClipAudio: false };
    expect(computeSegmentCacheKey(withClip)).not.toBe(computeSegmentCacheKey(withoutClip));
    expect(computeSegmentCacheKey({ ...baseKeyInput, preservedNativeAudio: { ...baseKeyInput.preservedNativeAudio!, mediaSha256: "sha_b" } })).not.toBe(kBase);
    expect(computeSegmentCacheKey({ ...baseKeyInput, preservedNativeAudio: { ...baseKeyInput.preservedNativeAudio!, trimInSec: 0.2 } })).not.toBe(kBase);
    expect(computeSegmentCacheKey({ ...baseKeyInput, preservedNativeAudio: { ...baseKeyInput.preservedNativeAudio!, trimOutSec: 2.1 } })).not.toBe(kBase);
    expect(computeSegmentCacheKey({ ...baseKeyInput, preservedNativeAudio: { ...baseKeyInput.preservedNativeAudio!, offsetSec: 0.3 } })).not.toBe(kBase);
    expect(computeSegmentCacheKey({ ...baseKeyInput, preservedNativeAudio: { ...baseKeyInput.preservedNativeAudio!, playbackRate: 1.2 } })).not.toBe(kBase);
    expect(computeSegmentCacheKey({ ...baseKeyInput, preservedNativeAudio: { ...baseKeyInput.preservedNativeAudio!, gainDb: -4 } })).not.toBe(kBase);

    const projects = new ProjectStore(path.join(base, "ws"));
    openProjects.push(projects);
    const created = projects.createProject({ name: "静音不重开守卫", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const episodeId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;
    const prevShot = created.shots[0]!;
    const mutedShot = projects.createShot({ projectId, episodeId, sceneId });

    const s15Mp4 = path.join(base, "s15.mp4");
    const v1RainMp4 = path.join(base, "v1_240hz.mp4");
    const v2NoiseMp4 = path.join(base, "v2_1050hz.mp4");
    const spM4a = path.join(base, "sp_620hz.m4a");
    await Promise.all([
      makeToneMp4(ff.ffmpegPath!, s15Mp4, "0xcc2222", null, 2.0),
      makeToneMp4(ff.ffmpegPath!, v1RainMp4, "0x11aa33", 240, 2.4),
      makeToneMp4(ff.ffmpegPath!, v2NoiseMp4, "0x1155ee", 1050, 2.4),
      makeToneAudioM4a(ff.ffmpegPath!, spM4a, 620, 2.2),
    ]);
    projects.updateShot({ projectId, shotId: prevShot.id, durationSec: 2.0 });
    projects.updateShot({
      projectId, shotId: mutedShot.id, durationSec: 2.4,
      speaker: "沈叔", speakerStatus: "confirmed", dialogue: "路上小心。", subtitle: "路上小心。", nativeAudioEnabled: false,
    });
    projects.importShotTakeFromPath({ projectId, shotId: prevShot.id, kind: "video", sourceFilePath: s15Mp4, durationSec: 2.0 });
    projects.importShotTakeFromPath({ projectId, shotId: mutedShot.id, kind: "video", sourceFilePath: v1RainMp4, durationSec: 2.4 });
    projects.importShotTakeFromPath({ projectId, shotId: mutedShot.id, kind: "speech", sourceFilePath: spM4a, durationSec: 2.2 });

    const impMuted = await importSeamContinuationCandidate(
      { projects },
      { projectId, episodeId, prevShotId: prevShot.id, nextShotId: mutedShot.id, strategy: "new_angle", placement: "replace_next", handoffTarget: "flow_ingredients", sourceFilePath: v2NoiseMp4 },
    );
    const adoptedMuted = await adoptSeamContinuationCandidate(
      { projects },
      { projectId, episodeId, nextShotId: mutedShot.id, candidateId: impMuted.candidate!.id, keepOriginalAudio: true },
    );
    expect(adoptedMuted.ok, adoptedMuted.message).toBe(true);
    const mutedAfter = projects.openProject(projectId).shots.find((s) => s.id === mutedShot.id)!;
    expect(mutedAfter.nativeAudioEnabled).toBe(false);
    expect(mutedAfter.preservedNativeAudio).toBeNull();

    const mutedExpMp4 = path.join(base, "muted_stays_muted.mp4");
    expect((await exportEpisodeToMp4({ workspace: projects.openProject(projectId), projectDir: projects.openProject(projectId).dirPath, episodeId, outputPath: mutedExpMp4, exportMode: "preview", runQc: false })).ok).toBe(true);
    const muted240 = await probeBandMeanDb(ff.ffmpegPath!, mutedExpMp4, 240, 2.2, 1.5);
    const muted620 = await probeBandMeanDb(ff.ffmpegPath!, mutedExpMp4, 620, 2.2, 1.5);
    const muted1050 = await probeBandMeanDb(ff.ffmpegPath!, mutedExpMp4, 1050, 2.2, 1.5);
    expect(muted620).toBeGreaterThan(-30);
    expect(muted240).toBeLessThan(-46);
    expect(muted620 - muted240).toBeGreaterThan(30);
    expect(muted1050).toBeLessThan(-46);
    expect(muted620 - muted1050).toBeGreaterThan(30);

    projects.closeAll();
  }, 120_000);

  it("Test 2 (dialogue added after ambient rain swap): keeps rain audio independently, flags missing voiceover across SQLite reopen, queues batch speech, and preserves rain alongside new TTS", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);
    const base = mkdtempSync(path.join(tmpdir(), "aivora-ambient-rain-"));
    tempDirs.push(base);

    const wsRoot = path.join(base, "ws");
    const projects = new ProjectStore(wsRoot);
    openProjects.push(projects);
    const globalConfig = new GlobalConfigStore(path.join(base, "app"), mockVault);
    openConfigs.push(globalConfig);
    const prov = globalConfig.saveProvider({
      name: "Test TTS", protocol: "openai-tts", baseUrl: "https://api.example.com/v1", models: ["gpt-4o-mini-tts"], apiKey: "k_test", enabled: true,
    });
    expect(globalConfig.saveProviderModelsIfUnchanged(globalConfig.getProviderCredentials(prov.id, "catalog")!, prov.models)).toBe(true);
    globalConfig.updateRouting({ script: null, image: null, video: null, tts: { source: "provider", sourceId: prov.id, modelId: "gpt-4o-mini-tts" } });

    const created = projects.createProject({ name: "无对白保雨声后补台词", aspectRatio: "16:9" });
    const projectId = created.project.id;
    const episodeId = created.episodes[0]!.id;
    const sceneId = created.scenes[0]!.id;
    const shenshu = projects.createAsset({ projectId, kind: "character", name: "沈叔" });
    const shot15 = created.shots[0]!;
    const shot16 = projects.createShot({ projectId, episodeId, sceneId });

    const s15Mp4 = path.join(base, "s15.mp4");
    const s16V1RainMp4 = path.join(base, "s16_v1_rain_240hz.mp4");
    const s16V2SilentMp4 = path.join(base, "s16_v2_silent_blue.mp4");
    const ttsNewM4a = path.join(base, "tts_new_880hz.m4a");
    await Promise.all([
      makeToneMp4(ff.ffmpegPath!, s15Mp4, "0xcc2222", null, 2.0),
      makeToneMp4(ff.ffmpegPath!, s16V1RainMp4, "0x11aa33", 240, 2.4),
      makeToneMp4(ff.ffmpegPath!, s16V2SilentMp4, "0x1155ee", null, 2.4),
      makeToneAudioM4a(ff.ffmpegPath!, ttsNewM4a, 880, 1.8),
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

    // Phase A: while dialogue === "", preserved ambient rain has state="none" / "已保留环境声", speechCount === 0, and exports 240Hz rain
    const wsAmbient = projects.openProject(projectId);
    const shotAmbient = wsAmbient.shots.find((s) => s.id === shot16.id)!;
    expect(shotAmbient.selectedSpeechTakeId).toBeNull();
    expect(shotAmbient.preservedNativeAudio?.capturedDialogue).toBe("");
    expect(evaluateShotSpeechStatus(shotAmbient, wsAmbient.takes, wsAmbient.assets)).toEqual({ state: "none", label: "已保留环境声" });
    expect(evaluateEpisodeExportReadiness(wsAmbient, episodeId).speechCount).toBe(0);
    expect(evaluateEpisodeExportReadiness(wsAmbient, episodeId).canFormalExport).toBe(true);

    const ambientMp4 = path.join(base, "ambient_rain_export.mp4");
    const expAmb = await exportEpisodeToMp4({ workspace: wsAmbient, projectDir: wsAmbient.dirPath, episodeId, outputPath: ambientMp4, exportMode: "preview" });
    expect(expAmb.ok, expAmb.message).toBe(true);
    expect(await probeBandMeanDb(ff.ffmpegPath!, ambientMp4, 240)).toBeGreaterThan(-34);

    // Phase B: add "谢谢。", confirm speaker, close & reopen ProjectStore -> MUST report missing voiceover while keeping rain!
    projects.updateShot({
      projectId, shotId: shot16.id,
      dialogue: "谢谢。", subtitle: "谢谢。", speaker: "沈叔", speakerAssetId: shenshu.id, speakerStatus: "confirmed",
    });
    projects.closeAll();

    const reopened = new ProjectStore(wsRoot);
    openProjects.push(reopened);
    const wsWithLine = reopened.openProject(projectId);
    const shotWithLine = wsWithLine.shots.find((s) => s.id === shot16.id)!;
    expect(shotWithLine.preservedNativeAudio?.capturedDialogue).toBe("");
    expect(evaluateShotSpeechStatus(shotWithLine, wsWithLine.takes, wsWithLine.assets)).toEqual({ state: "missing", label: "缺配音" });
    expect(resolveEffectiveSpeechTake(shotWithLine, wsWithLine.takes, wsWithLine.assets).take).toBeNull();
    expect(await detectShotLocalSpeechWindows(reopened, projectId, shot16.id)).toBeUndefined();

    const readinessBlocked = evaluateEpisodeExportReadiness(wsWithLine, episodeId);
    expect(readinessBlocked.speechCount).toBe(0);
    expect(readinessBlocked.canFormalExport).toBe(false);
    expect(readinessBlocked.formalBlockingIssues.some((iss) => iss.shotId === shot16.id && iss.reason === "有对白未配音")).toBe(true);

    const qcWithLine = runEpisodeContentAndSubtitleQc({ workspace: wsWithLine, episodeId });
    expect(qcWithLine.issues.some((iss) => iss.shotId === shot16.id && iss.message.includes("缺配音"))).toBe(true);

    const queue = new GenerationJobQueue(reopened, globalConfig, new OAuthManager(globalConfig, async () => undefined), async () => new Response(new Uint8Array()));
    const scheduler = new BatchJobScheduler(reopened, queue);
    expect(scheduler.prepareBatchPlan({ projectId, episodeId, mode: "speech" }).plans.some((p) => p.shotId === shot16.id)).toBe(true);

    // Phase C: AI generates first real speech take -> auto-adopts cleanly while keeping preserved rain intact!
    const stagedTts = stageContentAddressedAsset({
      projectDir: wsWithLine.dirPath,
      sourceFilePath: ttsNewM4a,
      allowedExts: new Set([".m4a"]),
      prefix: "tts_",
    });
    const recorded = recordSuccessfulTakeInDb(reopened, {
      projectId, shotId: shot16.id, kind: "speech",
      media: { mediaPath: stagedTts.mediaPath, mediaSha256: stagedTts.mediaSha256 },
      promptSnapshot: "[voice:alloy] 谢谢。", providerInfo: "OpenAI TTS", durationSec: 1.8,
    });
    const wsAfterTts = reopened.openProject(projectId);
    const shotAfterTts = wsAfterTts.shots.find((s) => s.id === shot16.id)!;
    expect(shotAfterTts.selectedSpeechTakeId).toBe(recorded.takeId);
    expect(shotAfterTts.preservedNativeAudio).toBeTruthy();
    expect(evaluateShotSpeechStatus(shotAfterTts, wsAfterTts.takes, wsAfterTts.assets)).toEqual({ state: "ready", label: "已配音" });

    const finalMp4 = path.join(base, "rain_plus_new_tts.mp4");
    expect((await exportEpisodeToMp4({ workspace: wsAfterTts, projectDir: wsAfterTts.dirPath, episodeId, outputPath: finalMp4, exportMode: "preview" })).ok).toBe(true);
    expect(await probeBandMeanDb(ff.ffmpegPath!, finalMp4, 240)).toBeGreaterThan(-38);
    expect(await probeBandMeanDb(ff.ffmpegPath!, finalMp4, 880)).toBeGreaterThan(-30);

    // Verify 2nd visual swap on an already-preserved shot keeps preservedNativeAudio untouched
    const v3Take = reopened.importShotTakeFromPath({ projectId, shotId: shot16.id, kind: "video", sourceFilePath: s16V2SilentMp4, durationSec: 2.4, preserveExistingSelection: true })
      .takes.filter((t) => t.shotId === shot16.id && t.kind === "video").at(-1)!;
    const swap2 = await preserveShotOriginalAudioBeforeVideoSwap({ projects: reopened, projectId, shotId: shot16.id, incomingVideoTakeId: v3Take.id });
    expect(swap2.mode).toBe("kept_preserved_audio");
    expect(swap2.preservedNativeAudio?.mediaPath).toBe(shotAfterTts.preservedNativeAudio?.mediaPath);

    reopened.closeAll();

  }, 120_000);
});
