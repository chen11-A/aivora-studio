import { motionReviewBasis } from "../../shared/motion-review";
import { makeTimedVisualReview, timedVisualEventKey } from "../../shared/timed-visual-review";
import { confirmTimedVisualReviewInDb, exportVisualReviewProblem } from "./export-visual-review-gate";
import { saveShotMotionReview } from "../storage/motion-review-store";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeEpisodeExportSnapshotDigest } from "../../shared/studio-truth";
import { ProjectStore } from "../storage/project-store";
import {
  duplicateShotInDb,
  reorderEpisodeShotsInDb,
  splitShotAtTimeInDb,
} from "../storage/shot-timeline-ops";
import { recordEpisodeReviewSignOff } from "./delivery-journal";
import { exportEpisodeToMp4 } from "./export-pipeline";
import { BASE_FFMPEG, probeMedia } from "./export-segment";
import { probeFfmpegStatus, runMediaBinary } from "./ffmpeg-locator";
import { exportStandardFinishingPack } from "./finishing-pack";
import { probeHardwareEncoders, runWithVideoEncoderFallback } from "./hw-encoder";

const tempRoots: string[] = [];
const openedStores: ProjectStore[] = [];

function createTempStore(): { root: string; store: ProjectStore } {
  const root = mkdtempSync(path.join(tmpdir(), "aivora-v24-test-"));
  tempRoots.push(root);
  const store = new ProjectStore(root);
  openedStores.push(store);
  return { root, store };
}

afterEach(() => {
  while (openedStores.length > 0) {
    try {
      openedStores.pop()!.closeAll();
    } catch {
      // ignore close errors
    }
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors on busy handles
    }
  }
});

