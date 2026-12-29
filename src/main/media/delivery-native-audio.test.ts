import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ProjectWorkspaceSchema } from "../../shared/types/domain";
import { resolveEffectiveSpeechTake } from "../../shared/speech-selection";
import { sha256FileSyncChunked } from "../storage/cas-file";
import { BASE_FFMPEG, renderShotSegment } from "./export-segment";
import { checkJianyingAudio } from "./jianying-audio";
import { buildFinalizedEpisodeTimelinePlan } from "./episode-timeline-plan";
import { probeFfmpegStatus, runMediaBinary, runMediaBinaryBuffer } from "./ffmpeg-locator";
import { exportStandardFinishingPack } from "./finishing-pack";
import { exportJianyingDraftBundle } from "./jianying-exporter";

const root = mkdtempSync(path.join(tmpdir(), "aivora-delivery-audio-"));
const episodeId = "episode";
const shotId = "shot";
const dialogue = "我在这里。";
let ffmpeg: string;
let ffprobe: string;

beforeAll(async () => {
  const tools = await probeFfmpegStatus();
  if (!tools.available || !tools.ffmpegPath || !tools.ffprobePath) throw new Error("需要 FFmpeg 和 FFprobe");
  ffmpeg = tools.ffmpegPath;
  ffprobe = tools.ffprobePath;
  mkdirSync(path.join(root, "assets"));
  await runMediaBinary(ffmpeg, [
    ...BASE_FFMPEG, "-f", "lavfi", "-i", "color=c=gray:s=320x180:r=30:d=2",
    "-f", "lavfi", "-i", "sine=frequency=240:sample_rate=48000:duration=2",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path.join(root, "assets/native.mp4"),
  ]);
  await runMediaBinary(ffmpeg, [
    ...BASE_FFMPEG, "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=3",
    path.join(root, "assets/dub.wav"),
  ]);
  await runMediaBinary(ffmpeg, [
    ...BASE_FFMPEG, "-i", path.join(root, "assets/native.mp4"),
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2",
    "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", path.join(root, "assets/replacement.mp4"),
  ]);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixture(audioMode: "native_dialogue" | "tts_dub" | "ambient_plus_vo" | "auto") {
  const now = new Date().toISOString();
  const workspace = ProjectWorkspaceSchema.parse({
    project: { id: "work", name: "声音切换", createdAt: now, updatedAt: now },
    dirPath: root,
    episodes: [{ id: episodeId, projectId: "work", title: "场景", orderIndex: 1, scriptText: dialogue, updatedAt: now }],
    assets: [], scenes: [{ id: "scene", episodeId, orderIndex: 1, title: "原声" }], jobs: [],
    shots: [{
      id: shotId, sceneId: "scene", episodeId, orderIndex: 1, title: "对白", updatedAt: now,
      audioMode, durationSec: 2, trimInSec: 0.25, trimOutSec: 1.75, dialogue,
      selectedVideoTakeId: "v", selectedSpeechTakeId: "s",
    }],
    takes: [
      { id: "v", shotId, kind: "video", versionNumber: 1, createdAt: now, durationSec: 2, mediaPath: "assets/native.mp4", mediaSha256: sha256FileSyncChunked(path.join(root, "assets/native.mp4")), isSelected: true, hasAudio: true },
      { id: "s", shotId, kind: "speech", versionNumber: 1, createdAt: now, durationSec: 3, mediaPath: "assets/dub.wav", mediaSha256: sha256FileSyncChunked(path.join(root, "assets/dub.wav")), isSelected: true },
    ],
  });
  // The selected dub is valid, not stale. Only the author's mode switch should suppress it.
  const speech = resolveEffectiveSpeechTake(workspace.shots[0]!, workspace.takes, workspace.assets);
  expect(speech.rawSelectedTake?.id).toBe("s");
  expect(speech.take?.id ?? null).toBe(audioMode === "native_dialogue" ? null : "s");
  return workspace;
}

async function bandDb(file: string, hz: number) {
  const band = "bandpass=f=" + hz + ":width_type=h:w=30";
  // Measure the decoded samples, independently of FFmpeg's localized stderr summary.
  const { stdout, stderr } = await runMediaBinaryBuffer(ffmpeg, [
    ...BASE_FFMPEG, "-v", "error", "-i", file, "-map", "0:a:0", "-af", [band, band].join(","),
    "-c:a", "pcm_s16le", "-ac", "2", "-ar", "48000", "-f", "s16le", "pipe:1",
  ]);
  if (stdout.length < 48_000 * 2 * 2 || stdout.length % 4)
    throw new Error(path.basename(file) + " " + hz + "Hz 解码不足一秒，PCM字节 " + stdout.length + " " + stderr.slice(-400));
  let power = 0;
  for (let i = 0; i < stdout.length; i += 2) power += (stdout.readInt16LE(i) / 32768) ** 2;
  return 10 * Math.log10(power / (stdout.length / 2));
}

it.each(["native_dialogue", "tts_dub"] as const)("Jianying exports only the active voice in %s", (mode) => {
  const result = exportJianyingDraftBundle({ workspace: fixture(mode), episodeId, outputDir: path.join(root, mode, "draft") });
  const draft = JSON.parse(readFileSync(result.draftContentPath, "utf8")) as {
    tracks: Array<{ id: string; segments: Array<{ volume: number }> }>;
    materials: { audios: Array<{ path: string }> };
  };
  const video = draft.tracks.find((track) => track.id === "trk_video")!;
  const voice = draft.tracks.find((track) => track.id === "trk_voice");
  expect(video.segments[0]!.volume).toBe(mode === "native_dialogue" ? 1 : 0);
  expect(voice?.segments.length ?? 0).toBe(mode === "native_dialogue" ? 0 : 1);
  expect(draft.materials.audios.some((a) => a.path.endsWith("dub.wav"))).toBe(mode === "tts_dub");
});

it.each(["native_dialogue", "tts_dub"] as const)("conformed media and dialogue stem agree in %s", async (mode) => {
  const result = await exportStandardFinishingPack({
    workspace: fixture(mode), episodeId, projectDir: root, targetDir: path.join(root, mode, "pack"),
  });
  const wanted = mode === "native_dialogue" ? 240 : 880;
  const muted = mode === "native_dialogue" ? 880 : 240;
  for (const file of [path.join(result.packDir, result.mediaFiles[0]!), result.stemFiles.dialogue]) {
    const levels = [await bandDb(file, wanted), await bandDb(file, muted)];
    expect(levels[0], path.basename(file) + " expected " + wanted + " Hz").toBeGreaterThan(-35);
    expect(levels[1], path.basename(file) + " muted " + muted + " Hz").toBeLessThan(-55);
  }
});

it("uses the locked original instead of replacement audio or a selected dub", async () => {
  const workspace = fixture("native_dialogue");
  const shot = workspace.shots[0]!;
  shot.nativeAudioEnabled = false;
  shot.preservedNativeAudio = {
    mediaPath: "assets/native.mp4", mediaSha256: sha256FileSyncChunked(path.join(root, "assets/native.mp4")),
    trimInSec: 0.25, trimOutSec: 1.75, offsetSec: 0, playbackRate: 1, gainDb: 0, capturedDialogue: dialogue,
  };
  workspace.takes[0]!.mediaPath = "assets/replacement.mp4";
  workspace.takes[0]!.mediaSha256 = sha256FileSyncChunked(path.join(root, "assets/replacement.mp4"));
  const result = exportJianyingDraftBundle({ workspace, episodeId, outputDir: path.join(root, "locked", "draft") });
  const draft = JSON.parse(readFileSync(result.draftContentPath, "utf8")) as {
    tracks: Array<{ id: string; segments: Array<{ volume: number; material_id: string; source_timerange: { start: number; duration: number } }> }>;
    materials: { audios: Array<{ id: string; path: string }> };
  };
  expect(draft.tracks.find((track) => track.id === "trk_video")!.segments[0]!.volume).toBe(0);
  const voices = draft.tracks.find((track) => track.id === "trk_voice")!.segments;
  expect(voices).toHaveLength(1);
  expect(voices[0]!.source_timerange).toEqual({ start: 250_000, duration: 1_500_000 });
  const audio = draft.materials.audios.find((a) => a.id === voices[0]!.material_id)!;
  expect(sha256FileSyncChunked(audio.path)).toBe(shot.preservedNativeAudio.mediaSha256);
  const pack = await exportStandardFinishingPack({
    workspace, episodeId, projectDir: root, targetDir: path.join(root, "locked", "pack"),
  });
  expect(await bandDb(pack.stemFiles.dialogue, 240)).toBeGreaterThan(-35);
  expect(await bandDb(pack.stemFiles.dialogue, 440)).toBeLessThan(-55);
  expect(await bandDb(pack.stemFiles.dialogue, 880)).toBeLessThan(-55);
});

it("rejects missing locked dialogue instead of reactivating a muted video or dub", async () => {
  const workspace = fixture("native_dialogue");
  workspace.shots[0]!.nativeAudioEnabled = false;
  expect(() => exportJianyingDraftBundle({
    workspace, episodeId, outputDir: path.join(root, "missing", "draft"),
  })).toThrow(/原声/);
  await expect(exportStandardFinishingPack({
    workspace, episodeId, projectDir: root, targetDir: path.join(root, "missing", "pack"),
  })).rejects.toThrow(/原声/);
});

it("does not replace a missing native audio stream with TTS, while allowing an intentional silent shot", async () => {
  const workspace = fixture("native_dialogue");
  const visual = workspace.takes[0]!;
  visual.mediaPath = "assets/silent.mp4";
  visual.hasAudio = false;
  await runMediaBinary(ffmpeg, [
    ...BASE_FFMPEG, "-i", path.join(root, "assets/native.mp4"), "-an", "-c:v", "copy", path.join(root, visual.mediaPath),
  ]);
  visual.mediaSha256 = sha256FileSyncChunked(path.join(root, visual.mediaPath));
  const draft = () => exportJianyingDraftBundle({ workspace, episodeId, outputDir: path.join(root, "silent", "draft") });
  expect(() => draft()).toThrow(/原声/);
  await expect(exportStandardFinishingPack({
    workspace, episodeId, projectDir: root, targetDir: path.join(root, "silent", "pack"),
  })).rejects.toThrow(/没有音轨/);
  workspace.shots[0]!.dialogue = "";
  expect(draft().ok).toBe(true);
});

function lockedAmbience(mode: "auto" | "ambient_plus_vo" | "tts_dub") {
  const ws = fixture(mode);
  const shot = ws.shots[0]!;
  ws.takes[0]!.mediaPath = "assets/replacement.mp4";
  ws.takes[0]!.mediaSha256 = sha256FileSyncChunked(path.join(root, "assets/replacement.mp4"));
  shot.nativeAudioEnabled = false;
  shot.speechOffsetSec = 0.35;
  shot.speechTrimEndSec = 1.45;
  shot.preservedNativeAudio = {
    mediaPath: "assets/native.mp4", mediaSha256: sha256FileSyncChunked(path.join(root, "assets/native.mp4")),
    trimInSec: 0.25, trimOutSec: 1.75, offsetSec: 0.2, playbackRate: 0.75, gainDb: -2, capturedDialogue: "",
  };
  return ws;
}

it.each(["auto", "ambient_plus_vo"] as const)("hands off the retained bed and dub on the MP4 source clocks in %s", async mode => {
  const workspace = lockedAmbience(mode);
  const shot = workspace.shots[0]!, [video, speech] = workspace.takes;
  const outputDir = path.join(root, "mixed-" + mode);
  const plan = await buildFinalizedEpisodeTimelinePlan({ workspace, projectDir: root, episodeId, ffprobePath: ffprobe });
  const audioDurations = await checkJianyingAudio(workspace, episodeId, ffprobe);
  const result = exportJianyingDraftBundle({
    workspace, episodeId, outputDir, clock: { workspace, plan, source: "fixture", audioDurations },
  });
  const draft = JSON.parse(readFileSync(result.draftContentPath, "utf8")) as {
    tracks: Array<{ id: string; segments: Array<{ material_id: string; volume: number }> }>;
    materials: { audios: Array<{ id: string; path: string }> };
  };
  const segment = (id: string) => draft.tracks.find(t => t.id === id)!.segments[0]!;
  const audio = (id: string) => draft.materials.audios.find(a => a.id === segment(id).material_id)!.path;
  expect(segment("trk_video").volume).toBe(0);
  expect(sha256FileSyncChunked(audio("trk_preserved"))).toBe(shot.preservedNativeAudio!.mediaSha256);
  expect(sha256FileSyncChunked(audio("trk_voice"))).toBe(sha256FileSyncChunked(path.join(root, "assets/dub.wav")));
  expect(segment("trk_preserved")).toMatchObject({
    speed: 0.75, source_timerange: { start: 250000, duration: 975000 },
    target_timerange: { start: 200000, duration: 1300000 },
  });
  expect(segment("trk_preserved").volume).toBeCloseTo(10 ** (-12 / 20), 5);
  expect(segment("trk_voice")).toMatchObject({
    volume: 1, source_timerange: { start: 350000, duration: 1100000 },
    target_timerange: { start: 0, duration: 1100000 },
  });
  const actual: unknown[] = [];
  const rendered = await renderShotSegment({ dir: outputDir, index: 0, shot, take: video!, speechTake: speech!,
    projectDir: root, aspectRatio: "16:9", ffmpegPath: ffmpeg, ffprobePath: ffprobe,
    onSources: value => actual.push(value) });
  expect(actual[0]).toMatchObject({
    preserved: true, native: { from: 0.25, to: 1.225, delaySec: 0.2, playbackRate: 0.75 },
    speech: { from: 0.35, to: 1.45, delaySec: 0 },
  });
  const media = path.join(outputDir, rendered);
  expect(await bandDb(media, 240)).toBeGreaterThan(-50);
  expect(await bandDb(media, 880)).toBeGreaterThan(-35);
  expect(await bandDb(media, 440)).toBeLessThan(-55);
});

it("drops the retained bed in dub-only mode and never restores captured dialogue over a dub", () => {
  for (const mode of ["tts_dub", "auto"] as const) {
    const workspace = lockedAmbience(mode);
    if (mode === "auto") workspace.shots[0]!.preservedNativeAudio!.capturedDialogue = dialogue;
    const outputDir = path.join(root, "dub-only-" + mode);
    const result = exportJianyingDraftBundle({ workspace, episodeId, outputDir });
    const draft = readFileSync(result.draftContentPath, "utf8");
    expect(draft).toContain("dub.wav");
    expect(draft).not.toContain("native.mp4");
    expect(draft).not.toContain("trk_preserved");
  }
});

it("rejects unverified ambience, changed audio and unrepresentable cross-shot mixes", async () => {
  const workspace = lockedAmbience("auto");
  const shot = workspace.shots[0]!, audio = shot.preservedNativeAudio!;
  const outputDir = path.join(root, "unstable-mix");
  const draft = () => exportJianyingDraftBundle({ workspace, episodeId, outputDir });
  audio.trimOutSec = 4;
  await expect(checkJianyingAudio(workspace, episodeId, ffprobe)).rejects.toThrow("短于");
  audio.trimOutSec = 1.75;
  audio.mediaSha256 = "0".repeat(64);
  expect(draft).toThrow("已变化");
  audio.mediaSha256 = sha256FileSyncChunked(path.join(root, "assets/native.mp4"));
  workspace.takes[1]!.mediaSha256 = "0".repeat(64);
  expect(draft).toThrow("配音文件内容已变化");
  workspace.takes[1]!.mediaSha256 = sha256FileSyncChunked(path.join(root, "assets/dub.wav"));
  workspace.shots.push({ ...shot, id: "next", orderIndex: 2 });
  shot.seamTransitionType = "dissolve";
  expect(draft).toThrow("跨镜混音");
  shot.seamTransitionType = "cut";
  shot.audioJcutSec = 0.2;
  expect(draft).toThrow("跨镜混音");
});
