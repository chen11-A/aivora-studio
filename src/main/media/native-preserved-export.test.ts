import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import type { ProjectWorkspace } from "../../shared/types/domain";
import { ProjectStore } from "../storage/project-store";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { BASE_FFMPEG } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { preserveShotOriginalAudioBeforeVideoSwap } from "./preserve-original-audio";
import { selectVideoPreservingAudio } from "./select-video-preserving-audio";

// Keep real SQLite locks inside this fixture, away from the desktop account's lock directory.
vi.mock("../storage/project-write-lock", async (importOriginal) => {
  const locks = await importOriginal<typeof import("../storage/project-write-lock")>();
  return {
    ...locks,
    acquireProjectWriteLock: (dir: string) => locks.acquireProjectWriteLock(dir, path.join(dir, ".lock-test")),
  };
});

const root = mkdtempSync(path.join(tmpdir(), "aivora-native-mp4-"));
const dialogue = "我在这里。";
let ffmpeg: string;
let afterSwap: ProjectWorkspace;
beforeAll(async () => {
  const tools = await probeFfmpegStatus();
  if (!tools.available || !tools.ffmpegPath || !tools.ffprobePath) throw new Error("需要 FFmpeg 和 FFprobe");
  ffmpeg = tools.ffmpegPath;
  const projects = new ProjectStore(path.join(root, "work"));
  try {
    const initial = projects.createProject({ name: "原声换画验收", aspectRatio: "16:9" });
    const projectId = initial.project.id, shotId = initial.shots[0]!.id;
    const actor = projects.createAsset({ projectId, name: "小晚", kind: "character", voiceId: "alloy" });
    projects.updateShot({
      projectId, shotId, durationSec: 2, trimInSec: 0, trimOutSec: 2, dialogue, subtitle: dialogue,
      speaker: actor.name, speakerAssetId: actor.id, speakerStatus: "confirmed", audioMode: "native_dialogue",
    });
    for (const hz of [240, 440]) {
      const file = path.join(root, hz + ".mp4");
      await runMediaBinary(ffmpeg, [
        ...BASE_FFMPEG, "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2",
        "-f", "lavfi", "-i", "sine=frequency=" + hz + ":sample_rate=48000:duration=2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", file,
      ]);
      projects.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath: file, durationSec: 2 });
    }
    const dub = path.join(root, "880.wav");
    await runMediaBinary(ffmpeg, [...BASE_FFMPEG, "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=3", dub]);
    projects.importShotTakeFromPath({ projectId, shotId, kind: "speech", sourceFilePath: dub, durationSec: 3 });
    // Exercise the stored dialogue and actor binding produced by the real import.
    const ws = projects.openProject(projectId);
    const replacement = ws.shots[0]!.selectedVideoTakeId!;
    const original = ws.takes.find((t) => t.kind === "video" && t.id !== replacement)!;
    projects.selectTake({ projectId, shotId, kind: "video", takeId: original.id });
    await selectVideoPreservingAudio(projects, { projectId, shotId, takeId: replacement });
    projects.closeAll();
    afterSwap = projects.openProject(projectId);
    const shot = afterSwap.shots[0]!;
    expect(shot.preservedNativeAudio?.sourceTakeId).toBe(original.id);
    expect(shot.selectedVideoTakeId).toBe(replacement);
    const speech = resolveEffectiveSpeechTake(shot, afterSwap.takes, afterSwap.assets);
    expect(speech.rawSelectedTake?.durationSec).toBe(3);
    expect(speech.rawSelectedTake?.id).toBe(shot.selectedSpeechTakeId);
    expect(speech.take).toBeNull();
    expect(resolveEffectiveSpeechTake({ ...shot, audioMode: "tts_dub" }, afterSwap.takes, afterSwap.assets).take?.id)
      .toBe(shot.selectedSpeechTakeId);
    const retained = await preserveShotOriginalAudioBeforeVideoSwap({ projects, projectId, shotId });
    expect(retained.mode).toBe("kept_preserved_audio");
    expect(retained.speechTakeId).toBeNull();
  } finally {
    projects.closeAll();
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function level(file: string, hz: number) {
  const band = "bandpass=f=" + hz + ":width_type=h:w=30";
  const { stderr } = await runMediaBinary(ffmpeg, [
    ...BASE_FFMPEG, "-i", file, "-map", "0:a:0", "-af", [band, band, "volumedetect"].join(","), "-f", "null", "-",
  ]);
  const mean = /mean_volume:\s*(-?\d+(?:\.\d+)?|-inf)\s*dB/.exec(stderr)?.[1];
  if (mean === undefined) throw new Error("未测得成片电平");
  return mean === "-inf" ? -Infinity : Number(mean);
}

it("keeps dialogue ownership when a native shot still has a selected dub across a video swap and reopen", () => {
  expect(afterSwap.shots[0]!.preservedNativeAudio?.capturedDialogue).toBe(dialogue);
});

it.each(["formal", "preview"] as const)("uses only the locked original in %s MP4 even with a valid longer dub", async (exportMode) => {
  const workspace = structuredClone(afterSwap);
  const shot = workspace.shots[0]!;
  const outputPath = path.join(root, exportMode + ".mp4");
  const result = await exportEpisodeToMp4({
    workspace, projectDir: workspace.dirPath, episodeId: shot.episodeId, outputPath,
    exportMode, humanSignedOff: true, encoderPreference: "cpu_only",
  });
  expect(result.ok, result.message).toBe(true);
  expect(await level(outputPath, 240)).toBeGreaterThan(-35);
  expect(await level(outputPath, 440)).toBeLessThan(-55);
  expect(await level(outputPath, 880)).toBeLessThan(-55);
});

it("will not substitute a dub if the locked native recording belongs to different words", async () => {
  const workspace = structuredClone(afterSwap);
  const shot = workspace.shots[0]!;
  shot.preservedNativeAudio!.capturedDialogue = "另一句话。";
  const result = await exportEpisodeToMp4({
    workspace, projectDir: workspace.dirPath, episodeId: shot.episodeId, outputPath: path.join(root, "wrong.mp4"),
    exportMode: "formal", humanSignedOff: true, encoderPreference: "cpu_only",
  });
  expect(result.ok).toBe(false);
  expect(result.message).toContain("原声");
});

it("switching to explicit dubbing retains the selected voice and mutes both video sources", async () => {
  const workspace = structuredClone(afterSwap);
  const shot = workspace.shots[0]!;
  shot.audioMode = "tts_dub";
  const outputPath = path.join(root, "dub.mp4");
  const result = await exportEpisodeToMp4({
    workspace, projectDir: workspace.dirPath, episodeId: shot.episodeId, outputPath,
    exportMode: "preview", encoderPreference: "cpu_only",
  });
  expect(result.ok, result.message).toBe(true);
  expect(await level(outputPath, 880)).toBeGreaterThan(-35);
  expect(await level(outputPath, 240)).toBeLessThan(-55);
  expect(await level(outputPath, 440)).toBeLessThan(-55);
});
