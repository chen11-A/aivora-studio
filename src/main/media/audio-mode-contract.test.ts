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
      "-f", "lavfi", "-i", "sine=frequency=880:duration=1.8:sample_rate=48000",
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
    store.importShotTakeFromPath({ projectId: pid, shotId, kind: "speech", sourceFilePath: cleanTts, durationSec: 1.8 });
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

    store.closeAll();
  }, 60_000);
});
