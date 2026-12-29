import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { ProjectStore } from "../storage/project-store";
import { validateNativeDialogueSources } from "./native-dialogue-gate";
import { buildPreservedNativeAudioFromTake } from "./preserve-original-audio";
import { muxVoiceSwappedAudioLossless } from "./voice-stem-prep";

it("rejects a 1s return on a 5s take, and keeps every frame with only the replacement voice", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "sts-timing-"));
  try {
    const { ffmpegPath: ffmpeg, ffprobePath: ffprobe } = await probeFfmpegStatus();
    if (!ffmpeg || !ffprobe) throw new Error("Missing FFmpeg/FFprobe");
    const videoAbsPath = path.join(root, "source.mp4");
    const swappedAudioAbsPath = path.join(root, "swap.wav");
    const outputVideoAbsPath = path.join(root, "out.mp4");
    const mux = () => muxVoiceSwappedAudioLossless({ videoAbsPath, swappedAudioAbsPath, outputVideoAbsPath });
    await runMediaBinary(ffmpeg, [
      "-y", "-f", "lavfi", "-i", "color=s=160x90:r=24:d=5", "-f", "lavfi", "-i", "sine=f=220:d=5",
      "-c:v", "libx264", "-c:a", "aac", videoAbsPath,
    ]);
    const tone = (duration: number) => runMediaBinary(ffmpeg, [
      "-y", "-f", "lavfi", "-i", "sine=f=880:d=" + duration, swappedAudioAbsPath,
    ]);
    await tone(1);
    expect(await mux()).toMatchObject({ ok: false, message: expect.stringContaining("时长") });
    expect(existsSync(outputVideoAbsPath)).toBe(false);
    await tone(5);
    expect(await mux()).toMatchObject({ ok: true, durationSec: 5 });
    const streams = await runMediaBinary(ffprobe, [
      "-v", "error", "-show_entries", "stream=codec_type,nb_frames", "-of", "json", outputVideoAbsPath,
    ]);
    expect(JSON.parse(streams.stdout).streams).toMatchObject([
      { codec_type: "video", nb_frames: "120" }, { codec_type: "audio" },
    ]);
    const level = async (hz: number) => {
      const band = "bandpass=f=" + hz + ":width_type=h:w=30";
      const { stderr } = await runMediaBinary(ffmpeg, [
        "-i", outputVideoAbsPath, "-af", [band, band, "volumedetect"].join(","), "-f", "null", "-",
      ]);
      return Number(/mean_volume:\s*(-?[\d.]+)/.exec(stderr)?.[1]);
    };
    expect(await level(880)).toBeGreaterThan(-35);
    expect(await level(220)).toBeLessThan(-55);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it("does not accept ambience or a steady bed of noise as dialogue", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "dialogue-noise-"));
  const projects = new ProjectStore(path.join(root, "ws"));
  try {
    const { ffmpegPath, ffprobePath } = await probeFfmpegStatus();
    if (!ffmpegPath || !ffprobePath) throw new Error("Missing FFmpeg/FFprobe");
    const ws = projects.createProject({ name: "纯底噪", aspectRatio: "16:9" });
    const projectId = ws.project.id;
    const shotId = ws.shots[0]!.id;
    const sourceFilePath = path.join(root, "noise.mp4");
    await runMediaBinary(ffmpegPath, [
      "-y", "-f", "lavfi", "-i", "color=s=160x90:r=24:d=2", "-f", "lavfi", "-i", "anoisesrc=color=white:d=2:a=0.1:seed=42",
      "-c:v", "libx264", "-c:a", "aac", sourceFilePath,
    ]);
    projects.importShotTakeFromPath({ projectId, shotId, kind: "video", sourceFilePath, durationSec: 2 });
    projects.updateShot({ projectId, shotId, dialogue: "快走！", durationSec: 2, audioMode: "native_dialogue" });
    const current = projects.openProject(projectId);
    const shot = current.shots[0]!;
    const take = current.takes.find(t => t.kind === "video")!;
    const validate = () => validateNativeDialogueSources({
      shots: [{ shot, take, speechTake: null }], projectDir: ws.dirPath, ffmpegPath, ffprobePath,
    });
    expect(await validate()).toContain("底噪");
    shot.audioMode = "ambient_plus_vo";
    expect(await validate()).toContain("配音");
    const preserve = () => buildPreservedNativeAudioFromTake({ shot, take, projectDir: ws.dirPath, hasActiveSpeechTake: true });
    expect((await preserve())?.capturedDialogue).toBe("");
    shot.audioMode = "auto";
    expect(await preserve()).toBeNull();
    shot.audioMode = "tts_dub";
    expect(await preserve()).toBeNull();
    shot.audioMode = "ambient_plus_vo";
    take.promptSnapshot = "STS 换声: actor";
    expect(await preserve()).toBeNull();
    shot.dialogue = "";
    expect(await validate()).toBeNull();
  } finally {
    projects.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
