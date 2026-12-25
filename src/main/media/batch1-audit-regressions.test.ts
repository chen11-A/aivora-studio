import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSpeechSnapshot,
  evaluateEpisodeExportReadiness,
  resolveActiveVisualTake,
  resolveConfirmedFirstFrameTake,
  resolveEffectiveSpeechTake,
  resolvePreviewVisualTake,
} from "../../shared/media-selection";
import { computePerformanceSheetDependencyDigest } from "../../shared/performance-sheet";
import { ProjectStore } from "../storage/project-store";
import { runEpisodeContentAndSubtitleQc } from "./content-qc";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { exportExternalShotPack, scanExternalDropFolder } from "./external-pack";
import { computeShotPackDigest, readExternalPackManifest } from "./external-pack-provenance";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function measureSegmentMeanVolumeDb(
  ffmpegPath: string,
  mediaPath: string,
  startSec: number,
  durSec: number,
  filterExtra = "",
): Promise<number> {
  const af = [
    `atrim=start=${startSec}:duration=${durSec}`,
    "asetpts=PTS-STARTPTS",
    filterExtra,
    "volumedetect",
  ]
    .filter(Boolean)
    .join(",");
  const { stderr } = await runMediaBinary(ffmpegPath, [
    "-hide_banner",
    "-nostdin",
    "-i",
    mediaPath,
    "-vn",
    "-af",
    af,
    "-f",
    "null",
    "-",
  ]);
  const m = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  return m ? Number.parseFloat(m[1]!) : -91;
}

