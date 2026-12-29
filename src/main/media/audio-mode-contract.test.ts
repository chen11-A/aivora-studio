import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { evaluateEpisodeExportReadiness } from "../../shared/media-selection";
import { buildSpeechSnapshot } from "../../shared/speech-selection";
import { ProjectStore } from "../storage/project-store";
import { runEpisodeContentAndSubtitleQc } from "./content-qc";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { BASE_FFMPEG } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function probeBandMeanDb(ffmpegPath: string, filePath: string, centerHz: number): Promise<number> {
  const { stderr } = await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-i",
    filePath,
    "-af",
    `bandpass=f=${centerHz}:width_type=h:w=30,bandpass=f=${centerHz}:width_type=h:w=30,astats=metadata=1:reset=0`,
    "-f",
    "null",
    "-",
  ]);
  const matches = [...stderr.matchAll(/RMS level dB:\s*(-?\d+(?:\.\d+)?|-inf)/g)];
  const last = matches.at(-1)?.[1];
  if (!last || last === "-inf") return -120;
  return Number(last);
}

describe("M1: Explicit ShotAudioMode contract & anti-dual-voice-bleed export", () => {
  it("does not time native dialogue from an unused speech take and invalidates sign-off when mode changes", async () => {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath || !ff.ffprobePath) throw new Error("FFmpeg and FFprobe required");
    const base = mkdtempSync(path.join(tmpdir(), "aivora-native-timing-"));
    tempDirs.push(base);
    const store = new ProjectStore(path.join(base, "ws"));
    try {
      const initial = store.createProject({ name: "原声时长", aspectRatio: "16:9" });
      const projectId = initial.project.id;
      const episodeId = initial.episodes[0]!.id;
      const shotId = initial.shots[0]!.id;
      const speech = path.join(base, "speech.wav");
      await runMediaBinary(ff.ffmpegPath, [...BASE_FFMPEG, "-f", "lavfi", "-i", "sine=frequency=880:duration=3", speech]);
      store.updateShot({ projectId, shotId, durationSec: 1.5, dialogue: "你好", audioMode: "native_dialogue" });
      store.importShotTakeFromPath({ projectId, shotId, kind: "speech", sourceFilePath: speech, durationSec: 3 });
      const native = store.openProject(projectId);
      const plan = await buildFinalizedEpisodeTimelinePlan({ workspace: native, projectDir: native.dirPath, episodeId, ffprobePath: ff.ffprobePath });
      expect(plan.shots[0]!.renderDurationSec).toBe(1.5);
      const digest = computeEpisodeExportSnapshotDigest(native, episodeId);
      store.updateShot({ projectId, shotId, audioMode: "auto" });
      expect(computeEpisodeExportSnapshotDigest(store.openProject(projectId), episodeId)).not.toBe(digest);
    } finally { store.closeAll(); }
  }, 60_000);

  it("blocks formal native dialogue when the selected video has no audio, even if a speech take exists", async () => {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath) throw new Error("FFmpeg required");
    const base = mkdtempSync(path.join(tmpdir(), "aivora-native-silent-"));
    tempDirs.push(base);
    const store = new ProjectStore(path.join(base, "ws"));
    try {
      const initial = store.createProject({ name: "无声原片", aspectRatio: "16:9" });
      const projectId = initial.project.id, episodeId = initial.episodes[0]!.id, shotId = initial.shots[0]!.id;
      const video = path.join(base, "silent.mp4"), speech = path.join(base, "speech.wav");
      await runMediaBinary(ff.ffmpegPath, [...BASE_FFMPEG, "-f", "lavfi", "-i", "color=s=320x180:r=30:d=1.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", video]);
      await runMediaBinary(ff.ffmpegPath, [...BASE_FFMPEG, "-f", "lavfi", "-i", "sine=frequency=880:duration=1", speech]);
      store.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: video, durationSec: 1.5 });
      store.updateShot({ projectId, shotId, durationSec: 1.5, trimInSec: 0, trimOutSec: 1.5, dialogue: "你好", speaker: "甲", speakerStatus: "confirmed", audioMode: "native_dialogue" });
      store.importShotTakeFromPath({ projectId, shotId, kind: "speech", sourceFilePath: speech, durationSec: 1 });
      const workspace = store.openProject(projectId);
      const result = await exportEpisodeToMp4({ workspace, projectDir: workspace.dirPath, episodeId, outputPath: path.join(base, "formal.mp4"), exportMode: "formal", humanSignedOff: true });
      expect(result.ok).toBe(false);
      expect(result.message).toContain("原声");
      const silentTrack = path.join(base, "silent-track.mp4");
      await runMediaBinary(ff.ffmpegPath, [...BASE_FFMPEG, "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=1.5", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "1.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", silentTrack]);
      store.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: silentTrack, durationSec: 1.5 });
      const silentWorkspace = store.openProject(projectId);
      const silentResult = await exportEpisodeToMp4({ workspace: silentWorkspace, projectDir: silentWorkspace.dirPath, episodeId, outputPath: path.join(base, "silent-formal.mp4"), exportMode: "formal", humanSignedOff: true });
      expect(silentResult.ok).toBe(false);
      expect(silentResult.message).toContain("原声");
      store.updateShot({ projectId, shotId, audioMode: "tts_dub", selectedSpeechTakeId: null });
      const missingDub = store.openProject(projectId);
      const dubResult = await exportEpisodeToMp4({ workspace: missingDub, projectDir: missingDub.dirPath, episodeId, outputPath: path.join(base, "missing-dub.mp4"), exportMode: "formal", humanSignedOff: true });
      expect(dubResult.ok).toBe(false);
      expect(dubResult.message).toContain("配音");
      store.updateShot({ projectId, shotId, audioMode: "auto" });
      const autoSilent = store.openProject(projectId);
      const autoSilentResult = await exportEpisodeToMp4({ workspace: autoSilent, projectDir: autoSilent.dirPath, episodeId, outputPath: path.join(base, "auto-silent.mp4"), exportMode: "formal", humanSignedOff: true });
      expect(autoSilentResult.ok).toBe(false);
      expect(autoSilentResult.message).toContain("原声");
      store.updateShot({ projectId, shotId, audioMode: "tts_dub" });
      const silentSpeech = path.join(base, "silent-speech.wav");
      await runMediaBinary(ff.ffmpegPath, [...BASE_FFMPEG, "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "1", silentSpeech]);
      store.importShotTakeFromPath({ projectId, shotId, kind: "speech", sourceFilePath: silentSpeech, durationSec: 1 });
      const silentDub = store.openProject(projectId);
      const silentDubResult = await exportEpisodeToMp4({ workspace: silentDub, projectDir: silentDub.dirPath, episodeId, outputPath: path.join(base, "silent-dub.mp4"), exportMode: "formal", humanSignedOff: true });
      expect(silentDubResult.ok).toBe(false);
      expect(silentDubResult.message).toContain("配音");
    } finally { store.closeAll(); }
  }, 60_000);
  it("completely mutes raw video AI speech under TTS in default auto/tts_dub mode while allowing native_dialogue formal readiness", async () => {
    const ff = await probeFfmpegStatus();
    if (!ff.available || !ff.ffmpegPath) return;
    const base = mkdtempSync(path.join(tmpdir(), "aivora-m1-audio-"));
    tempDirs.push(base);

    const store = new ProjectStore(path.join(base, "ws"));
    const ws0 = store.createProject({ name: "M1声画契约", aspectRatio: "16:9" });
    const pid = ws0.project.id;
    const epId = ws0.episodes[0]!.id;
    const shotId = ws0.shots[0]!.id;
    const actor = store.createAsset({ projectId: pid, kind: "character", name: "林晚", voiceId: "alloy" });

    // Raw video carries loud 240Hz "AI mouth gibberish"; TTS carries clean 880Hz voiceover
    const rawVid = path.join(base, "raw_240.mp4");
    const cleanTts = path.join(base, "tts_880.wav");
    await runMediaBinary(ff.ffmpegPath, [
      ...BASE_FFMPEG,
      "-f", "lavfi", "-i", "color=c=0x223344:s=320x180:r=30:d=2",
      "-f", "lavfi", "-i", "sine=frequency=240:duration=2:sample_rate=48000",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", rawVid,
    ]);
    await runMediaBinary(ff.ffmpegPath, [
      ...BASE_FFMPEG,
      "-f", "lavfi", "-i", "sine=frequency=880:duration=3:sample_rate=48000",
      cleanTts,
    ]);

    store.importShotTakeFromPath({ projectId: pid, shotId, kind: "video", sourceFilePath: rawVid, durationSec: 2 });
    store.updateShot({
      projectId: pid,
      shotId,
      durationSec: 2,
      dialogue: "快上船！",
      subtitle: "快上船！",
      speaker: "林晚",
      speakerAssetId: actor.id,
      speakerStatus: "confirmed",
      audioMode: "native_dialogue",
    });

    // 1. native_dialogue with non-muted video take passes formal export readiness & content QC WITHOUT a separate TTS take!
    const wsNative = store.openProject(pid);
    const readinessNative = evaluateEpisodeExportReadiness(wsNative, epId);
    expect(readinessNative.formalBlockingIssues.some((i) => i.reason === "有对白未配音")).toBe(false);
    expect(readinessNative.speechCount).toBe(1);
    const qcNative = runEpisodeContentAndSubtitleQc({ workspace: wsNative, episodeId: epId });
    expect(qcNative.issues.some((i) => i.message.includes("缺配音"))).toBe(false);

    // 2. Switch back to default "auto" and attach clean 880Hz TTS -> raw 240Hz video audio MUST be muted (no -10dB bleed)!
    store.updateShot({ projectId: pid, shotId, audioMode: "auto" });
    store.importShotTakeFromPath({ projectId: pid, shotId, kind: "speech", sourceFilePath: cleanTts, durationSec: 3 });
    store.withProjectDb(pid, (db) => {
      db.run(`UPDATE takes SET prompt_snapshot = ? WHERE shot_id = ? AND kind = 'speech'`, buildSpeechSnapshot("快上船！", "alloy"), shotId);
    });

    const outAuto = path.join(base, "out_auto.mp4");
    const wsAuto = store.openProject(pid);
    const expAuto = await exportEpisodeToMp4({
      workspace: wsAuto,
      projectDir: wsAuto.dirPath,
      episodeId: epId,
      outputPath: outAuto,
      exportMode: "preview",
    });
    expect(expAuto.ok, expAuto.message).toBe(true);
    expect(await probeBandMeanDb(ff.ffmpegPath, outAuto, 880)).toBeGreaterThan(-30);
    expect(await probeBandMeanDb(ff.ffmpegPath, outAuto, 240)).toBeLessThan(-55);

    // 3. Explicit "ambient_plus_vo" mixes -10dB environmental bed underneath TTS
    store.updateShot({ projectId: pid, shotId, audioMode: "ambient_plus_vo" });
    const outAmb = path.join(base, "out_amb.mp4");
    const wsAmb = store.openProject(pid);
    const expAmb = await exportEpisodeToMp4({
      workspace: wsAmb,
      projectDir: wsAmb.dirPath,
      episodeId: epId,
      outputPath: outAmb,
      exportMode: "preview",
    });
    expect(expAmb.ok, expAmb.message).toBe(true);
    expect(await probeBandMeanDb(ff.ffmpegPath, outAmb, 880)).toBeGreaterThan(-30);
    expect(await probeBandMeanDb(ff.ffmpegPath, outAmb, 240)).toBeGreaterThan(-40);

    // Native mode must ignore the longer, inactive TTS take in the rendered media too.
    store.updateShot({ projectId: pid, shotId, audioMode: "native_dialogue" });
    store.withProjectDb(pid, (db) => db.run(`UPDATE takes SET prompt_snapshot = ? WHERE shot_id = ? AND kind = 'speech'`, buildSpeechSnapshot("已过期配音", "alloy"), shotId));
    const wsNativeWithTts = store.openProject(pid);
    expect(runEpisodeContentAndSubtitleQc({ workspace: wsNativeWithTts, episodeId: epId }).issues.some((issue) => issue.category === "stale_speech")).toBe(false);
    const outNative = path.join(base, "out_native.mp4");
    const nativeResult = await exportEpisodeToMp4({ workspace: wsNativeWithTts, projectDir: wsNativeWithTts.dirPath, episodeId: epId, outputPath: outNative, exportMode: "preview" });
    expect(nativeResult.ok, nativeResult.message).toBe(true);
    const probe = await runMediaBinary(ff.ffprobePath!, ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", outNative]);
    expect(Number(probe.stdout.trim())).toBeLessThan(2.1);
    expect(await probeBandMeanDb(ff.ffmpegPath, outNative, 240)).toBeGreaterThan(-30);
    expect(await probeBandMeanDb(ff.ffmpegPath, outNative, 880)).toBeLessThan(-55);

    store.closeAll();
  }, 60_000);
});