async function makeAnimatedClipAndSpeech(
  ffmpegPath: string,
  dir: string,
  name: string,
  durationSec: number,
  freqHz: number,
): Promise<{ videoPath: string; speechPath: string }> {
  mkdirSync(dir, { recursive: true });
  const videoPath = path.join(dir, `${name}.mp4`);
  const speechPath = path.join(dir, `${name}_vox.wav`);
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `testsrc2=size=640x360:rate=30:duration=${durationSec}`,
    "-f", "lavfi", "-i", `sine=frequency=${Math.round(freqHz * 0.5)}:sample_rate=48000:duration=${durationSec}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "128k", videoPath,
  ]);
  await runMediaBinary(ffmpegPath, [
    ...BASE_FFMPEG,
    "-f", "lavfi", "-i", `sine=frequency=${freqHz}:sample_rate=48000:duration=${Math.max(0.8, durationSec - 0.2)}`,
    "-af", "volume=-16dB",
    "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", speechPath,
  ]);
  return { videoPath, speechPath };
}

async function detectMaxVolumeDb(ffmpegPath: string, wavPath: string): Promise<number> {
  const { stderr } = await runMediaBinary(ffmpegPath, [
    "-hide_banner", "-nostdin", "-i", wavPath, "-af", "volumedetect", "-f", "null", "-",
  ]);
  const m = stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
  return m ? Number(m[1]) : -120;
}

describe("v2.4 Cinematics, Reframe, Timeline Ops, Finishing Pack v2.4 & GPU Fallback", () => {
  it("persists v2.4 cinematic/reframe fields, invalidates snapshot digests, and performs atomic reorder/split/duplicate", () => {
    const { store } = createTempStore();
    const ws0 = store.createProject({ name: "v24-persistence-test", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;
    const sh1 = ws0.shots[0]!;
    const sh2 = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: scId });
    const sh3 = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: scId });

    const digestBefore = computeEpisodeExportSnapshotDigest(store.openProject(ws0.project.id), epId);

    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh1.id,
      durationSec: 3,
      playbackRate: 0.5,
      freezeTailSec: 1.2,
      impactFx: "shake_heavy",
      colorGradePreset: "bw_flashback",
      reframe: { zoom: 1.4, panX: 0.5, panY: -0.25 },
    });
    const ws1 = store.openProject(ws0.project.id);
    const updated1 = ws1.shots.find((s) => s.id === sh1.id)!;
    expect(updated1.playbackRate).toBe(0.5);
    expect(updated1.freezeTailSec).toBe(1.2);
    expect(updated1.impactFx).toBe("shake_heavy");
    expect(updated1.colorGradePreset).toBe("bw_flashback");
    expect(updated1.reframe).toEqual({ zoom: 1.4, panX: 0.5, panY: -0.25 });
    expect(computeEpisodeExportSnapshotDigest(ws1, epId)).not.toBe(digestBefore);

    // Atomic drag-reorder
    store.withProjectDb(ws0.project.id, (db) => {
      reorderEpisodeShotsInDb(db, {
        projectId: ws0.project.id,
        episodeId: epId,
        orderedShotIds: [sh3.id, sh1.id, sh2.id],
      });
    });
    const reordered = store
      .openProject(ws0.project.id)
      .shots.filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(reordered.map((s) => s.id)).toEqual([sh3.id, sh1.id, sh2.id]);

    // Reject mismatched reorder payload
    expect(() =>
      store.withProjectDb(ws0.project.id, (db) => {
        reorderEpisodeShotsInDb(db, {
          projectId: ws0.project.id,
          episodeId: epId,
          orderedShotIds: [sh3.id, "bogus_id"],
        });
      }),
    ).toThrow(/不匹配/);

    // Non-destructive split at timeline offset 2.0s of 0.5x shot (source split = 1.0s of 3.0s)
    const splitRes = store.withProjectDb(ws0.project.id, (db) =>
      splitShotAtTimeInDb(db, {
        projectId: ws0.project.id,
        shotId: sh1.id,
        splitOffsetSec: 2.0,
      }),
    );
    const afterSplit = store
      .openProject(ws0.project.id)
      .shots.filter((s) => s.episodeId === epId)
      .sort((a, b) => a.orderIndex - b.orderIndex);
    expect(afterSplit.length).toBe(4);
    const partA = afterSplit.find((s) => s.id === splitRes.firstShotId)!;
    const partB = afterSplit.find((s) => s.id === splitRes.secondShotId)!;
    expect(partA.trimInSec).toBe(0);
    expect(partA.trimOutSec).toBe(1);
    expect(partB.trimInSec).toBe(1);
    expect(partB.trimOutSec).toBe(3);
    expect(partB.colorGradePreset).toBe("bw_flashback");
    expect(partB.reframe).toEqual({ zoom: 1.4, panX: 0.5, panY: -0.25 });

    // Duplicate shot preserves cinematic settings
    const dupRes = store.withProjectDb(ws0.project.id, (db) =>
      duplicateShotInDb(db, { projectId: ws0.project.id, shotId: partB.id }),
    );
    const afterDup = store.openProject(ws0.project.id).shots;
    const dupShot = afterDup.find((s) => s.id === dupRes.newShotId)!;
    expect(dupShot.title).toContain("副本");
    expect(dupShot.reframe).toEqual({ zoom: 1.4, panX: 0.5, panY: -0.25 });
  });

  it("exports real MP4 with speed 0.5x/2x, intentional freeze tail, flash+shake FX, bw_flashback vs warm_ancient grade, reframe, and Finishing Pack v2.4", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath && ff.ffprobePath).toBeTruthy();
    const ffmpeg = ff.ffmpegPath!;
    const ffprobe = ff.ffprobePath!;

    const { root, store } = createTempStore();
    const ws0 = store.createProject({ name: "v24-cinema-export", aspectRatio: "16:9" });
    const epId = ws0.episodes[0]!.id;
    const scId = ws0.scenes[0]!.id;
    const sh1 = ws0.shots[0]!;
    const sh2 = store.createShot({ projectId: ws0.project.id, episodeId: epId, sceneId: scId });

    const mediaSrcDir = path.join(root, "fixture-media");
    const m1 = await makeAnimatedClipAndSpeech(ffmpeg, mediaSrcDir, "clip1", 2.0, 440);
    const m2 = await makeAnimatedClipAndSpeech(ffmpeg, mediaSrcDir, "clip2", 2.0, 523);

    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "video", sourceFilePath: m1.videoPath });
    const actor = store.createAsset({ projectId: ws0.project.id, kind: "character", name: "林晚", voiceId: "alloy" });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh2.id, kind: "video", sourceFilePath: m2.videoPath });
    // Import the voices after confirming both lines so their snapshots bind the intended dialogue.

    // Configure episode warm_ancient default + ambience + karaoke
    store.updateProjectSettings({ projectId: ws0.project.id, subtitleStyle: "karaoke", loudnessNormalize: true });
    store.withProjectDb(ws0.project.id, (db) => {
      db.run(
        `UPDATE episodes SET ambience_preset = 'rain_night', ambience_volume_db = -24, color_grade_preset = 'warm_ancient' WHERE id = ?`,
        epId,
      );
    });

    // Shot 1: 2.0s source @ 0.5x (= 4.0s) + 1.0s freeze tail = 5.0s, impact_flash, bw_flashback override, zoom 1.4x reframe, sword SFX, system_panel
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh1.id,
      durationSec: 2,
      trimInSec: 0,
      trimOutSec: 2,
      playbackRate: 0.5,
      freezeTailSec: 1.0,
      impactFx: "impact_flash",
      colorGradePreset: "bw_flashback",
      reframe: { zoom: 1.4, panX: 0.35, panY: -0.2 },
      seamSfxType: "whoosh",
      speaker: actor.name, speakerAssetId: actor.id, speakerStatus: "confirmed",
      dialogue: "这一刻，时间仿佛静止。",
      subtitle: "这一刻，时间仿佛静止。",
      actionSfxCues: [{ id: "asfx_1", kind: "sword", offsetSec: 0.4, volumeDb: -8 }],
      overlayCard: {
        preset: "system_panel",
        title: "【慢镜觉醒】时间凝固",
        subtitle: "0.5x 变速 + 1.0s 定格 + 黑白回忆",
        accentColor: "#38bdf8",
        startSec: 0.3,
        durationSec: 2.2,
      },
    });

    // Shot 2: 2.0s source @ 2.0x (= 1.0s, speech 1.8s preserves speech length -> 1.92s), shake_heavy, inherits warm_ancient
    store.updateShot({
      projectId: ws0.project.id,
      shotId: sh2.id,
      durationSec: 2,
      trimInSec: 0,
      trimOutSec: 2,
      playbackRate: 2.0,
      freezeTailSec: 0,
      impactFx: "shake_heavy",
      colorGradePreset: "inherit",
      speaker: actor.name, speakerAssetId: actor.id, speakerStatus: "confirmed",
      dialogue: "反击开始！",
      subtitle: "反击开始！",
    });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh1.id, kind: "speech", sourceFilePath: m1.speechPath });
    store.importShotTakeFromPath({ projectId: ws0.project.id, shotId: sh2.id, kind: "speech", sourceFilePath: m2.speechPath });
    const cinemaWorkspace = store.openProject(ws0.project.id);
    const cinemaShot = cinemaWorkspace.shots.find(s => s.id === sh2.id)!;
    const cinemaBasis = motionReviewBasis(cinemaShot, cinemaWorkspace.takes.find(t => t.id === cinemaShot.selectedVideoTakeId)!);
    saveShotMotionReview(store, {
      projectId: ws0.project.id, shotId: sh2.id, sourceMotionType: "source_video_motion",
      expectedBasis: cinemaBasis,
      primaryExecutor: "source_video_motion", overlayApproved: true, approvalNote: "测试镜头叠加震屏",
    });

    const timed = store.openProject(ws0.project.id);
    const first = timed.shots.find(s => s.id === sh1.id)!;
    const selected = timed.takes.find(t => t.id === first.selectedVideoTakeId)!;
    store.withProjectDb(ws0.project.id, db => {
      expect(exportVisualReviewProblem(timed, timed.dirPath, epId, { db })).toContain("动作音效");
      for (const event of [first.actionSfxCues![0]!, first.overlayCard!]) {
        const confirmed = confirmTimedVisualReviewInDb(db, timed, first.id, timedVisualEventKey(first.id, event),
          makeTimedVisualReview(first, selected, event));
        expect(confirmed.ok, confirmed.message).toBe(true);
      }
      expect(exportVisualReviewProblem(timed, timed.dirPath, epId, { db })).toBeNull();
    });
    const ws = store.openProject(ws0.project.id);
    const digest = computeEpisodeExportSnapshotDigest(ws, epId);
    store.withProjectDb(ws0.project.id, (db) => {
      recordEpisodeReviewSignOff(db, epId, digest);
    });

    const outMp4 = path.join(root, "v24_formal_out.mp4");
    const exported = await exportEpisodeToMp4({
      workspace: store.openProject(ws0.project.id),
      projectDir: ws.dirPath,
      episodeId: epId,
      outputPath: outMp4,
      exportMode: "formal",
      encoderPreference: "auto",
      projects: store,
      runQc: true,
    });

    expect(exported.ok, exported.message).toBe(true);
    expect(exported.encoderUsed).toBeTruthy();
    expect(existsSync(outMp4)).toBe(true);
    const info = await probeMedia(outMp4, ffprobe);
    const dur = Number(info.format?.duration ?? 0);
    // Shot 1 (5.0s) + Shot 2 (speech-preserving ~1.92s) => ~6.9s
    expect(dur).toBeGreaterThan(6.2);
    expect(dur).toBeLessThan(7.8);
    // Intentional 1.0s freeze tail on Shot 1 must NOT trigger any freeze warning!
    const freezeIssues = (exported.qcReport?.issues ?? []).filter((i) => i.type === "freeze");
    expect(freezeIssues.length).toBe(0);
    expect(exported.qcReport?.integratedLufs).not.toBeNull();
    expect(Math.abs((exported.qcReport?.integratedLufs ?? 0) - -16)).toBeLessThanOrEqual(2.2);

    // Finishing Pack v2.4: real ambience + real SFX + ASS + FCPXML 1.10 + OTIO + valid SHA-256 checksums!
    const packDir = path.join(root, "finishing-pack-v24");
    const pack = await exportStandardFinishingPack({
      workspace: store.openProject(ws0.project.id),
      projectDir: ws.dirPath,
      episodeId: epId,
      targetDir: packDir,
      fps: "30/1",
    });
    expect(pack.ok).toBe(true);
    expect(existsSync(pack.fcpxmlPath)).toBe(true);
    expect(existsSync(pack.otioPath)).toBe(true);
    expect(existsSync(pack.assPath)).toBe(true);

    // Verify 02_ambience.wav and 03_sfx.wav are genuinely NON-SILENT!
    const ambMaxDb = await detectMaxVolumeDb(ffmpeg, pack.stemFiles.ambience);
    const sfxMaxDb = await detectMaxVolumeDb(ffmpeg, pack.stemFiles.sfx);
    expect(ambMaxDb).toBeGreaterThan(-55);
    expect(sfxMaxDb).toBeGreaterThan(-40);

    // Verify FCPXML 1.10 structure
    const fcpxml = readFileSync(pack.fcpxmlPath, "utf8");
    expect(fcpxml).toContain('<fcpxml version="1.10">');
    expect(fcpxml).toContain('role="dialogue"');
    expect(fcpxml).toContain('role="effects.ambience"');
    expect(fcpxml).toContain('role="effects"');
    expect(fcpxml).toContain('role="music"');
    expect(fcpxml).toContain("speed=0.5x");

    // Verify OTIO Timeline.1 structure
    const otio = JSON.parse(readFileSync(pack.otioPath, "utf8")) as {
      OTIO_SCHEMA: string;
      tracks: { children: Array<{ name: string }> };
    };
    expect(otio.OTIO_SCHEMA).toBe("Timeline.1");
    expect(otio.tracks.children.map((t) => t.name)).toEqual([
      "V1_Video",
      "A1_Dialogue",
      "A2_Ambience",
      "A3_SFX",
      "A4_BGM",
    ]);

    // Verify ASS contains karaoke \kf & 2D vector overlay \p1}
    const assText = readFileSync(pack.assPath, "utf8");
    expect(assText).toContain("\\kf");
    expect(assText).toContain("\\p1}");

    // Verify EVERY hash in CHECKSUMS.sha256 matches actual file bytes on disk
    const sumLines = readFileSync(pack.checksumsPath, "utf8").trim().split("\n");
    expect(sumLines.length).toBeGreaterThanOrEqual(12);
    for (const line of sumLines) {
      const [expectedHash, relPath] = line.split("  ");
      const abs = path.join(packDir, relPath!);
      expect(existsSync(abs), `missing ${relPath}`).toBe(true);
      const actualHash = createHash("sha256").update(readFileSync(abs)).digest("hex");
      expect(actualHash).toBe(expectedHash);
    }
  }, 60_000);

  it("probes hardware encoders honestly and automatically falls back to libx264 on hardware encode failure", async () => {
    const ff = await probeFfmpegStatus();
    expect(ff.available && ff.ffmpegPath).toBeTruthy();
    const probed = await probeHardwareEncoders(ff.ffmpegPath!);
    expect(probed.availableEncoders).toContain("libx264");

    const attempts: string[] = [];
    const fallbackRes = await runWithVideoEncoderFallback({
      ffmpegPath: ff.ffmpegPath!,
      encoderId: "h264_nvenc",
      buildArgs: (vArgs, id) => [id, ...vArgs],
      run: async (_bin, args) => {
        attempts.push(args[0]!);
        if (args[0] === "h264_nvenc") throw new Error("Simulated NVENC driver failure");
        return { stdout: "", stderr: "" };
      },
    });
    expect(attempts).toEqual(["h264_nvenc", "libx264"]);
    expect(fallbackRes.encoderUsed).toBe("libx264");
  });

  it("keeps Electron sandboxed preload strictly free of runtime zod or non-electron require() calls", () => {
    const v24IpcSrc = readFileSync(path.resolve("src/shared/types/v24-ipc.ts"), "utf8");
    expect(v24IpcSrc).not.toMatch(/from\s+["']zod["']/);
    const ipcContractSrc = readFileSync(path.resolve("src/shared/ipc-contract.ts"), "utf8");
    expect(ipcContractSrc).not.toMatch(/import\s+\{[^}]*\}\s+from\s+["']\.\/types\/v24-cinematics["']/);
    const builtPreload = path.resolve("out/preload/index.js");
    if (existsSync(builtPreload)) {
      const preloadCode = readFileSync(builtPreload, "utf8");
      const requires = [...preloadCode.matchAll(/require\(["']([^"']+)["']\)/g)].map((m) => m[1]);
      expect(requires).toEqual(["electron"]);
    }
  });
});