describe("Batch 1 Audit Regressions: confirmed media, external provenance, dialogue/TTS rules & 6s-in-4s speech preservation", () => {
  it("1. separates unconfirmed preview candidates from formal confirmed visual & first-frame selection (without blocking preview)", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-b1-cand-"));
    tempDirs.push(base);
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);

    const projects = new ProjectStore(path.join(base, "ws"));
    const created = projects.createProject({ name: "候选与确认分离测试", aspectRatio: "16:9" });
    const epId = created.episodes[0]!.id;
    const shotId = created.shots[0]!.id;

    const imgFile = path.join(base, "cand.png");
    writeFileSync(
      imgFile,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const vidFile = path.join(base, "cand.mp4");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x224488:s=320x180:r=24:d=4",
      "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=4",
      "-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", vidFile,
    ]);

    // Import image & video takes, then explicitly clear selected IDs so ONLY unconfirmed candidates exist
    projects.importShotTakeFromPath({ projectId: created.project.id, shotId, kind: "image", sourceFilePath: imgFile });
    projects.importShotTakeFromPath({ projectId: created.project.id, shotId, kind: "video", sourceFilePath: vidFile });
    projects.withProjectDb(created.project.id, (db) => {
      db.run(`UPDATE shots SET selected_image_take_id = NULL, selected_video_take_id = NULL WHERE id = ?`, shotId);
      db.run(`UPDATE takes SET is_selected = 0 WHERE shot_id = ?`, shotId);
    });

    const ws = projects.openProject(created.project.id);
    const shot = ws.shots[0]!;
    // Formal selectors MUST NOT silently promote unconfirmed candidates!
    expect(resolveActiveVisualTake(shot, ws.takes)).toBeNull();
    expect(resolveConfirmedFirstFrameTake(shot, ws.takes)).toBeNull();
    // Preview selector STILL allows previewing candidates!
    expect(resolvePreviewVisualTake(shot, ws.takes)?.kind).toBe("video");

    const readiness = evaluateEpisodeExportReadiness(ws, epId);
    expect(readiness.canExport).toBe(true); // Rough preview is NOT blocked
    expect(readiness.canFormalExport).toBe(false);
    expect(readiness.formalBlockingIssues.some((i) => i.reason.includes("尚未选定正式画面"))).toBe(true);

    const cqc = runEpisodeContentAndSubtitleQc({ workspace: ws, episodeId: epId });
    expect(cqc.errorCount).toBeGreaterThan(0);

    // Formal export MUST reject unconfirmed candidates; preview export MUST succeed!
    const formalOut = path.join(base, "formal.mp4");
    const formalRes = await exportEpisodeToMp4({
      workspace: ws, projectDir: ws.dirPath, episodeId: epId, outputPath: formalOut,
      exportMode: "formal", runQc: false, requireHumanSignOff: false,
    });
    expect(formalRes.ok).toBe(false);
    expect(existsSync(formalOut)).toBe(false);

    const previewOut = path.join(base, "preview.mp4");
    const previewRes = await exportEpisodeToMp4({
      workspace: ws, projectDir: ws.dirPath, episodeId: epId, outputPath: previewOut,
      exportMode: "preview", runQc: false,
    });
    expect(previewRes.ok).toBe(true);
    expect(existsSync(previewOut)).toBe(true);

    projects.closeAll();
  }, 45_000);

  it("2. external pack digest tracks cameraMove, performanceSheet, and firstFrame changes, writes independent run records, and forces manual_review without trustworthy provenance", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-b1-ext-"));
    tempDirs.push(base);
    const projects = new ProjectStore(path.join(base, "ws"));
    const created = projects.createProject({ name: "外采溯源验收", aspectRatio: "9:16" });
    const epId = created.episodes[0]!.id;
    const shotId = created.shots[0]!.id;

    const png1 = path.join(base, "f1.png");
    const png2 = path.join(base, "f2.png");
    writeFileSync(png1, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"));
    writeFileSync(png2, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));

    projects.updateShot({
      projectId: created.project.id, shotId, scale: "近景", cameraMove: "固定", durationSec: 4,
      visualPrompt: "她听见门外动静，停一下再回望，不说话",
    });
    projects.importShotTakeFromPath({ projectId: created.project.id, shotId, kind: "image", sourceFilePath: png1 });

    const ws1 = projects.openProject(created.project.id);
    const baseDigest = computeShotPackDigest(ws1.shots[0]!, { workspace: ws1, projectDir: ws1.dirPath });

    // Export pack #1 -> verify independent run record under .aivora/external-pack-runs/
    const out1 = path.join(base, "pack1");
    mkdirSync(out1, { recursive: true });
    const exp1 = exportExternalShotPack({ workspace: ws1, projectDir: ws1.dirPath, episodeId: epId, targetDir: out1 });
    expect(exp1.ok).toBe(true);
    const manifest = readExternalPackManifest(exp1.outputDir!);
    expect(manifest?.exportRunId).toMatch(/^ext_/);
    expect(manifest?.shots[0]?.firstFrameSha256).toBeTruthy();
    expect(manifest?.shots[0]?.finalPromptSha256).toBeTruthy();
    const runsDir = path.join(ws1.dirPath, ".aivora", "external-pack-runs");
    expect(readdirSync(runsDir).some((f) => f === `${manifest!.exportRunId}.json`)).toBe(true);

    // Drop a fake 01.mp4 into the exported pack's drop folder
    const dropDir = path.join(exp1.outputDir!, "回流放入这里");
    const clip01 = path.join(dropDir, "01.mp4");
    writeFileSync(clip01, Buffer.from("fake-mp4-bytes-v1"));

    // A. Change ONLY cameraMove -> digest MUST change & old 01.mp4 MUST route to manual_review!
    projects.updateShot({ projectId: created.project.id, shotId, cameraMove: "缓推" });
    const wsCam = projects.openProject(created.project.id);
    expect(computeShotPackDigest(wsCam.shots[0]!, { workspace: wsCam, projectDir: wsCam.dirPath })).not.toBe(baseDigest);
    const scanCam = scanExternalDropFolder({ workspace: wsCam, episodeId: epId, folderDir: dropDir });
    expect(scanCam.items[0]?.provenanceStatus).toBe("manual_review");
    expect(scanCam.items[0]?.matchedShotId).toBeNull();

    // B. Restore cameraMove, add ONLY performanceSheet -> digest MUST change & old 01.mp4 MUST route to manual_review!
    projects.updateShot({ projectId: created.project.id, shotId, cameraMove: "固定" });
    const wsRestored = projects.openProject(created.project.id);
    projects.updateShot({
      projectId: created.project.id, shotId,
      performanceSheet: {
        intent: "克制停顿后确认门外声源",
        openingState: "近景侧身静止",
        beats: [{ order: 1, timeRange: "0.0-1.5s", action: "原动作收住停顿0.8秒" }],
        keepConstraints: ["固定机位"],
        endingState: "回望门侧停稳",
        sourceMode: "offline_draft",
        providerSummary: "test",
        dependencyDigest: computePerformanceSheetDependencyDigest(wsRestored, wsRestored.shots[0]!),
        updatedAt: new Date().toISOString(),
      },
    });
    const wsPerf = projects.openProject(created.project.id);
    expect(computeShotPackDigest(wsPerf.shots[0]!, { workspace: wsPerf, projectDir: wsPerf.dirPath })).not.toBe(baseDigest);
    const scanPerf = scanExternalDropFolder({ workspace: wsPerf, episodeId: epId, folderDir: dropDir });
    expect(scanPerf.items[0]?.provenanceStatus).toBe("manual_review");
    expect(scanPerf.items[0]?.matchedShotId).toBeNull();

    // C. Clear performanceSheet, swap ONLY confirmed first frame -> digest MUST change & old 01.mp4 MUST route to manual_review!
    projects.updateShot({ projectId: created.project.id, shotId, performanceSheet: null });
    projects.importShotTakeFromPath({ projectId: created.project.id, shotId, kind: "image", sourceFilePath: png2 });
    const wsFrame = projects.openProject(created.project.id);
    expect(computeShotPackDigest(wsFrame.shots[0]!, { workspace: wsFrame, projectDir: wsFrame.dirPath })).not.toBe(baseDigest);
    const scanFrame = scanExternalDropFolder({ workspace: wsFrame, episodeId: epId, folderDir: dropDir });
    expect(scanFrame.items[0]?.provenanceStatus).toBe("manual_review");
    expect(scanFrame.items[0]?.matchedShotId).toBeNull();

    // D. Loose 01.mp4 in a directory WITHOUT pack-manifest.json MUST route to manual_review (never auto-matched!)
    const looseDir = path.join(base, "loose-downloads");
    mkdirSync(looseDir, { recursive: true });
    writeFileSync(path.join(looseDir, "01.mp4"), Buffer.from("loose-clip-bytes"));
    const scanLoose = scanExternalDropFolder({ workspace: ws1, episodeId: epId, folderDir: looseDir });
    expect(scanLoose.items[0]?.provenanceStatus).toBe("manual_review");
    expect(scanLoose.items[0]?.matchedShotId).toBeNull();

    projects.closeAll();
  });

  it("3. enforces unified speech/TTS rules (edited dialogue blocks formal export; deleted dialogue stops playing old TTS while keeping native audio & preserving old take)", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-b1-tts-"));
    tempDirs.push(base);
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);

    const projects = new ProjectStore(path.join(base, "ws"));
    const created = projects.createProject({ name: "对白配音规则验收", aspectRatio: "16:9" });
    const epId = created.episodes[0]!.id;
    const shotId = created.shots[0]!.id;
    const char = projects.createAsset({ projectId: created.project.id, kind: "character", name: "林晚", description: "女主", voiceId: "nova" });

    // Create 2s video with 220 Hz native ambient audio, and 2s TTS speech with distinct loud 1600 Hz tone
    const vidPath = path.join(base, "clip_220hz.mp4");
    const ttsPath = path.join(base, "tts_1600hz.wav");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x335577:s=320x180:r=24:d=2",
      "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=2",
      "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", vidPath,
    ]);
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "sine=frequency=1600:sample_rate=48000:duration=2",
      "-t", "2", "-c:a", "pcm_s16le", ttsPath,
    ]);

    projects.updateShot({
      projectId: created.project.id, shotId, durationSec: 2,
      dialogue: "门外是谁？", subtitle: "门外是谁？", speaker: "林晚", speakerAssetId: char.id, speakerStatus: "confirmed",
    });
    projects.importShotTakeFromPath({ projectId: created.project.id, shotId, kind: "video", sourceFilePath: vidPath });
    const wsWithSpeech = projects.importShotTakeFromPath({ projectId: created.project.id, shotId, kind: "speech", sourceFilePath: ttsPath });
    const speechTakeId = wsWithSpeech.shots.find((s) => s.id === shotId)!.selectedSpeechTakeId!;
    // Stamp snapshot matching the original dialogue & voice
    projects.withProjectDb(created.project.id, (db) => {
      db.run(`UPDATE takes SET prompt_snapshot = ? WHERE id = ?`, buildSpeechSnapshot("门外是谁？", "nova"), speechTakeId);
    });

    // A. Edit dialogue without re-voicing -> stale_speech error blocks formal readiness & formal export!
    projects.updateShot({ projectId: created.project.id, shotId, dialogue: "你终于回来了。", subtitle: "你终于回来了。" });
    const wsEdited = projects.openProject(created.project.id);
    const effEdited = resolveEffectiveSpeechTake(wsEdited.shots[0]!, wsEdited.takes, wsEdited.assets);
    expect(effEdited.status.state).toBe("stale");
    expect(effEdited.take).toBeNull();
    expect(effEdited.rawSelectedTake?.id).toBe(speechTakeId); // Old version preserved for recovery!
    expect(evaluateEpisodeExportReadiness(wsEdited, epId).canFormalExport).toBe(false);
    const cqcEdited = runEpisodeContentAndSubtitleQc({ workspace: wsEdited, episodeId: epId });
    expect(cqcEdited.issues.some((i) => i.category === "stale_speech" && i.severity === "error")).toBe(true);

    const staleOut = path.join(base, "stale_formal.mp4");
    const staleRes = await exportEpisodeToMp4({
      workspace: wsEdited, projectDir: wsEdited.dirPath, episodeId: epId, outputPath: staleOut,
      exportMode: "formal", runQc: false, requireHumanSignOff: false,
    });
    expect(staleRes.ok).toBe(false);
    expect(existsSync(staleOut)).toBe(false);

    // B. Clear dialogue completely -> old TTS take stays in DB for recovery, NOT played in export, native 220 Hz audio preserved!
    projects.updateShot({ projectId: created.project.id, shotId, dialogue: "", subtitle: "", speakerStatus: "none" });
    const wsSilent = projects.openProject(created.project.id);
    const effSilent = resolveEffectiveSpeechTake(wsSilent.shots[0]!, wsSilent.takes, wsSilent.assets);
    expect(effSilent.status.state).toBe("none");
    expect(effSilent.take).toBeNull();
    expect(effSilent.hasPreservedSilentSpeech).toBe(true);
    expect(wsSilent.takes.some((t) => t.id === speechTakeId)).toBe(true);

    const silentOut = path.join(base, "deleted_dialogue.mp4");
    const silentRes = await exportEpisodeToMp4({
      workspace: wsSilent, projectDir: wsSilent.dirPath, episodeId: epId, outputPath: silentOut,
      exportMode: "formal", runQc: false, requireHumanSignOff: false,
    });
    expect(silentRes.ok).toBe(true);
    // Verify 220 Hz native audio survived while deleted 1600 Hz TTS is absent!
    const lowBandDb = await measureSegmentMeanVolumeDb(ff.ffmpegPath!, silentOut, 0.3, 1.2, "bandpass=f=220:width_type=h:w=80");
    const highBandDb = await measureSegmentMeanVolumeDb(ff.ffmpegPath!, silentOut, 0.3, 1.2, "bandpass=f=1600:width_type=h:w=200");
    expect(lowBandDb).toBeGreaterThan(-30);
    expect(highBandDb).toBeLessThan(lowBandDb - 20);

    projects.closeAll();
  }, 60_000);

  it("4. preserves the final word of a 6-second speech take placed inside a 4-second shot (real FFmpeg end-to-end)", async () => {
    const base = mkdtempSync(path.join(tmpdir(), "aivora-b1-6s4s-"));
    tempDirs.push(base);
    const ff = await probeFfmpegStatus();
    expect(ff.available).toBe(true);

    const projects = new ProjectStore(path.join(base, "ws"));
    const created = projects.createProject({ name: "6秒配音进4秒镜验收", aspectRatio: "16:9" });
    const epId = created.episodes[0]!.id;
    const shotId = created.shots[0]!.id;
    const char = projects.createAsset({ projectId: created.project.id, kind: "character", name: "沈砚", description: "男主", voiceId: "onyx" });

    // 4s video shot + 6s speech WAV with a loud 1000 Hz final-word burst specifically at 5.4s–5.9s!
    const vid4s = path.join(base, "shot_4s.mp4");
    const tts6s = path.join(base, "speech_6s.wav");
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-f", "lavfi", "-i", "color=c=0x1e293b:s=320x180:r=24:d=4",
      "-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p", vid4s,
    ]);
    // 0.0-5.4s soft 350 Hz speech body + 5.4-5.95s loud 1000 Hz final word + 0.05s tail
    await runMediaBinary(ff.ffmpegPath!, [
      "-hide_banner", "-nostdin", "-y",
      "-filter_complex",
      "sine=frequency=350:sample_rate=48000:duration=5.4,volume=-12dB[a1];" +
        "sine=frequency=1000:sample_rate=48000:duration=0.6,volume=-2dB[a2];" +
        "[a1][a2]concat=n=2:v=0:a=1[out]",
      "-map", "[out]", "-c:a", "pcm_s16le", tts6s,
    ]);

    projects.updateShot({
      projectId: created.project.id, shotId, durationSec: 4,
      dialogue: "这把钥匙一直都在玄关木桌上，你最后还是回来了。",
      subtitle: "这把钥匙一直都在玄关木桌上，你最后还是回来了。",
      speaker: "沈砚", speakerAssetId: char.id, speakerStatus: "confirmed",
    });
    projects.importShotTakeFromPath({ projectId: created.project.id, shotId, kind: "video", sourceFilePath: vid4s });
    const wsWithSp = projects.importShotTakeFromPath({ projectId: created.project.id, shotId, kind: "speech", sourceFilePath: tts6s });
    const spTakeId = wsWithSp.shots.find((s) => s.id === shotId)!.selectedSpeechTakeId!;
    projects.withProjectDb(created.project.id, (db) => {
      db.run(
        `UPDATE takes SET prompt_snapshot = ?, duration_sec = 6.0 WHERE id = ?`,
        buildSpeechSnapshot("这把钥匙一直都在玄关木桌上，你最后还是回来了。", "onyx"),
        spTakeId,
      );
    });

    const ws = projects.openProject(created.project.id);
    const outMp4 = path.join(base, "out_6s_preserved.mp4");
    const res = await exportEpisodeToMp4({
      workspace: ws, projectDir: ws.dirPath, episodeId: epId, outputPath: outMp4,
      exportMode: "formal", runQc: false, requireHumanSignOff: false,
    });
    expect(res.ok).toBe(true);
    expect(res.durationSec).toBeGreaterThanOrEqual(6.0);

    // Measure the final word burst at 5.45s–5.90s in the exported MP4 (1000 Hz band) — MUST be clearly audible!
    const finalWordDb = await measureSegmentMeanVolumeDb(
      ff.ffmpegPath!,
      outMp4,
      5.45,
      0.45,
      "bandpass=f=1000:width_type=h:w=180",
    );
    expect(finalWordDb).toBeGreaterThan(-28);

    projects.closeAll();
  }, 60_000);
});
